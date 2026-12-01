import '../../editor/react-classic-shim.ts';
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
  $getRoot,
  COMMAND_PRIORITY_CRITICAL,
  createEditor,
  HISTORY_MERGE_TAG,
  KEY_ENTER_COMMAND,
  type LexicalEditor,
} from 'lexical';

import type {
  AppendSessionMessageInput,
  AppendSessionMessageResponse,
  AppendSessionMessageResult,
  PersistedUserMessage,
  ReadSessionMessagesInput,
  ReadSessionMessagesResponse,
  ReadSessionMessagesResult,
} from '../service/types.ts';

export interface MountedSessionReopenHandle {
  unmount: () => void;
  getDraftText: () => string;
}

type AuthState = 'public-landing' | 'authenticated';

const DEMO_SESSION_ENDPOINT = '/_aiapp/demo-session';
const READ_SESSION_ENDPOINT = '/host/readSessionMessages';
const APPEND_SESSION_ENDPOINT = '/host/appendSessionMessage';
const DEFAULT_SESSION_ID = 'session-alpha';

const EDITOR_CLASS_NAMES: Readonly<Record<string, string>> = {
  scroll: 'dsh-composer-scroll',
  grow: 'dsh-composer-grow',
  input: 'dsh-composer-input',
  inputDisabled: 'dsh-composer-input-disabled',
  placeholder: 'dsh-composer-placeholder',
};

function resolveInitialSessionId(): string {
  if (typeof window === 'undefined') {
    return DEFAULT_SESSION_ID;
  }
  const param = new URLSearchParams(window.location.search).get('session');
  if (typeof param === 'string' && param.trim().length > 0) {
    return param.trim();
  }
  return DEFAULT_SESSION_ID;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function extractErrorMessage(parsed: unknown, fallback: string): string {
  if (isRecord(parsed)) {
    if (typeof parsed.error === 'string' && parsed.error.length > 0) {
      return parsed.error;
    }
    if (typeof parsed.message === 'string' && parsed.message.length > 0) {
      return parsed.message;
    }
  }
  return fallback;
}

async function postJson<TResponse>(
  endpoint: string,
  payload?: unknown,
  signal?: AbortSignal,
): Promise<{ ok: true; data: TResponse } | { ok: false; error: string }> {
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: payload !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
      ...(signal !== undefined ? { signal } : {}),
    });

    const rawText = await res.text();
    let parsed: unknown;
    let parseFailed = false;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parseFailed = true;
      }
    }

    if (!res.ok) {
      const fallback =
        rawText.trim().length > 0 ? rawText.trim() : `Host returned HTTP ${res.status}`;
      return {
        ok: false,
        error: extractErrorMessage(parsed, fallback),
      };
    }

    if (parseFailed || !isRecord(parsed)) {
      return {
        ok: false,
        error: 'Invalid JSON response from server',
      };
    }

    if (parsed.ok === false) {
      return {
        ok: false,
        error: extractErrorMessage(parsed, `Host returned HTTP ${res.status}`),
      };
    }

    return { ok: true, data: parsed as TResponse };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function readSessionMessages(
  sessionId: string,
): Promise<{ ok: true; data: ReadSessionMessagesResult } | { ok: false; error: string }> {
  const payload: ReadSessionMessagesInput = { sessionId };
  const result = await postJson<ReadSessionMessagesResponse>(READ_SESSION_ENDPOINT, payload);
  if (!result.ok) {
    return result;
  }
  if (!result.data.ok) {
    return { ok: false, error: result.data.error };
  }
  return { ok: true, data: result.data };
}

async function appendSessionMessage(
  sessionId: string,
  text: string,
  signal?: AbortSignal,
): Promise<{ ok: true; data: AppendSessionMessageResult } | { ok: false; error: string }> {
  const payload: AppendSessionMessageInput = { sessionId, text };
  const result = await postJson<AppendSessionMessageResponse>(
    APPEND_SESSION_ENDPOINT,
    payload,
    signal,
  );
  if (!result.ok) {
    return result;
  }
  if (!result.data.ok) {
    return { ok: false, error: result.data.error };
  }
  return { ok: true, data: result.data };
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

function $clearComposerDraft(): void {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);
  root.selectEnd();
}

