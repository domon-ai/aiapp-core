import './react-classic-shim.ts';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Context } from '@deepseek-ai/cordis';
import {
  apply as applyUiRenderer,
  type HostObservable,
  type StandardSourceBinding,
} from '@deepseek-ai/dsh-client-ui-renderer/client';
import { DraftEditor, SubmitMachine } from '@deepseek-ai/dsh-client-ui-conversation';
import type { InputEffect, InputState } from '@deepseek-ai/dsh-client-ui-conversation';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { registerPlainText } from '@lexical/plain-text';
import { mergeRegister } from '@lexical/utils';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $isTextNode,
  $setSelection,
  COMMAND_PRIORITY_CRITICAL,
  createEditor,
  HISTORY_MERGE_TAG,
  KEY_ENTER_COMMAND,
  SKIP_DOM_SELECTION_TAG,
  type LexicalEditor,
  type ParagraphNode,
} from 'lexical';

import type { ShellDraftHandoff } from './handoff.ts';
import { appendPhaseTimeline } from './timeline.ts';
import {
  DEFAULT_COMPOSER_HOST_ENDPOINT,
  dispatchOfficialSubmission,
} from '../../dsh-official-composer/action/submission-bridge.ts';
import type {
  ComposerHostResult,
  SubmissionSource,
} from '../../dsh-official-composer/action/types.ts';

export interface IdleProbeResourceValue {
  pluginId?: string;
  packageName?: string;
  upstreamTag?: string;
  protocol?: string;
  address?: string;
  phase?: string;
}

export interface ResourceSnapshotLike<T = unknown> {
  readonly status: 'none' | 'loading' | 'live' | 'failed';
  readonly value: T | undefined;
  readonly failure?: unknown;
}

export type UseResourceFn = (address: string) => ResourceSnapshotLike<IdleProbeResourceValue>;

export interface ComposerMountOptions {
  initialDraft?: ShellDraftHandoff;
  hostEndpoint?: string;
  onBeforeUiMount?: (ctx: Context) => Promise<void> | void;
}

export interface MountedIdleComposerHandle {
  ctx: Context;
  unmount: () => void;
  getDraftText: () => string;
}

const IDLE_PROBE_ADDRESS = 'dsh-resource://idle-probe/status';

const EDITOR_CLASS_NAMES: Readonly<Record<string, string>> = {
  scroll: 'dsh-composer-scroll',
  grow: 'dsh-composer-grow',
  input: 'dsh-composer-input',
  inputDisabled: 'dsh-composer-input-disabled',
  placeholder: 'dsh-composer-placeholder',
};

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

function $clearComposerDraft(): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);
  root.selectEnd();
}

function LiveResourceReader({ useResource }: { useResource: UseResourceFn }) {
  const snap = useResource(IDLE_PROBE_ADDRESS);
  const isLive = snap.status === 'live';

  useEffect(() => {
    if (isLive) {
      document.documentElement.dataset.idleFunctionalReady = 'true';
      appendPhaseTimeline('idle-functional-ready');
    }
  }, [isLive]);

  if (isLive) {
    const value = snap.value;
    const pluginId = value?.pluginId ?? 'resources';
    const packageName = value?.packageName ?? '@deepseek-ai/dsh-client-resources';
    const protocol = value?.protocol ?? 'idle-probe';
    const address = value?.address ?? IDLE_PROBE_ADDRESS;
    return (
      <div
        className="dsh-resources-observer dsh-resources-observer-live"
        data-resources-effect-status="live"
        data-resources-plugin-id={pluginId}
        data-resources-package={packageName}
        data-resources-protocol={protocol}
        data-resources-address={address}
      >
        Resources effect: live ({packageName} / {protocol})
      </div>
    );
  }

  return (
    <div
      className="dsh-resources-observer"
      data-resources-effect-status="pending"
      data-resources-raw-status={snap.status}
    >
      Resources effect: pending ({snap.status})
    </div>
  );
}

function OfficialResourceStatusObserver({ useResource }: { useResource?: UseResourceFn }) {
  if (typeof useResource !== 'function') {
    return (
      <div className="dsh-resources-observer" data-resources-effect-status="pending">
        Resources effect: pending (awaiting idle backfill)
      </div>
    );
  }
  return <LiveResourceReader useResource={useResource} />;
}

interface OfficialComposerRootProps {
  editor: LexicalEditor;
  initialDraft?: ShellDraftHandoff;
  hostEndpoint: string;
  useResource?: UseResourceFn;
  onMounted: () => void;
}

