import './react-classic-shim.js';
import {
  useCallback,
  useEffect,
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
  $getRoot,
  $setSelection,
  COMMAND_PRIORITY_CRITICAL,
  createEditor,
  KEY_ENTER_COMMAND,
  type LexicalEditor,
} from 'lexical';

import {
  DEFAULT_COMPOSER_HOST_ENDPOINT,
  dispatchOfficialSubmission,
} from '../../dsh-official-composer/action/submission-bridge.js';
import type {
  ComposerHostResult,
  SubmissionSource,
} from '../../dsh-official-composer/action/types.js';
import type {
  InventoryAnnotatedRow,
  InventoryLayerSummary,
  OfficialWebInventorySummary,
  WebProfileConfigPayload,
} from './types.js';

export type {
  InventoryAnnotatedRow,
  InventoryLayerSummary,
  OfficialWebInventorySummary,
};

export interface WebProfileViewMountOptions {
  inventory?: OfficialWebInventorySummary;
  config?: WebProfileConfigPayload;
  hostEndpoint?: string;
}

export interface MountedWebProfileViewHandle {
  ctx: Context;
  unmount: () => void;
  getDraftText: () => string;
}

const EDITOR_CLASS_NAMES: Readonly<Record<string, string>> = {
  scroll: 'dsh-composer-scroll',
  grow: 'dsh-composer-grow',
  input: 'dsh-composer-input',
  inputDisabled: 'dsh-composer-input-disabled',
  placeholder: 'dsh-composer-placeholder',
};

function $getComposerPlainText(): string {
  const root = $getRoot();
  return root
    .getChildren()
    .map((child) => child.getTextContent())
    .join('\n');
}

function $clearComposerDraft(): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);
  $setSelection(null);
}

interface OfficialWebProfileRootProps {
  editor: LexicalEditor;
  inventory: OfficialWebInventorySummary;
  hostEndpoint: string;
  onMounted: () => void;
}

