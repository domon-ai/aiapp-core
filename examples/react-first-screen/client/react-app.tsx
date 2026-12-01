import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ReactElement,
} from 'react';
import { createRoot } from 'react-dom/client';
import {
  restoreDraftAndFocus,
  snapshotStaticDraft,
  type HostAnalyzeResult,
} from './handoff.js';
import type {
  DeferredActivationContext,
  DeferredModuleSpec,
} from '../deferred/types.js';

export interface MountReactWorkspaceOptions {
  mountEl: HTMLElement;
  staticShellEl: HTMLElement | null;
  deferredUrls: Record<string, string>;
  callHostAnalyzeDraft: (text: string) => Promise<HostAnalyzeResult>;
}

type DeferredModuleId = 'auto-outline' | 'auto-shortcuts' | 'ondemand-inspector';
type DeferredModuleState = 'idle' | 'loading' | 'ready' | 'error';

interface DeferredModuleExports {
  deferredModule?: DeferredModuleSpec;
}

const AUTO_DEFERRED_IDS: readonly DeferredModuleId[] = ['auto-outline', 'auto-shortcuts'];

function scheduleAfterFirstPaint(callback: () => void): () => void {
  let cancelled = false;
  let rafId: number | null = null;

  queueMicrotask(() => {
    if (cancelled) {
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        if (!cancelled) {
          callback();
        }
      });
    } else {
      callback();
    }
  });

  return () => {
    cancelled = true;
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
  };
}

