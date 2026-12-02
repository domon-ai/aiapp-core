import './react-classic-shim.ts';
import * as React from 'react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import * as ReactJSXRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as Cordis from '@deepseek-ai/cordis';
import { Context } from '@deepseek-ai/cordis';
import * as UiSlots from '@deepseek-ai/dsh-client-ui-slots';
import {
  apply as applyUiRenderer,
  type HostObservable,
  type StandardSourceBinding,
} from '@deepseek-ai/dsh-client-ui-renderer/client';
import { DraftEditor } from '@deepseek-ai/dsh-client-ui-conversation';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { registerPlainText } from '@lexical/plain-text';
import { mergeRegister } from '@lexical/utils';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  BLUR_COMMAND,
  COMMAND_PRIORITY_LOW,
  createEditor,
  FOCUS_COMMAND,
  HISTORY_MERGE_TAG,
  SELECTION_CHANGE_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  type LexicalEditor,
  type ParagraphNode,
} from 'lexical';

import type {
  MountedComposerHandle,
  ShellDraftHandoff,
} from '../shell/boot.ts';

export interface ComposerMountOptions {
  initialDraft?: ShellDraftHandoff;
}

export interface LocaleFace {
  register: (namespace: string, dictionaries: Record<string, Record<string, string>>) => () => void;
  bind: (namespace: string) => (key: string, params?: Record<string, unknown>) => string;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => { revision: number; locale: string };
}

export interface ComposerSelectionSnapshot {
  anchorKey: string;
  anchorOffset: number;
  anchorType: 'text' | 'element';
  focusKey: string;
  focusOffset: number;
  focusType: 'text' | 'element';
  isCollapsed: boolean;
  isBackward: boolean;
}

export interface ComposerDiagnosticState {
  readonly editorInstanceId: string;
  readonly mountCount: number;
  readonly getDraftText: () => string;
  readonly getSelectionSnapshot: () => ComposerSelectionSnapshot | null;
  readonly mountedContributions: readonly string[];
  readonly getContributionReadiness: (id?: string) => unknown;
}

const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"]';

const EDITOR_CLASS_NAMES: Readonly<Record<string, string>> = {
  scroll: 'dsh-composer-scroll',
  grow: 'dsh-composer-grow',
  input: 'dsh-composer-input',
  inputDisabled: 'dsh-composer-input-disabled',
  placeholder: 'dsh-composer-placeholder',
};

let nextEditorSeq = 0;

function createMinimalLocaleService(initialLocale = 'en'): LocaleFace {
  const locale = initialLocale;
  let revision = 0;
  const dictionariesByNs = new Map<string, Record<string, Record<string, string>>>();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    revision += 1;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    register(namespace, dictionaries) {
      dictionariesByNs.set(namespace, dictionaries);
      notify();
      return () => {
        if (dictionariesByNs.get(namespace) === dictionaries) {
          dictionariesByNs.delete(namespace);
          notify();
        }
      };
    },
    bind(namespace) {
      return (key, params) => {
        const dicts = dictionariesByNs.get(namespace);
        const template =
          dicts?.[locale]?.[key] ?? dicts?.en?.[key] ?? dicts?.zh?.[key] ?? key;
        if (!params) {
          return template;
        }
        return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, paramKey: string) => {
          const val = params[paramKey];
          return val === undefined ? `{${paramKey}}` : String(val);
        });
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return { revision, locale };
    },
  };
}

/**
 * Read plain text from the Lexical root by joining ParagraphNode children with
 * a single `\n` (matching upstream DSH `projection.ts`).
 */
function $getComposerPlainText(): string {
  const root = $getRoot();
  return root
    .getChildren()
    .map((child) => child.getTextContent())
    .join('\n');
}

function $readSelectionSnapshot(): ComposerSelectionSnapshot | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) {
    return null;
  }
  return {
    anchorKey: selection.anchor.key,
    anchorOffset: selection.anchor.offset,
    anchorType: selection.anchor.type,
    focusKey: selection.focus.key,
    focusOffset: selection.focus.offset,
    focusType: selection.focus.type,
    isCollapsed: selection.isCollapsed(),
    isBackward: selection.isBackward(),
  };
}

