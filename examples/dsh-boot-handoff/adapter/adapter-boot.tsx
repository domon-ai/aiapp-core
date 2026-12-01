import './react-global.ts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Context } from '@deepseek-ai/cordis';
import * as uiRenderer from '@deepseek-ai/dsh-client-ui-renderer/client';

import type { ViewManifestItem } from './client.ts';
import {
  callHostAnalyzeDraft,
  restoreDraftAndFocus,
  snapshotStaticDraft,
} from './handoff.ts';

type DeferredStatus = 'idle' | 'loading' | 'ready' | 'error';

interface DeferredModuleExport {
  mount?: (ctx?: {
    container?: HTMLElement | null;
    hostElement?: HTMLElement | null;
    draftText?: string;
  } | null) => {
    ok?: boolean;
    summary?: string;
  };
}

export interface AdapterMountOptions {
  mountEl: HTMLElement;
  views: ViewManifestItem[];
}

function findViewUrl(views: ViewManifestItem[], id: string): string | undefined {
  return views.find((item) => item.id === id)?.url;
}

function WorkspaceRoot(props: { views: ViewManifestItem[] }) {
  const { views } = props;
  const initialSnapshotRef = useRef<ReturnType<typeof snapshotStaticDraft> | null>(null);
  if (initialSnapshotRef.current === null) {
    initialSnapshotRef.current = snapshotStaticDraft('draft-input');
  }

  const [draft, setDraft] = useState<string>(() => initialSnapshotRef.current?.value ?? '');
  const [analyzing, setAnalyzing] = useState(false);
  const [hostResultText, setHostResultText] = useState<string>(
    'No host action invoked yet (0 host calls).',
  );
  const [deferredStatus, setDeferredStatus] = useState<Record<string, DeferredStatus>>({
    'auto-outline': 'idle',
    'auto-shortcuts': 'idle',
    'ondemand-inspector': 'idle',
  });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const autoOutlineRef = useRef<HTMLDivElement | null>(null);
  const autoShortcutsRef = useRef<HTMLDivElement | null>(null);
  const onDemandRef = useRef<HTMLDivElement | null>(null);
  const handoffDoneRef = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useLayoutEffect(() => {
    if (handoffDoneRef.current) {
      return;
    }
    handoffDoneRef.current = true;

    const snapshot = snapshotStaticDraft('draft-input');
    const staticShell = document.getElementById('static-shell');
    const hadStaticShell = staticShell !== null;
    if (staticShell !== null) {
      staticShell.remove();
    }

    setDraft(snapshot.value);
    restoreDraftAndFocus(textareaRef.current, snapshot);

    document.documentElement.dataset.aiappHandoffLeg = 'adapter';
    document.documentElement.dataset.aiappBootPhase = 'dsh-ready';
    document.documentElement.dataset.aiappOfficialRenderer = 'true';

    window.dispatchEvent(
      new CustomEvent('aiapp:dsh-handoff-ready', {
        detail: {
          leg: 'adapter',
          usedBootHandoff: false,
          replacedStaticShell: hadStaticShell,
          officialRenderer: true,
          preservedDraftLength: snapshot.value.length,
          restoredFocus: snapshot.hadFocus,
        },
      }),
    );
  }, []);

  const loadDeferredModule = async (
    id: 'auto-outline' | 'auto-shortcuts' | 'ondemand-inspector',
    container: HTMLElement | null,
    mode: 'auto' | 'on-demand',
  ): Promise<void> => {
    const url = findViewUrl(views, id);
    if (url === undefined) {
      setDeferredStatus((prev) => ({ ...prev, [id]: 'error' }));
      return;
    }
    setDeferredStatus((prev) => ({ ...prev, [id]: 'loading' }));
    try {
      const mod = (await import(/* @vite-ignore */ url)) as DeferredModuleExport;
      if (typeof mod.mount === 'function') {
        mod.mount({
          container,
          hostElement: container,
          draftText: draftRef.current,
        });
      }
      setDeferredStatus((prev) => ({ ...prev, [id]: 'ready' }));
      window.dispatchEvent(
        new CustomEvent('aiapp:deferred-ready', {
          detail: { id, mode, leg: 'adapter' },
        }),
      );
    } catch {
      setDeferredStatus((prev) => ({ ...prev, [id]: 'error' }));
    }
  };

  useEffect(() => {
    let cancelled = false;
    const rafId = requestAnimationFrame(() => {
      if (cancelled) {
        return;
      }
      void Promise.all([
        loadDeferredModule('auto-outline', autoOutlineRef.current, 'auto'),
        loadDeferredModule('auto-shortcuts', autoShortcutsRef.current, 'auto'),
      ]).then(() => {
        if (!cancelled) {
          window.dispatchEvent(
            new CustomEvent('aiapp:deferred-auto-settled', {
              detail: {
                leg: 'adapter',
                settled: ['auto-outline', 'auto-shortcuts'],
                onDemandState: 'idle',
              },
            }),
          );
        }
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, []);

  const handleAnalyzeDraft = async (): Promise<void> => {
    setAnalyzing(true);
    try {
      const result = await callHostAnalyzeDraft(draft);
      if (result.ok) {
        setHostResultText(JSON.stringify(result.data, null, 2));
      } else {
        setHostResultText(result.error ?? `Host error (${result.status})`);
      }
    } finally {
      setAnalyzing(false);
    }
  };

  const handleLoadOnDemand = (): void => {
    if (
      deferredStatus['ondemand-inspector'] === 'loading' ||
      deferredStatus['ondemand-inspector'] === 'ready'
    ) {
      return;
    }
    void loadDeferredModule('ondemand-inspector', onDemandRef.current, 'on-demand');
  };

  return (
    <section
      id="dsh-workspace"
      data-dsh-mounted="true"
      data-aiapp-leg="adapter"
      data-official-renderer="true"
    >
      <h1>DSH First-Screen Workspace (Adapter Active)</h1>
      <p>
        Mounted via official <code>@deepseek-ai/cordis</code> +{' '}
        <code>@deepseek-ai/dsh-client-ui-renderer</code> (<code>createRoot</code> clean mount;
        static shell replaced).
      </p>

      <label htmlFor="react-draft-input">Draft</label>
      <textarea
        id="react-draft-input"
        ref={textareaRef}
        name="draft"
        rows={4}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder="Type your draft..."
      />

      <div className="workspace-actions">
        <button
          id="react-first-action-btn"
          type="button"
          disabled={analyzing}
          onClick={() => void handleAnalyzeDraft()}
        >
          {analyzing ? 'Analyzing Draft...' : 'Analyze Draft'}
        </button>
      </div>

      <pre id="host-result" aria-live="polite">
        {hostResultText}
      </pre>

      <div className="deferred-panels">
        <div
          ref={autoOutlineRef}
          data-deferred-module="auto-outline"
          data-deferred-mode="auto"
          data-status={deferredStatus['auto-outline']}
          data-deferred-status={deferredStatus['auto-outline']}
          data-deferred-state={deferredStatus['auto-outline']}
        >
          Auto Outline: {deferredStatus['auto-outline']}
        </div>

        <div
          ref={autoShortcutsRef}
          data-deferred-module="auto-shortcuts"
          data-deferred-mode="auto"
          data-status={deferredStatus['auto-shortcuts']}
          data-deferred-status={deferredStatus['auto-shortcuts']}
          data-deferred-state={deferredStatus['auto-shortcuts']}
        >
          Auto Shortcuts: {deferredStatus['auto-shortcuts']}
        </div>

        <div className="ondemand-panel">
          <button
            id="load-ondemand-btn"
            type="button"
            onClick={handleLoadOnDemand}
            disabled={deferredStatus['ondemand-inspector'] === 'loading'}
          >
            Load On-Demand Inspector
          </button>
          <div
            ref={onDemandRef}
            data-deferred-module="ondemand-inspector"
            data-deferred-mode="on-demand"
            data-status={deferredStatus['ondemand-inspector']}
            data-deferred-status={deferredStatus['ondemand-inspector']}
            data-deferred-state={deferredStatus['ondemand-inspector']}
          >
            On-Demand Inspector: {deferredStatus['ondemand-inspector']}
          </div>
        </div>
      </div>
    </section>
  );
}

export async function mount(options: AdapterMountOptions): Promise<() => void> {
  const { mountEl, views } = options;

  const ctx = new Context();
  await ctx.plugin(uiRenderer);

  const emptySessionSnapshot: uiRenderer.StandardSourceBinding = {
    key: undefined,
    hooks: {},
    keyedHooks: {},
    props: {},
  };
  const emptySessionBinding: uiRenderer.HostObservable<uiRenderer.StandardSourceBinding> = {
    getSnapshot: () => emptySessionSnapshot,
    subscribe: () => () => {},
  };
  ctx.slots.installScope('session', {
    current: emptySessionBinding,
    bindingSource: () => emptySessionBinding,
  });

  const disposeSlot = ctx.slots.register(
    { name: 'root' },
    () => <WorkspaceRoot views={views} />,
  );
  const unmountRenderer = ctx.uiRenderer.mount(mountEl);

  return () => {
    unmountRenderer();
    disposeSlot();
    void ctx.fiber.dispose();
  };
}