function OfficialWebProfileRoot({
  editor,
  inventory,
  hostEndpoint,
  onMounted,
}: OfficialWebProfileRootProps) {
  const machineRef = useRef<SubmitMachine | null>(null);
  if (machineRef.current === null) {
    machineRef.current = new SubmitMachine();
  }
  const machine = machineRef.current;

  const scrollRef = useRef<HTMLDivElement>(null!);
  const onMountedRef = useRef(onMounted);
  onMountedRef.current = onMounted;

  const [text, setText] = useState<string>('');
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
        editorState.read(() => {
          const nextText = $getComposerPlainText();
          setText(nextText);
          if (nextText.trim().length > 0) {
            setValidationMessage(null);
          }
        });
      }),
      editor.registerCommand(
        KEY_ENTER_COMMAND,
        (event) => {
          if (event === null) return false;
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

  useEffect(() => {
    onMountedRef.current();
  }, []);

  const machineBusy = phase === 'sending' || phase === 'adjudicating';

  return (
    <section
      id="web-profile-view"
      data-view-phase="view-ready"
      data-testid="view-ready"
      data-profile="web"
    >
      <style>{`
        .wp-inventory {
          margin-bottom: 1rem;
          padding: 0.9rem 1rem;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          background: #f8fafc;
          font-size: 0.9rem;
        }
        .wp-inventory h2 {
          margin: 0 0 0.5rem;
          font-size: 1rem;
        }
        .wp-metrics {
          display: flex;
          flex-wrap: wrap;
          gap: 0.5rem;
          margin-bottom: 0.6rem;
        }
        .wp-badge {
          padding: 0.2rem 0.55rem;
          border-radius: 999px;
          background: #e2e8f0;
          color: #1e293b;
          font-size: 0.82rem;
          font-weight: 600;
        }
        .wp-layers {
          margin: 0.4rem 0 0;
          padding-left: 1.2rem;
          font-size: 0.84rem;
          color: #475569;
        }
        .dsh-composer-surface {
          border: 1px solid #94a3b8;
          border-radius: 8px;
          padding: 10px 12px;
          background: #ffffff;
          position: relative;
        }
        .dsh-composer-scroll {
          max-height: 180px;
          overflow-y: auto;
        }
        .dsh-composer-input {
          min-height: 76px;
          outline: none;
          white-space: pre-wrap;
          word-break: break-word;
        }
        .dsh-composer-placeholder {
          color: #64748b;
          pointer-events: none;
          position: absolute;
          top: 10px;
          left: 12px;
        }
        .dsh-composer-actions {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-top: 10px;
        }
        .dsh-composer-submit {
          padding: 7px 14px;
          border-radius: 6px;
          border: 1px solid #2b6cb0;
          background: #2b6cb0;
          color: #ffffff;
          font-weight: 600;
          cursor: pointer;
        }
        .dsh-composer-submit:disabled {
          opacity: 0.6;
          cursor: not-allowed;
        }
        .dsh-composer-validation,
        .dsh-composer-error {
          margin-top: 10px;
          padding: 8px 10px;
          border-radius: 6px;
          font-size: 0.88rem;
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
          margin-top: 10px;
          padding: 10px 12px;
          border-radius: 6px;
          background: #f8fafc;
          border: 1px solid #cbd5e1;
          font-size: 12px;
          white-space: pre-wrap;
        }
      `}</style>

      <div
        className="wp-inventory"
        data-testid="web-profile-inventory"
        data-inventory-layers={String(inventory.layers.length)}
        data-session-query-sqlite={inventory.sessionQuerySqliteTag}
      >
        <h2>Official Web Profile 6-Layer Denominator</h2>
        <div className="wp-metrics">
          <span className="wp-badge" data-testid="metric-layers">
            Layers: {inventory.layers.length}
          </span>
          <span className="wp-badge" data-testid="metric-total-rows">
            Total Rows: {inventory.totalEffectiveRows}
          </span>
          <span className="wp-badge" data-testid="metric-active">
            Active: {inventory.counts.active}
          </span>
          <span className="wp-badge" data-testid="metric-deferred">
            Deferred: {inventory.counts.deferred}
          </span>
          <span className="wp-badge" data-testid="metric-disabled">
            Disabled: {inventory.counts.disabled}
          </span>
          <span className="wp-badge" data-testid="metric-offline-excluded">
            Offline Excluded: {inventory.counts.offlineExcluded}
          </span>
          <span className="wp-badge" data-testid="metric-session-query-sqlite">
            session-query-sqlite: {inventory.sessionQuerySqliteTag}
          </span>
        </div>
        <ol className="wp-layers" data-testid="inventory-layer-list">
          {inventory.layers.map((layer) => (
            <li key={layer.id} data-layer-id={layer.id}>
              <strong>{layer.id}</strong> ({layer.layerName})
              {typeof layer.ruleCount === 'number' ? ` — ${layer.ruleCount} rules` : ''}
            </li>
          ))}
        </ol>
      </div>

      <div className="dsh-composer-surface" data-composer-layer="official-dsh-editor">
        <DraftEditor
          classNames={EDITOR_CLASS_NAMES}
          editor={editor}
          scrollRef={scrollRef}
          editable={!machineBusy}
          editorDisabled={machineBusy}
          phase={phase}
          placeholderText="Type a safe offline message for Web profile workerd..."
          ariaLabel="DSH Web Profile Composer"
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
          data-testid="composer-submit"
          disabled={machineBusy}
          onClick={() => void runSubmission('click')}
        >
          {phase === 'sending' ? 'Sending...' : 'Submit'}
        </button>
        <span data-composer-phase={phase}>Phase: {phase}</span>
      </div>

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
        <pre
          className="dsh-host-result"
          data-host-result=""
          data-testid="host-result"
          aria-live="polite"
        >
          {JSON.stringify(
            {
              ok: hostResult.ok,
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

export async function mountOfficialWebProfileView(
  rootEl: HTMLElement,
  options?: WebProfileViewMountOptions,
): Promise<MountedWebProfileViewHandle> {
  const inventory = options?.inventory ?? options?.config?.inventory;
  if (inventory === undefined) {
    throw new Error(
      'Missing inventory summary for official-web-profile-adapter#view (provide a public summary view export such as id "inventory-summary" or "web-profile-config" in app.views, or pass options.inventory).',
    );
  }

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

  const editor = createEditor({
    namespace: 'official-web-profile-composer',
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

  const disposeSlot = ctx.slots.register({ name: 'root' }, () => (
    <OfficialWebProfileRoot
      editor={editor}
      inventory={inventory}
      hostEndpoint={
        options?.hostEndpoint ?? options?.config?.hostEndpoint ?? DEFAULT_COMPOSER_HOST_ENDPOINT
      }
      onMounted={() => {
        resolveMounted?.();
      }}
    />
  ));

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

export const mountWebProfileView = mountOfficialWebProfileView;
export const mount = mountOfficialWebProfileView;