function clampOffset(value: number, max: number): number {
  if (!Number.isFinite(value)) {
    return max;
  }
  return Math.max(0, Math.min(max, Math.trunc(value)));
}

function resolveOffsetPoint(
  paragraphs: readonly ParagraphNode[],
  lines: readonly string[],
  targetOffset: number,
): { key: string; offset: number; type: 'text' | 'element' } {
  let running = 0;
  for (let i = 0; i < paragraphs.length; i += 1) {
    const line = lines[i] ?? '';
    const lineEnd = running + line.length;
    const isLast = i === paragraphs.length - 1;
    if (targetOffset <= lineEnd || isLast) {
      const localOffset = Math.max(0, Math.min(line.length, targetOffset - running));
      const paragraph = paragraphs[i];
      const firstChild = paragraph.getFirstChild();
      if ($isTextNode(firstChild)) {
        return { key: firstChild.getKey(), offset: localOffset, type: 'text' };
      }
      return { key: paragraph.getKey(), offset: 0, type: 'element' };
    }
    running = lineEnd + 1;
  }
  const fallback = paragraphs[0];
  return { key: fallback.getKey(), offset: 0, type: 'element' };
}

function resolveSelectionOffsets(
  initialDraft: ShellDraftHandoff,
  textLength: number,
): { anchorOffset: number; focusOffset: number } {
  const startOffset = clampOffset(initialDraft.selectionStart, textLength);
  const endOffset = clampOffset(initialDraft.selectionEnd, textLength);
  if (startOffset === endOffset) {
    return { anchorOffset: startOffset, focusOffset: endOffset };
  }
  if (initialDraft.selectionDirection === 'backward') {
    return {
      anchorOffset: Math.max(startOffset, endOffset),
      focusOffset: Math.min(startOffset, endOffset),
    };
  }
  if (initialDraft.selectionDirection === 'forward') {
    return {
      anchorOffset: Math.min(startOffset, endOffset),
      focusOffset: Math.max(startOffset, endOffset),
    };
  }
  return { anchorOffset: startOffset, focusOffset: endOffset };
}

function $applyInitialDraft(initialDraft: ShellDraftHandoff): void {
  const root = $getRoot();
  root.clear();

  const text = initialDraft.text;
  const lines = text.split('\n');
  const paragraphs: ParagraphNode[] = [];

  for (const line of lines) {
    const paragraph = $createParagraphNode();
    if (line.length > 0) {
      paragraph.append($createTextNode(line));
    }
    root.append(paragraph);
    paragraphs.push(paragraph);
  }

  const { anchorOffset, focusOffset } = resolveSelectionOffsets(initialDraft, text.length);
  const anchor = resolveOffsetPoint(paragraphs, lines, anchorOffset);
  const focus = resolveOffsetPoint(paragraphs, lines, focusOffset);

  const selection = $createRangeSelection();
  selection.anchor.set(anchor.key, anchor.offset, anchor.type);
  selection.focus.set(focus.key, focus.offset, focus.type);
  $setSelection(selection);
}

interface OfficialComposerRootProps {
  editor: LexicalEditor;
  initialDraft?: ShellDraftHandoff;
  onEditorMounted: () => void;
  onContainerMount: () => void;
}

