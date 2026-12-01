import './react-classic-shim.ts';
import { useEffect, useRef, useState } from 'react';
import { Context } from '@deepseek-ai/cordis';
import {
  apply as applyUiRenderer,
  type HostObservable,
  type StandardSourceBinding,
} from '@deepseek-ai/dsh-client-ui-renderer/client';
import type {
  DeferredModuleHandle,
  DeferredMountContext,
  DeferredMountResult,
} from '../action/types.ts';
import type { MountDshReferenceOptions, ServerTimingIdentity } from './client.ts';

export const PROVENANCE = {
  leg: 'reference',
  officialUpstreamModules: [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-renderer/client (BootHandoff / mountApp)',
  ],
  explicitTestFixtures: [
    'ReferenceWorkspace (minimal root slot component registered into ctx.slots)',
  ],
} as const;

type DeferredState = 'idle' | 'loading' | 'ready' | 'error';

interface DeferredEntryState {
  state: DeferredState;
  summary: string;
}

interface DeferredViewExports {
  deferredModule?: DeferredModuleHandle;
  mount?: (ctx?: DeferredMountContext | null) => DeferredMountResult;
}

function scheduleIdle(cb: () => void): () => void {
  const win = window as Window & {
    requestIdleCallback?: (fn: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(cb, { timeout: 250 });
    return () => {
      win.cancelIdleCallback?.(id);
    };
  }
  const timer = window.setTimeout(cb, 0);
  return () => {
    window.clearTimeout(timer);
  };
}

async function loadAndMountDeferred(
  url: string | undefined,
  container: HTMLElement | null,
  hostElement: HTMLElement,
  draftText: string,
): Promise<DeferredMountResult> {
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error('Deferred module URL is missing from #aiapp-views.');
  }
  const mod = (await import(url)) as DeferredViewExports;
  const mountFn = mod.deferredModule?.mount ?? mod.mount;
  if (typeof mountFn !== 'function') {
    throw new Error('Deferred module does not expose mount().');
  }
  return mountFn({
    container,
    hostElement,
    draftText,
  });
}

interface ReferenceWorkspaceProps {
  options: MountDshReferenceOptions;
}