interface AuthenticatedComposerProps {
  editor: LexicalEditor;
  activeUserId: string;
  activeSessionId: string;
  messages: PersistedUserMessage[];
  onAppended: (result: AppendSessionMessageResult) => void;
  onBackToLanding: () => void;
}

function AuthenticatedComposer({
  editor,
  activeUserId,
  activeSessionId,
  messages,
  onAppended,
  onBackToLanding,
}: AuthenticatedComposerProps) {
  const machineRef = useRef<SubmitMachine | null>(null);
  if (machineRef.current === null) {
    machineRef.current = new SubmitMachine();
  }
  const machine = machineRef.current;

  const scrollRef = useRef<HTMLDivElement>(null!);
  const [text, setText] = useState<string>('');
  const [phase, setPhase] = useState<InputState['phase']>(() => machine.state.phase);
  const [validationMessage, setValidationMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitReceipt, setSubmitReceipt] = useState<AppendSessionMessageResult | null>(null);

  const runSubmission = useCallback(
    async (source: 'enter' | 'click'): Promise<void> => {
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
          setValidationMessage('请输入非空消息后再提交。');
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

        const response = await appendSessionMessage(
          activeSessionId,
          effect.draft,
          effect.attempt.signal,
        );

        if (response.ok) {
          const settleEffects = machine.dispatch({
            type: 'sink-settled',
            attempt: effect.attempt,
            ok: true,
          });
          setPhase(machine.state.phase);
          setSubmitReceipt(response.data);
          setErrorMessage(null);
          onAppended(response.data);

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
          // On failure, SubmitMachine returns to 'plain' WITHOUT clearing the draft.
          setErrorMessage(response.error);
        }
      }
    },
    [activeSessionId, editor, machine, onAppended],
  );

  const runSubmissionRef = useRef(runSubmission);
  runSubmissionRef.current = runSubmission;

  useEffect(() => {
    editor.update(
      () => {
        const root = $getRoot();
        if (root.getChildrenSize() === 0) {
          root.append($createParagraphNode());
        }
      },
      { discrete: true, tag: HISTORY_MERGE_TAG },
    );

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

  const machineBusy = phase === 'sending' || phase === 'adjudicating' || phase === 'submitting';

  return (
    <div
      className="dsh-authenticated-session"
      data-auth-state="authenticated"
      data-active-user-id={activeUserId}
      data-active-session-id={activeSessionId}
    >
      <div className="dsh-session-bar">
        <span>
          当前用户: <strong>{activeUserId}</strong> · 会话: <strong>{activeSessionId}</strong>
        </span>
        <button
          type="button"
          className="dsh-secondary-btn"
          data-back-to-landing-btn=""
          onClick={onBackToLanding}
        >
          返回着陆页
        </button>
      </div>

      <section className="dsh-session-history-box" aria-label="会话历史">
        <h2>会话历史（仅用户持久化消息，无助手回复）</h2>
        <div className="dsh-session-history" data-session-history="">
          {messages.length === 0 ? (
            <p className="dsh-history-empty">当前会话暂无历史消息。</p>
          ) : (
            messages.map((msg) => (
              <article
                key={msg.messageId}
                className="dsh-history-item"
                data-message-id={msg.messageId}
                data-message-seq={msg.seq}
              >
                <div className="dsh-history-meta">
                  <span>#{msg.seq}</span>
                  <span>{msg.messageId}</span>
                  <span>{msg.timestamp}</span>
                </div>
                <div className="dsh-history-text" data-message-text="">
                  {msg.text}
                </div>
              </article>
            ))
          )}
        </div>
      </section>

      <div className="dsh-composer-surface" data-composer-layer="official-dsh-editor">
        <DraftEditor
          classNames={EDITOR_CLASS_NAMES}
          editor={editor}
          scrollRef={scrollRef}
          editable={!machineBusy}
          editorDisabled={machineBusy}
          phase={phase}
          placeholderText="输入消息（Shift+Enter 换行，Enter 提交）..."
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
          {phase === 'sending' ? '发送中...' : '发送消息'}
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

      {submitReceipt !== null && (
        <pre className="dsh-submit-receipt" data-submit-receipt="" aria-live="polite">
          {JSON.stringify(submitReceipt, null, 2)}
        </pre>
      )}
    </div>
  );
}

interface SessionReopenRootProps {
  editor: LexicalEditor;
  onMounted: () => void;
}

function SessionReopenRoot({ editor, onMounted }: SessionReopenRootProps) {
  const mountedRef = useRef(false);
  const onMountedRef = useRef(onMounted);
  onMountedRef.current = onMounted;

  const [authState, setAuthState] = useState<AuthState>('public-landing');
  const [sessionIdInput, setSessionIdInput] = useState<string>(() => resolveInitialSessionId());
  const [activeUserId, setActiveUserId] = useState<string>('');
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [messages, setMessages] = useState<PersistedUserMessage[]>([]);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      onMountedRef.current();
    }
  }, []);

  const openSessionWithExistingCookie = useCallback(async () => {
    const targetSessionId = sessionIdInput.trim();
    if (!targetSessionId) {
      setAuthError('请输入有效的 Session ID。');
      return;
    }
    setAuthBusy(true);
    setAuthError(null);
    try {
      const readRes = await readSessionMessages(targetSessionId);
      if (!readRes.ok) {
        setAuthError(readRes.error);
        return;
      }
      setActiveUserId(readRes.data.userId);
      setActiveSessionId(readRes.data.sessionId);
      setMessages(readRes.data.messages);
      setAuthState('authenticated');
    } finally {
      setAuthBusy(false);
    }
  }, [sessionIdInput]);

  const signInDemoAndOpen = useCallback(async () => {
    const targetSessionId = sessionIdInput.trim();
    if (!targetSessionId) {
      setAuthError('请输入有效的 Session ID。');
      return;
    }
    setAuthBusy(true);
    setAuthError(null);
    try {
      const demoRes = await postJson<{ ok: boolean; user?: { id?: string } }>(
        DEMO_SESSION_ENDPOINT,
      );
      if (!demoRes.ok) {
        setAuthError(demoRes.error);
        return;
      }
      const readRes = await readSessionMessages(targetSessionId);
      if (!readRes.ok) {
        setAuthError(readRes.error);
        return;
      }
      setActiveUserId(readRes.data.userId);
      setActiveSessionId(readRes.data.sessionId);
      setMessages(readRes.data.messages);
      setAuthState('authenticated');
    } finally {
      setAuthBusy(false);
    }
  }, [sessionIdInput]);

  const handleAppended = useCallback((result: AppendSessionMessageResult) => {
    setMessages((prev) => {
      if (prev.some((m) => m.messageId === result.messageId)) {
        return prev;
      }
      return [
        ...prev,
        {
          messageId: result.messageId,
          seq: result.seq,
          text: result.text,
          timestamp: result.timestamp,
          eventType: result.eventType,
        },
      ];
    });
  }, []);

  const handleBackToLanding = useCallback(() => {
    setAuthState('public-landing');
    setActiveUserId('');
    setActiveSessionId('');
    setMessages([]);
    setAuthError(null);
  }, []);

  return (
    <section className="dsh-session-reopen-root" data-session-reopen-root="true">
      <style>{`
        .dsh-session-reopen-root {
          display: flex;
          flex-direction: column;
          gap: 12px;
          font-family: system-ui, -apple-system, sans-serif;
        }
        .dsh-landing-panel {
          display: flex;
          flex-direction: column;
          gap: 10px;
          padding: 14px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          background: #f8fafc;
        }
        .dsh-landing-label {
          font-size: 13px;
          font-weight: 600;
        }
        .dsh-session-id-input {
          padding: 8px 10px;
          border: 1px solid #cbd5e1;
          border-radius: 6px;
          font: inherit;
          font-size: 14px;
        }
        .dsh-landing-actions {
          display: flex;
          flex-wrap: wrap;
          gap: 10px;
        }
        .dsh-primary-btn,
        .dsh-composer-submit {
          padding: 8px 14px;
          border-radius: 6px;
          border: 1px solid #0f172a;
          background: #0f172a;
          color: #ffffff;
          cursor: pointer;
          font: inherit;
          font-size: 14px;
        }
        .dsh-secondary-btn {
          padding: 8px 14px;
          border-radius: 6px;
          border: 1px solid #475569;
          background: #ffffff;
          color: #0f172a;
          cursor: pointer;
          font: inherit;
          font-size: 14px;
        }
        .dsh-primary-btn:disabled,
        .dsh-secondary-btn:disabled,
        .dsh-composer-submit:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }
        .dsh-auth-error,
        .dsh-composer-error {
          padding: 8px 10px;
          border-radius: 6px;
          font-size: 13px;
          background: #fee2e2;
          color: #991b1b;
          border: 1px solid #fca5a5;
        }
        .dsh-authenticated-session {
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .dsh-session-bar {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 8px 12px;
          border-radius: 6px;
          background: #f1f5f9;
          font-size: 13px;
        }
        .dsh-session-history-box {
          display: flex;
          flex-direction: column;
          gap: 8px;
        }
        .dsh-session-history-box h2 {
          margin: 0;
          font-size: 14px;
          font-weight: 600;
        }
        .dsh-session-history {
          display: flex;
          flex-direction: column;
          gap: 8px;
          max-height: 280px;
          overflow-y: auto;
          padding: 10px;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
          background: #f8fafc;
        }
        .dsh-history-empty {
          margin: 0;
          color: #64748b;
          font-size: 13px;
        }
        .dsh-history-item {
          padding: 8px 10px;
          border-radius: 6px;
          background: #ffffff;
          border: 1px solid #e2e8f0;
        }
        .dsh-history-meta {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          font-size: 11px;
          color: #64748b;
          margin-bottom: 4px;
        }
        .dsh-history-text {
          white-space: pre-wrap;
          word-break: break-word;
          font-size: 14px;
          line-height: 1.5;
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
        .dsh-composer-validation {
          padding: 8px 10px;
          border-radius: 6px;
          font-size: 13px;
          background: #fef9c3;
          color: #854d0e;
          border: 1px solid #fde047;
        }
        .dsh-submit-receipt {
          padding: 10px 12px;
          border-radius: 6px;
          background: #f8fafc;
          border: 1px solid #cbd5e1;
          font-size: 12px;
          white-space: pre-wrap;
          margin: 0;
        }
      `}</style>

      {authState === 'public-landing' ? (
        <div className="dsh-landing-panel" data-auth-state="public-landing">
          <label className="dsh-landing-label" htmlFor="session-id-input">
            Session ID
          </label>
          <input
            id="session-id-input"
            className="dsh-session-id-input"
            type="text"
            value={sessionIdInput}
            onChange={(e) => setSessionIdInput(e.target.value)}
            disabled={authBusy}
            placeholder="session-alpha"
          />
          <div className="dsh-landing-actions">
            <button
              type="button"
              className="dsh-primary-btn"
              data-signin-demo-btn=""
              disabled={authBusy}
              onClick={() => void signInDemoAndOpen()}
            >
              建立本地合成会话并打开
            </button>
            <button
              type="button"
              className="dsh-secondary-btn"
              data-reopen-session-btn=""
              disabled={authBusy}
              onClick={() => void openSessionWithExistingCookie()}
            >
              用当前会话授权打开历史
            </button>
          </div>
          {authError !== null && (
            <div className="dsh-auth-error" data-auth-error="" role="alert">
              {authError}
            </div>
          )}
        </div>
      ) : (
        <AuthenticatedComposer
          editor={editor}
          activeUserId={activeUserId}
          activeSessionId={activeSessionId}
          messages={messages}
          onAppended={handleAppended}
          onBackToLanding={handleBackToLanding}
        />
      )}
    </section>
  );
}

export async function mountSessionReopenView(
  rootEl: HTMLElement,
): Promise<MountedSessionReopenHandle> {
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
    namespace: 'dsh-session-reopen-composer',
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
    <SessionReopenRoot
      editor={editor}
      onMounted={() => {
        resolveMounted?.();
      }}
    />
  ));

  const unmountRenderer = ctx.uiRenderer.mount(rootEl);
  await mountedPromise;

  return {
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

export const mount = mountSessionReopenView;