function OfficialComposerRoot({
  editor,
  initialDraft,
  onEditorMounted,
  onContainerMount,
}: OfficialComposerRootProps) {
  const scrollRef = useRef<HTMLDivElement>(null!);
  const handoffDoneRef = useRef(false);
  const onEditorMountedRef = useRef(onEditorMounted);
  onEditorMountedRef.current = onEditorMounted;
  const onContainerMountRef = useRef(onContainerMount);
  onContainerMountRef.current = onContainerMount;

  const savedSelectionRef = useRef<ComposerSelectionSnapshot | null>(null);
  const pointerDownInEditorRef = useRef(false);
  const wasFocusedBeforeModalRef = useRef(false);

  const [text, setText] = useState<string>(() => initialDraft?.text ?? '');

  useEffect(() => {
    onContainerMountRef.current();
  }, []);

  useEffect(() => {
    const captureCurrentSelection = (): void => {
      editor.getEditorState().read(() => {
        const snap = $readSelectionSnapshot();
        if (snap !== null) {
          savedSelectionRef.current = snap;
        }
      });
    };

    const restoreSavedSelection = (): void => {
      const snap = savedSelectionRef.current;
      if (snap === null) {
        return;
      }
      editor.update(
        () => {
          const selection = $createRangeSelection();
          selection.anchor.set(snap.anchorKey, snap.anchorOffset, snap.anchorType);
          selection.focus.set(snap.focusKey, snap.focusOffset, snap.focusType);
          $setSelection(selection);
        },
        { discrete: true, tag: HISTORY_MERGE_TAG },
      );
    };

    const unregisterLexical = mergeRegister(
      editor.registerUpdateListener(({ editorState }) => {
        let nextText = '';
        let nextSelection: ComposerSelectionSnapshot | null = null;
        editorState.read(() => {
          nextText = $getComposerPlainText();
          nextSelection = $readSelectionSnapshot();
        });
        setText(nextText);
        const rootEl = editor.getRootElement();
        if (nextSelection !== null && rootEl !== null && document.activeElement === rootEl) {
          savedSelectionRef.current = nextSelection;
        }
      }),
      editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          const rootEl = editor.getRootElement();
          if (rootEl !== null && document.activeElement === rootEl) {
            captureCurrentSelection();
          }
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(
        BLUR_COMMAND,
        () => {
          captureCurrentSelection();
          if (document.querySelector(MODAL_SELECTOR) !== null) {
            wasFocusedBeforeModalRef.current = true;
          }
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(
        FOCUS_COMMAND,
        () => {
          if (pointerDownInEditorRef.current) {
            pointerDownInEditorRef.current = false;
            return false;
          }
          if (savedSelectionRef.current !== null) {
            queueMicrotask(() => {
              const rootEl = editor.getRootElement();
              if (rootEl !== null && document.activeElement === rootEl) {
                restoreSavedSelection();
              }
            });
          }
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
    );

    const rootEl = editor.getRootElement();
    const onPointerDown = (): void => {
      pointerDownInEditorRef.current = true;
      queueMicrotask(() => {
        pointerDownInEditorRef.current = false;
      });
    };
    rootEl?.addEventListener('pointerdown', onPointerDown, true);

    let hadOpenModal = document.querySelector(MODAL_SELECTOR) !== null;
    const modalObserver = new MutationObserver(() => {
      const hasOpenModal = document.querySelector(MODAL_SELECTOR) !== null;
      if (!hadOpenModal && hasOpenModal) {
        hadOpenModal = true;
        if (savedSelectionRef.current === null) {
          captureCurrentSelection();
        }
        const el = editor.getRootElement();
        if (el !== null && (document.activeElement === el || savedSelectionRef.current !== null)) {
          wasFocusedBeforeModalRef.current = true;
        }
      } else if (hadOpenModal && !hasOpenModal) {
        hadOpenModal = false;
        if (wasFocusedBeforeModalRef.current) {
          wasFocusedBeforeModalRef.current = false;
          queueMicrotask(() => {
            const el = editor.getRootElement();
            if (el === null) {
              return;
            }
            const active = document.activeElement;
            if (
              active === null ||
              active === document.body ||
              active === document.documentElement
            ) {
              el.focus({ preventScroll: true });
            }
            if (document.activeElement === el && savedSelectionRef.current !== null) {
              restoreSavedSelection();
            }
          });
        }
      }
    });
    modalObserver.observe(document.body, { childList: true, subtree: true });

    return () => {
      modalObserver.disconnect();
      rootEl?.removeEventListener('pointerdown', onPointerDown, true);
      unregisterLexical();
    };
  }, [editor]);

  useLayoutEffect(() => {
    if (!handoffDoneRef.current) {
      handoffDoneRef.current = true;
      const rootEl = editor.getRootElement();
      if (initialDraft !== undefined) {
        if (initialDraft.wasFocused && rootEl !== null) {
          rootEl.focus({ preventScroll: true });
        }
        const updateTags = initialDraft.wasFocused
          ? HISTORY_MERGE_TAG
          : [HISTORY_MERGE_TAG, SKIP_DOM_SELECTION_TAG];
        editor.update(
          () => {
            $applyInitialDraft(initialDraft);
            savedSelectionRef.current = $readSelectionSnapshot();
          },
          { discrete: true, tag: updateTags },
        );
        if (initialDraft.wasFocused && rootEl !== null && document.activeElement !== rootEl) {
          rootEl.focus({ preventScroll: true });
        }
        setText(initialDraft.text);
      } else {
        editor.update(
          () => {
            const root = $getRoot();
            if (root.getChildrenSize() === 0) {
              root.append($createParagraphNode());
            }
          },
          { discrete: true, tag: HISTORY_MERGE_TAG },
        );
      }
      onEditorMountedRef.current();
    }
  }, [editor, initialDraft]);

  return (
    <section className="dsh-official-composer-shell" data-official-composer="true">
      <style>{`
        .composer-shortcuts-layout {
          display: flex;
          flex-direction: column;
          gap: 12px;
          font-family: system-ui, -apple-system, sans-serif;
        }
        .dsh-official-composer-shell {
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .dsh-composer-surface {
          position: relative;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          background: #ffffff;
          padding: 10px 12px;
        }
        .dsh-composer-scroll {
          position: relative;
          max-height: 240px;
          overflow-y: auto;
        }
        .dsh-composer-grow {
          position: relative;
        }
        .dsh-composer-input {
          min-height: 72px;
          outline: none;
          white-space: pre-wrap;
          word-break: break-word;
          line-height: 1.5;
          font-size: 14px;
        }
        .dsh-composer-input-disabled {
          opacity: 0.65;
          cursor: not-allowed;
        }
        .dsh-composer-placeholder {
          position: absolute;
          top: 0;
          left: 0;
          color: #94a3b8;
          pointer-events: none;
          user-select: none;
          line-height: 1.5;
          font-size: 14px;
        }
        .composer-settings-slot:empty {
          display: none;
        }
        .composer-settings-slot {
          padding: 10px 12px;
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          background: #f8fafc;
        }
      `}</style>

      <div className="dsh-composer-surface" data-composer-layer="official-dsh-editor">
        <DraftEditor
          classNames={EDITOR_CLASS_NAMES}
          editor={editor}
          scrollRef={scrollRef}
          editable={true}
          editorDisabled={false}
          phase="plain"
          placeholderText="Type a message to DSH..."
          ariaLabel="DSH Official Composer"
          workspaceTrigger={false}
          workspacePickerOpen={false}
          onWorkspaceKeyDown={() => {}}
          hint={null}
          showPlaceholder={text.length === 0}
        />
      </div>
    </section>
  );
}

export async function mountOfficialComposer(
  rootEl: HTMLElement,
  options?: ComposerMountOptions,
): Promise<MountedComposerHandle> {
  const ctx = new Context();
  const localeService = createMinimalLocaleService('en');
  ctx.provide('locale', localeService);

  await ctx.plugin({ apply: applyUiRenderer });

  const slotsService = (
    ctx as unknown as {
      slots: {
        installLocale: (face: LocaleFace) => void;
        installScope: (
          scope: string,
          adapter: {
            current: HostObservable<StandardSourceBinding>;
            bindingSource: () => HostObservable<StandardSourceBinding>;
            renderArea: (binding: unknown, props: { children?: ReactNode }) => ReactNode;
          },
        ) => void;
        register: (
          options: {
            name: string;
            id: string;
            children?: Record<
              string,
              { kind: 'list' | 'single' | 'chain'; scope?: 'root' | 'session' | 'session-maybe' }
            >;
          },
          component: (props: { renderSlot: (key: string) => ReactNode }) => ReactNode,
        ) => () => void;
      };
    }
  ).slots;

  const emptyScopeSnapshot: StandardSourceBinding = {
    key: 'composer-shortcuts-session',
    hooks: {},
    keyedHooks: {},
    props: {},
  };
  const emptyScopeBinding: HostObservable<StandardSourceBinding> = {
    getSnapshot: () => emptyScopeSnapshot,
    subscribe: () => () => {},
  };

  slotsService.installLocale(localeService);
  slotsService.installScope('session-maybe', {
    current: emptyScopeBinding,
    bindingSource: () => emptyScopeBinding,
    renderArea: (_binding, props) => props.children,
  });
  slotsService.installScope('session', {
    current: emptyScopeBinding,
    bindingSource: () => emptyScopeBinding,
    renderArea: (_binding, props) => props.children,
  });

  nextEditorSeq += 1;
  const editorInstanceId = `dsh-composer-${nextEditorSeq}`;
  let mountCount = 0;
  const mountedContributions: string[] = [];
  const contributionHandles = new Map<string, { getReadiness?: () => unknown; unmount?: () => void; dispose?: () => void }>();

  const editor = createEditor({
    namespace: 'composer-shortcuts-editor',
    onError: (error) => {
      throw error;
    },
  });
  const unregisterEditor = mergeRegister(
    registerPlainText(editor),
    registerHistory(editor, createEmptyHistoryState(), 1000),
  );

  const getDraftText = (): string => {
    let current = '';
    editor.getEditorState().read(() => {
      current = $getComposerPlainText();
    });
    return current;
  };

  const getSelectionSnapshot = (): ComposerSelectionSnapshot | null => {
    let snap: ComposerSelectionSnapshot | null = null;
    editor.getEditorState().read(() => {
      snap = $readSelectionSnapshot();
    });
    return snap;
  };

  let resolveMounted: (() => void) | undefined;
  const mountedPromise = new Promise<void>((resolve) => {
    resolveMounted = resolve;
  });

  const disposeSlot = slotsService.register(
    {
      name: 'root',
      id: 'composer-shortcuts-root',
      children: {
        'settings.general.item': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    },
    ({ renderSlot }) => (
      <div className="composer-shortcuts-layout" data-composer-shortcuts-root="true">
        <OfficialComposerRoot
          editor={editor}
          initialDraft={options?.initialDraft}
          onContainerMount={() => {
            mountCount += 1;
          }}
          onEditorMounted={() => {
            resolveMounted?.();
          }}
        />
        <aside className="composer-settings-slot" data-slot-area="settings.general.item">
          {renderSlot('settings.general.item')}
        </aside>
        <div className="composer-overlay-slot" data-slot-area="shell.overlay">
          {renderSlot('shell.overlay')}
        </div>
      </div>
    ),
  );

  const uiRendererService = (
    ctx as unknown as {
      uiRenderer: { mount: (container: HTMLElement) => () => void };
    }
  ).uiRenderer;
  const unmountRenderer = uiRendererService.mount(rootEl);
  await mountedPromise;

  const diagnosticState: ComposerDiagnosticState = {
    get editorInstanceId() {
      return editorInstanceId;
    },
    get mountCount() {
      return mountCount;
    },
    getDraftText,
    getSelectionSnapshot,
    get mountedContributions() {
      return [...mountedContributions];
    },
    getContributionReadiness(id?: string) {
      if (id !== undefined) {
        return contributionHandles.get(id)?.getReadiness?.() ?? null;
      }
      for (const h of contributionHandles.values()) {
        if (typeof h?.getReadiness === 'function') {
          return h.getReadiness();
        }
      }
      return null;
    },
  };

  (
    window as unknown as { __AIAPP_COMPOSER_STATE__: ComposerDiagnosticState }
  ).__AIAPP_COMPOSER_STATE__ = diagnosticState;

  const sharedModules: Record<string, unknown> = {
    react: React,
    'react/jsx-runtime': ReactJSXRuntime,
    'react-dom': ReactDOM,
    'react-dom/client': ReactDOMClient,
    '@deepseek-ai/cordis': Cordis,
    '@deepseek-ai/dsh-client-ui-slots': UiSlots,
  };

  return {
    ctx,
    localeService,
    sharedModules,
    getDraftText,
    registerMountedContribution(id: string, contributionHandle?: unknown) {
      if (!mountedContributions.includes(id)) {
        mountedContributions.push(id);
      }
      if (typeof contributionHandle === 'object' && contributionHandle !== null) {
        contributionHandles.set(
          id,
          contributionHandle as { getReadiness?: () => unknown; unmount?: () => void; dispose?: () => void },
        );
      }
    },
    unmount: () => {
      for (const h of contributionHandles.values()) {
        h.unmount?.();
        h.dispose?.();
      }
      contributionHandles.clear();
      unregisterEditor();
      unmountRenderer();
      disposeSlot();
      void ctx.fiber.dispose();
    },
  };
}

export const mount = mountOfficialComposer;