function OfficialComposerRoot({
  editor,
  initialDraft,
  hostEndpoint,
  useResource,
  onMounted,
}: OfficialComposerRootProps) {
  const machineRef = useRef<SubmitMachine | null>(null);
  if (machineRef.current === null) {
    machineRef.current = new SubmitMachine();
  }
  const machine = machineRef.current;

  const scrollRef = useRef<HTMLDivElement>(null!);
  const handoffDoneRef = useRef(false);
  const onMountedRef = useRef(onMounted);
  onMountedRef.current = onMounted;

  const [text, setText] = useState<string>(() => initialDraft?.text ?? '');
  const [phase, setPhase] = useState<InputState['phase']>(() => machine.state.phase);
  const [validationMessage, setValidationMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [hostResult, setHostResult] = useState<ComposerHostResult | null>(null);

  const runSubmission = useCallback(
    async (source: SubmissionSource): Promise<void> => {
      let currentDraft = '';
      editor.getEditorState().read(() => {
        currentDraft = $getComposerPlainText();
      });

      let effects = machine.dispatch({
        type: 'enter',
        mode: 'queue',
        draft: currentDraft,
        occurrences: [],
        quotes: [],
        attachmentIds: [],
        submission: {
          timestamp: Date.now(),
          source,
          mode: 'queue',
        },
      });

      const expandedEffects: InputEffect[] = [];
      for (const eff of effects) {
        if (eff.type === 'adjudicate') {
          const next = machine.dispatch({
            type: 'adjudicated',
            attempt: eff.attempt,
            outcome: undefined as never,
          });
          expandedEffects.push(...next);
        } else {
          expandedEffects.push(eff);
        }
      }
      effects = expandedEffects;
      setPhase(machine.state.phase);

      if (effects.length === 0) {
        if (machine.state.phase === 'plain' && currentDraft.trim() === '') {
          setValidationMessage('Please enter a non-empty message before submitting.');
          setErrorMessage(null);
        }
        return;
      }

      setValidationMessage(null);
      setErrorMessage(null);

      for (const effect of effects) {
        if (effect.type === 'notice') {
          if (effect.level === 'error') {
            setErrorMessage(effect.text);
          }
          continue;
        }
        if (effect.type !== 'default-sink') {
          continue;
        }

        const response = await dispatchOfficialSubmission({
          draft: effect.draft,
          mode: effect.mode,
          source,
          attemptSeq: effect.attempt.seq,
          signal: effect.attempt.signal,
          endpoint: hostEndpoint,
        });

        if (response.ok) {
          const settleEffects = machine.dispatch({
            type: 'sink-settled',
            attempt: effect.attempt,
            ok: true,
          });
          setPhase(machine.state.phase);
          setHostResult(response);
          setErrorMessage(null);

          const shouldCommit = settleEffects.some((e) => e.type === 'commit-draft');
          if (shouldCommit) {
            editor.update(
              () => {
                $clearComposerDraft();
              },
              { discrete: true },
            );
          }
        } else {
          machine.dispatch({
            type: 'sink-settled',
            attempt: effect.attempt,
            ok: false,
            message: response.error,
          });
          setPhase(machine.state.phase);
          setErrorMessage(response.error);
        }
      }
    },
    [editor, hostEndpoint, machine],
  );

  const runSubmissionRef = useRef(runSubmission);
  runSubmissionRef.current = runSubmission;

  useEffect(() => {
    return mergeRegister(
      editor.registerUpdateListener(({ editorState }) => {
        let nextText = '';
        editorState.read(() => {
          nextText = $getComposerPlainText();
        });
        setText(nextText);
        if (nextText.trim().length > 0) {
          setValidationMessage(null);
        }
      }),
      editor.registerCommand(
        KEY_ENTER_COMMAND,
        (event: KeyboardEvent | null) => {
          if (event === null) {
            return false;
          }
          if (event.shiftKey || event.isComposing || event.keyCode === 229) {
            return false;
          }
          event.preventDefault();
          void runSubmissionRef.current('enter');
          return true;
        },
        COMMAND_PRIORITY_CRITICAL,
      ),
    );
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
      onMountedRef.current();
    }
  }, [editor, initialDraft]);

  const machineBusy = phase === 'sending' || phase === 'adjudicating' || phase === 'submitting';

  return (
    <section className="dsh-official-composer-shell" data-official-composer="true">
      <style>{`
        .dsh-official-composer-shell {
          display: flex;
          flex-direction: column;
          gap: 10px;
          font-family: system-ui, -apple-system, sans-serif;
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
        .dsh-composer-actions {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .dsh-composer-submit {
          padding: 6px 14px;
          border-radius: 6px;
          border: 1px solid #0f172a;
          background: #0f172a;
          color: #ffffff;
          cursor: pointer;
        }
        .dsh-composer-submit:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }
        .dsh-resources-observer {
          padding: 6px 10px;
          border-radius: 6px;
          font-size: 12px;
          background: #f1f5f9;
          border: 1px solid #cbd5e1;
          color: #334155;
        }
        .dsh-resources-observer-live {
          background: #ecfdf5;
          border-color: #6ee7b7;
          color: #065f46;
        }
        .dsh-composer-validation,
        .dsh-composer-error {
          padding: 8px 10px;
          border-radius: 6px;
          font-size: 13px;
        }
        .dsh-composer-validation {
          background: #fef9c3;
          color: #854d0e;
          border: 1px solid #fde047;
        }
        .dsh-composer-error {
          background: #fee2e2;
          color: #991b1b;
          border: 1px solid #fca5a5;
        }
        .dsh-host-result {
          padding: 10px 12px;
          border-radius: 6px;
          background: #f8fafc;
          border: 1px solid #cbd5e1;
          font-size: 12px;
          white-space: pre-wrap;
        }
      `}</style>

      <div className="dsh-composer-surface" data-composer-layer="official-dsh-editor">
        <DraftEditor
          classNames={EDITOR_CLASS_NAMES}
          editor={editor}
          scrollRef={scrollRef}
          editable={!machineBusy}
          editorDisabled={machineBusy}
          phase={phase}
          placeholderText="Type a message to DSH..."
          ariaLabel="DSH Official Composer"
          workspaceTrigger={false}
          workspacePickerOpen={false}
          onWorkspaceKeyDown={() => {}}
          hint={null}
          showPlaceholder={text.length === 0}
        />
      </div>

      <div className="dsh-composer-actions">
        <button
          type="button"
          className="dsh-composer-submit"
          data-composer-submit=""
          disabled={machineBusy}
          onClick={() => void runSubmission('click')}
        >
          {phase === 'sending' ? 'Sending...' : 'Submit'}
        </button>
        <span data-composer-phase={phase}>Phase: {phase}</span>
      </div>

      <OfficialResourceStatusObserver useResource={useResource} />

      {validationMessage !== null && (
        <div className="dsh-composer-validation" data-composer-validation="" role="alert">
          {validationMessage}
        </div>
      )}

      {errorMessage !== null && (
        <div className="dsh-composer-error" data-composer-error="" role="alert">
          {errorMessage}
        </div>
      )}

      {hostResult !== null && (
        <pre className="dsh-host-result" data-host-result="" aria-live="polite">
          {JSON.stringify(
            {
              utf8Bytes: hostResult.utf8Bytes,
              sha256: hostResult.sha256,
              lineCount: hostResult.lineCount,
              charCount: hostResult.charCount,
              cjkCount: hostResult.cjkCount,
              wordCount: hostResult.wordCount,
              normalizedPreview: hostResult.normalizedPreview,
              hostMode: hostResult.hostMode,
              plugin: hostResult.plugin,
              attemptSeq: hostResult.attemptSeq,
              submitMode: hostResult.submitMode,
              submissionSource: hostResult.submissionSource,
            },
            null,
            2,
          )}
        </pre>
      )}
    </section>
  );
}