function WorkspaceApp({
  staticShellEl,
  deferredUrls,
  callHostAnalyzeDraft,
}: Omit<MountReactWorkspaceOptions, 'mountEl'>): ReactElement {
  const [draft, setDraft] = useState<string>(() => snapshotStaticDraft()?.value ?? '');
  const draftRef = useRef<string>(draft);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [hostResult, setHostResult] = useState<string>('');
  const [analyzing, setAnalyzing] = useState<boolean>(false);

  const [deferredStates, setDeferredStates] = useState<
    Record<DeferredModuleId, DeferredModuleState>
  >({
    'auto-outline': 'idle',
    'auto-shortcuts': 'idle',
    'ondemand-inspector': 'idle',
  });

  const [autoOutlineSummary, setAutoOutlineSummary] = useState<string>(
    'Pending auto-activation...',
  );
  const [autoShortcutsSummary, setAutoShortcutsSummary] = useState<string>(
    'Pending auto-activation...',
  );
  const [onDemandSummary, setOnDemandSummary] = useState<string>(
    'Idle — click "Load On-Demand Inspector" to load and inspect UTF-8 bytes.',
  );

  const autoOutlineSpecRef = useRef<DeferredModuleSpec | null>(null);
  const onDemandSpecRef = useRef<DeferredModuleSpec | null>(null);
  const cleanupsRef = useRef<Array<() => void>>([]);

  const handleAnalyzeDraft = useCallback(async () => {
    setAnalyzing(true);
    try {
      const result = await callHostAnalyzeDraft(draftRef.current);
      setHostResult(JSON.stringify(result.data ?? result, null, 2));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setHostResult(JSON.stringify({ ok: false, error: message }, null, 2));
    } finally {
      setAnalyzing(false);
    }
  }, [callHostAnalyzeDraft]);

  const triggerAnalyzeRef = useRef<() => Promise<void>>(handleAnalyzeDraft);
  triggerAnalyzeRef.current = handleAnalyzeDraft;

  const updateDeferredSummary = useCallback((id: DeferredModuleId, summary: string) => {
    if (id === 'auto-outline') {
      setAutoOutlineSummary(summary);
    } else if (id === 'auto-shortcuts') {
      setAutoShortcutsSummary(summary);
    } else {
      setOnDemandSummary(summary);
    }
  }, []);

  const activateDeferredModule = useCallback(
    async (id: DeferredModuleId, mode: 'auto' | 'on-demand'): Promise<void> => {
      const url = deferredUrls[id];
      if (url === undefined) {
        setDeferredStates((prev) => ({ ...prev, [id]: 'error' }));
        updateDeferredSummary(id, `Missing view URL for ${id}`);
        return;
      }

      setDeferredStates((prev) => ({ ...prev, [id]: 'loading' }));
      try {
        const mod = (await import(url)) as DeferredModuleExports;
        const spec = mod.deferredModule;
        if (spec === undefined) {
          throw new Error(`Module ${id} does not export deferredModule`);
        }

        const ctx: DeferredActivationContext = {
          viewId: id,
          targetWindow: window,
          targetDocument: document,
          getDraft: () => draftRef.current,
          onTriggerFirstAction: () => {
            void triggerAnalyzeRef.current();
          },
        };
        const activated = spec.activate(ctx);
        if (typeof activated.cleanup === 'function') {
          cleanupsRef.current.push(activated.cleanup);
        }

        if (id === 'auto-outline') {
          autoOutlineSpecRef.current = spec;
        } else if (id === 'ondemand-inspector') {
          onDemandSpecRef.current = spec;
        }

        setDeferredStates((prev) => ({ ...prev, [id]: 'ready' }));
        updateDeferredSummary(id, activated.summary);
        window.dispatchEvent(
          new CustomEvent('aiapp:deferred-ready', {
            detail: { id, mode },
          }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setDeferredStates((prev) => ({ ...prev, [id]: 'error' }));
        updateDeferredSummary(id, `Failed to load ${id}: ${message}`);
      }
    },
    [deferredUrls, updateDeferredSummary],
  );

  useLayoutEffect(() => {
    const snapshot = snapshotStaticDraft();
    const targetEl = textareaRef.current;

    if (snapshot !== null && targetEl !== null) {
      draftRef.current = snapshot.value;
      setDraft(snapshot.value);
      targetEl.value = snapshot.value;
    }

    const shellToRemove = staticShellEl ?? document.getElementById('static-shell');
    shellToRemove?.remove();

    if (snapshot !== null && targetEl !== null) {
      restoreDraftAndFocus(targetEl, snapshot);
    }

    document.documentElement.dataset.aiappBootPhase = 'react-ready';
    window.dispatchEvent(new CustomEvent('aiapp:react-ready'));

    const cancelSchedule = scheduleAfterFirstPaint(() => {
      void Promise.allSettled(
        AUTO_DEFERRED_IDS.map((id) => activateDeferredModule(id, 'auto')),
      ).then(() => {
        window.dispatchEvent(new CustomEvent('aiapp:deferred-auto-settled'));
      });
    });

    return () => {
      cancelSchedule();
      for (const cleanup of cleanupsRef.current) {
        try {
          cleanup();
        } catch {
          // Ignore cleanup errors during unmount.
        }
      }
      cleanupsRef.current = [];
    };
  }, [activateDeferredModule, staticShellEl]);

  const handleDraftChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>) => {
      const nextValue = event.target.value;
      draftRef.current = nextValue;
      setDraft(nextValue);

      if (autoOutlineSpecRef.current !== null) {
        const res = autoOutlineSpecRef.current.activate({
          viewId: 'auto-outline',
          getDraft: () => nextValue,
          targetWindow: window,
          targetDocument: document,
        });
        setAutoOutlineSummary(res.summary);
      }

      if (onDemandSpecRef.current !== null) {
        const res = onDemandSpecRef.current.activate({
          viewId: 'ondemand-inspector',
          getDraft: () => nextValue,
          targetWindow: window,
          targetDocument: document,
        });
        setOnDemandSummary(res.summary);
      }
    },
    [],
  );

  const handleLoadOnDemand = useCallback(() => {
    if (deferredStates['ondemand-inspector'] === 'loading') {
      return;
    }
    void activateDeferredModule('ondemand-inspector', 'on-demand');
  }, [activateDeferredModule, deferredStates]);

  return (
    <section
      id="react-workspace"
      data-react-mounted="true"
      aria-labelledby="react-workspace-heading"
    >
      <h1 id="react-workspace-heading">React First-Screen Workspace (Interactive)</h1>
      <p>Interactive React 19 workspace active. Draft and focus preserved across handoff.</p>

      <div className="field">
        <label htmlFor="react-draft-input">Draft</label>
        <textarea
          ref={textareaRef}
          id="react-draft-input"
          name="draft"
          rows={4}
          value={draft}
          onChange={handleDraftChange}
          placeholder="Type your draft..."
        />
      </div>

      <div className="actions">
        <button
          id="react-first-action-btn"
          type="button"
          disabled={analyzing}
          onClick={() => {
            void handleAnalyzeDraft();
          }}
        >
          Analyze Draft (Host)
        </button>
        <button
          id="load-ondemand-btn"
          type="button"
          disabled={deferredStates['ondemand-inspector'] === 'loading'}
          onClick={handleLoadOnDemand}
        >
          Load On-Demand Inspector
        </button>
      </div>

      <pre id="host-result" aria-live="polite">
        {hostResult}
      </pre>

      <div className="deferred-badges">
        <span
          data-deferred-module="auto-outline"
          data-deferred-state={deferredStates['auto-outline']}
        >
          auto-outline: {deferredStates['auto-outline']}
        </span>
        <span
          data-deferred-module="auto-shortcuts"
          data-deferred-state={deferredStates['auto-shortcuts']}
        >
          auto-shortcuts: {deferredStates['auto-shortcuts']}
        </span>
        <span
          data-deferred-module="ondemand-inspector"
          data-deferred-state={deferredStates['ondemand-inspector']}
        >
          ondemand-inspector: {deferredStates['ondemand-inspector']}
        </span>
      </div>

      <section id="auto-outline-panel" aria-label="Auto Outline">
        <h2>Outline (auto)</h2>
        <p>{autoOutlineSummary}</p>
        <p>{autoShortcutsSummary}</p>
      </section>

      <section id="ondemand-inspector-panel" aria-label="On-Demand Inspector">
        <h2>Inspector (on-demand)</h2>
        <p>{onDemandSummary}</p>
      </section>
    </section>
  );
}

/**
 * Mounts the React 19 interactive workspace onto `#react-mount` via `createRoot`
 * (never `hydrateRoot`), replacing `#static-shell` after transferring draft & focus.
 */
export function mountReactWorkspace(options: MountReactWorkspaceOptions): () => void {
  const root = createRoot(options.mountEl);
  root.render(
    <WorkspaceApp
      staticShellEl={options.staticShellEl}
      deferredUrls={options.deferredUrls}
      callHostAnalyzeDraft={options.callHostAnalyzeDraft}
    />,
  );
  return () => {
    root.unmount();
  };
}