function ReferenceWorkspace({ options }: ReferenceWorkspaceProps) {
  const { rootEl, deferredUrls, callHostAnalyzeDraft, serverTiming } = options;
  const [draft, setDraft] = useState('');
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const [submitting, setSubmitting] = useState(false);
  const [hostResult, setHostResult] = useState('No host call yet.');

  const [outline, setOutline] = useState<DeferredEntryState>({
    state: 'idle',
    summary: 'Waiting for idle auto-load…',
  });
  const [shortcuts, setShortcuts] = useState<DeferredEntryState>({
    state: 'idle',
    summary: 'Waiting for idle auto-load…',
  });
  const [inspector, setInspector] = useState<DeferredEntryState>({
    state: 'idle',
    summary: 'Idle (zero network requests until clicked).',
  });

  const outlineElRef = useRef<HTMLDivElement | null>(null);
  const shortcutsElRef = useRef<HTMLDivElement | null>(null);
  const inspectorElRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    document.documentElement.dataset.aiappHandoffLeg = 'reference';
    document.documentElement.dataset.aiappBootPhase = 'dsh-ready';
    document.documentElement.dataset.aiappOfficialRenderer = 'true';

    window.dispatchEvent(
      new CustomEvent<{
        leg: 'reference';
        usedBootHandoff: true;
        officialRenderer: true;
        serverTiming: ServerTimingIdentity | null;
      }>('aiapp:dsh-handoff-ready', {
        detail: {
          leg: 'reference',
          usedBootHandoff: true,
          officialRenderer: true,
          serverTiming,
        },
      }),
    );

    let cancelled = false;
    const cancelIdle = scheduleIdle(() => {
      if (cancelled) return;
      setOutline({ state: 'loading', summary: 'Loading auto-outline…' });
      setShortcuts({ state: 'loading', summary: 'Loading auto-shortcuts…' });

      const p1 = loadAndMountDeferred(
        deferredUrls['auto-outline'],
        outlineElRef.current,
        rootEl,
        draftRef.current,
      )
        .then((res) => {
          if (!cancelled) {
            setOutline({ state: 'ready', summary: res.summary });
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            const msg = err instanceof Error ? err.message : String(err);
            setOutline({ state: 'error', summary: `Failed: ${msg}` });
          }
        });

      const p2 = loadAndMountDeferred(
        deferredUrls['auto-shortcuts'],
        shortcutsElRef.current,
        rootEl,
        draftRef.current,
      )
        .then((res) => {
          if (!cancelled) {
            setShortcuts({ state: 'ready', summary: res.summary });
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            const msg = err instanceof Error ? err.message : String(err);
            setShortcuts({ state: 'error', summary: `Failed: ${msg}` });
          }
        });

      void Promise.all([p1, p2]).then(() => {
        if (!cancelled) {
          window.dispatchEvent(
            new CustomEvent('aiapp:deferred-auto-settled', {
              detail: {
                leg: 'reference',
                modules: ['auto-outline', 'auto-shortcuts'],
              },
            }),
          );
        }
      });
    });

    return () => {
      cancelled = true;
      cancelIdle();
    };
  }, [deferredUrls, rootEl, serverTiming]);

  async function handleAnalyze() {
    setSubmitting(true);
    try {
      const result = await callHostAnalyzeDraft(draft);
      setHostResult(result.text);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLoadOnDemand() {
    setInspector({ state: 'loading', summary: 'Loading ondemand-inspector…' });
    try {
      const res = await loadAndMountDeferred(
        deferredUrls['ondemand-inspector'],
        inspectorElRef.current,
        rootEl,
        draftRef.current,
      );
      setInspector({ state: 'ready', summary: res.summary });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setInspector({ state: 'error', summary: `Failed: ${msg}` });
    }
  }

  return (
    <section id="dsh-workspace" data-dsh-mounted="true" data-handoff-leg="reference">
      <h1>DSH Reference Workspace (Official BootHandoff)</h1>
      <p>
        Mounted via official <code>@deepseek-ai/cordis</code> +{' '}
        <code>@deepseek-ai/dsh-client-ui-renderer/client</code> (<code>BootHandoff</code>{' '}
        <code>hydrateRoot</code>).
      </p>
      <div>
        <label htmlFor="react-draft-input">Draft</label>
        <textarea
          id="react-draft-input"
          name="draft"
          rows={4}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Type your draft..."
        />
      </div>
      <div style={{ marginTop: '0.75rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
        <button
          id="react-first-action-btn"
          type="button"
          disabled={submitting}
          onClick={() => {
            void handleAnalyze();
          }}
        >
          {submitting ? 'Analyzing…' : 'Analyze Draft'}
        </button>
        <button
          id="load-ondemand-btn"
          type="button"
          disabled={inspector.state === 'loading' || inspector.state === 'ready'}
          onClick={() => {
            void handleLoadOnDemand();
          }}
        >
          Load On-Demand Inspector
        </button>
      </div>
      <pre id="host-result" role="status">
        {hostResult}
      </pre>
      <div className="deferred-grid">
        <div
          ref={outlineElRef}
          className="deferred-card"
          data-deferred-module="auto-outline"
          data-deferred-state={outline.state}
        >
          <strong>auto-outline</strong> ({outline.state}): {outline.summary}
        </div>
        <div
          ref={shortcutsElRef}
          className="deferred-card"
          data-deferred-module="auto-shortcuts"
          data-deferred-state={shortcuts.state}
        >
          <strong>auto-shortcuts</strong> ({shortcuts.state}): {shortcuts.summary}
        </div>
        <div
          ref={inspectorElRef}
          className="deferred-card"
          data-deferred-module="ondemand-inspector"
          data-deferred-state={inspector.state}
        >
          <strong>ondemand-inspector</strong> ({inspector.state}): {inspector.summary}
        </div>
      </div>
    </section>
  );
}

export async function mountDshReference(options: MountDshReferenceOptions): Promise<() => void> {
  const ctx = new Context();
  await ctx.plugin({ apply: applyUiRenderer });
  const emptyStandardBinding: StandardSourceBinding = {
    key: undefined,
    hooks: {},
    keyedHooks: {},
    props: {},
  };
  const emptySessionBinding: HostObservable<StandardSourceBinding> = {
    getSnapshot: () => emptyStandardBinding,
    subscribe: () => () => {},
  };
  ctx.slots.installScope('session', {
    current: emptySessionBinding,
    bindingSource: () => emptySessionBinding,
  });
  const disposeSlot = ctx.slots.register({ name: 'root' }, () => (
    <ReferenceWorkspace options={options} />
  ));
  const unmountUi = ctx.uiRenderer.mount(options.rootEl);
  return () => {
    unmountUi();
    disposeSlot();
  };
}