export async function mountOfficialIdleComposer(
  rootEl: HTMLElement,
  options?: ComposerMountOptions,
): Promise<MountedIdleComposerHandle> {
  const ctx = new Context();
  await ctx.plugin({ apply: applyUiRenderer });

  const emptySessionSnapshot: StandardSourceBinding = {
    key: undefined,
    hooks: {},
    keyedHooks: {},
    props: {},
  };
  const emptySessionBinding: HostObservable<StandardSourceBinding> = {
    getSnapshot: () => emptySessionSnapshot,
    subscribe: () => () => {},
  };
  ctx.slots.installScope('session', {
    current: emptySessionBinding,
    bindingSource: () => emptySessionBinding,
  });

  if (options?.onBeforeUiMount !== undefined) {
    await options.onBeforeUiMount(ctx);
  }

  const editor = createEditor({
    namespace: 'official-idle-startup-composer',
    onError: (error) => {
      throw error;
    },
  });
  const unregisterEditor = mergeRegister(
    registerPlainText(editor),
    registerHistory(editor, createEmptyHistoryState(), 1000),
  );

  let resolveMounted: (() => void) | undefined;
  const mountedPromise = new Promise<void>((resolve) => {
    resolveMounted = resolve;
  });

  const disposeSlot = ctx.slots.register({ name: 'root' }, (slotProps) => {
    const rawUseResource = (slotProps as { useResource?: unknown } | undefined)?.useResource;
    const useResource =
      typeof rawUseResource === 'function' ? (rawUseResource as UseResourceFn) : undefined;
    return (
      <OfficialComposerRoot
        editor={editor}
        initialDraft={options?.initialDraft}
        hostEndpoint={options?.hostEndpoint ?? DEFAULT_COMPOSER_HOST_ENDPOINT}
        useResource={useResource}
        onMounted={() => {
          resolveMounted?.();
        }}
      />
    );
  });

  const unmountRenderer = ctx.uiRenderer.mount(rootEl);
  await mountedPromise;

  return {
    ctx,
    unmount: () => {
      unregisterEditor();
      unmountRenderer();
      disposeSlot();
      void ctx.fiber.dispose();
    },
    getDraftText: () => {
      let current = '';
      editor.getEditorState().read(() => {
        current = $getComposerPlainText();
      });
      return current;
    },
  };
}

export const mount = mountOfficialIdleComposer;
