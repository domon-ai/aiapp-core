import { Context } from '@deepseek-ai/cordis';
import { createMinimalLocaleService, installParityModuleLoader } from './runtime-bridge.js';
import { UPSTREAM_CLIENT_BUNDLES } from './upstream-bundles.generated.js';

export interface ParitySliceMountContext {
  root: HTMLElement;
  loadOnDemandPanel?: (container: HTMLElement) => Promise<void>;
}

export interface ParitySliceMountHandle {
  unmount: () => void;
}

export interface ParitySliceGlobalState {
  verifiedBundles: Array<{ id: string; version: string; sizeBytes: number; sha256: string }>;
  autoStartedPlugins: string[];
  onDemandLoaded: boolean;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface CordisPluginModule {
  inject?: readonly string[];
  apply: (ctx: Context) => void;
}

export async function mount(mountCtx: ParitySliceMountContext): Promise<ParitySliceMountHandle> {
  const loader = installParityModuleLoader();
  const verifiedBundles: ParitySliceGlobalState['verifiedBundles'] = [];

  for (const bundle of UPSTREAM_CLIENT_BUNDLES) {
    const actualSha = await sha256Hex(bundle.source);
    if (actualSha !== bundle.sha256) {
      throw new Error(
        `[parity-slice] Runtime SHA-256 mismatch for ${bundle.id}: expected ${bundle.sha256}, got ${actualSha}`,
      );
    }
    const fn = new Function(bundle.source);
    fn();
    verifiedBundles.push({
      id: bundle.id,
      version: bundle.version,
      sizeBytes: bundle.sizeBytes,
      sha256: actualSha,
    });
  }

  const uiRendererMod = loader.require('@deepseek-ai/dsh-client-ui-renderer') as CordisPluginModule;
  const shortcutsMod = loader.require('@deepseek-ai/dsh-client-shortcuts') as CordisPluginModule;
  const uiShortcutsMod = loader.require('@deepseek-ai/dsh-client-ui-shortcuts') as CordisPluginModule;

  const ctx = new Context();
  const localeService = createMinimalLocaleService('zh');
  ctx.provide('locale', localeService);

  // Start official ui-renderer first so `ctx.slots` and `ctx.uiRenderer` are ready.
  await ctx.plugin(uiRendererMod);

  const reactMod = loader.require('react') as typeof import('react');
  const onDemandRef: { current: HTMLDivElement | null } = { current: null };

  const RootShellView = ({ renderSlot }: { renderSlot: (key: string) => unknown }) => {
    return reactMod.createElement(
      'div',
      {
        'data-parity-slice-root': 'true',
        style: { fontFamily: 'system-ui, sans-serif', padding: '16px', maxWidth: '720px' },
      },
      reactMod.createElement(
        'div',
        {
          style: {
            marginBottom: '12px',
            padding: '12px',
            border: '1px solid #e2e8f0',
            borderRadius: '8px',
          },
        },
        reactMod.createElement(
          'div',
          { style: { fontSize: '13px', color: '#475569', marginBottom: '8px' } },
          'Official Settings -> General -> Shortcuts (verbatim @deepseek-ai/dsh-client-ui-shortcuts)',
        ),
        renderSlot('settings.general.item'),
      ),
      reactMod.createElement(
        'div',
        { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
        reactMod.createElement(
          'button',
          {
            type: 'button',
            'data-on-demand-trigger': 'true',
            onClick: () => {
              if (onDemandRef.current && mountCtx.loadOnDemandPanel) {
                void mountCtx.loadOnDemandPanel(onDemandRef.current);
              }
            },
            style: {
              padding: '6px 12px',
              borderRadius: '6px',
              border: '1px solid #94a3b8',
              background: '#ffffff',
              cursor: 'pointer',
            },
          },
          'Load On-Demand Panel',
        ),
      ),
      reactMod.createElement('div', {
        id: 'on-demand-mount',
        ref: (el: HTMLDivElement | null) => {
          onDemandRef.current = el;
        },
      }),
      renderSlot('shell.overlay'),
    );
  };

  const slotsService = (ctx as unknown as {
    slots: {
      installLocale: (face: ReturnType<typeof createMinimalLocaleService>) => void;
      installScope: (
        scope: string,
        adapter: {
          current: { getSnapshot: () => unknown; subscribe: (fn: () => void) => () => void };
          bindingSource: () => { getSnapshot: () => unknown; subscribe: (fn: () => void) => () => void };
          renderArea: (binding: unknown, props: { children?: unknown }) => unknown;
        },
      ) => void;
      register: (
        options: {
          name: string;
          id: string;
          children?: Record<string, { kind: 'list' | 'single' | 'chain'; scope?: 'root' | 'session' | 'session-maybe' }>;
        },
        component: (props: { renderSlot: (key: string) => unknown }) => unknown,
      ) => () => void;
    };
  }).slots;

  const emptyScopeSnapshot = {
    key: 'parity-slice-session',
    hooks: {},
    keyedHooks: {},
    props: {},
  };
  const emptyScopeBinding = {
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
  slotsService.register(
    {
      name: 'root',
      id: 'parity-slice-root',
      children: {
        'settings.general.item': { kind: 'list', scope: 'root' },
        'shell.overlay': { kind: 'list', scope: 'root' },
      },
    },
    RootShellView,
  );

  const autoStartedPlugins: string[] = [];
  if (
    (ctx as unknown as { uiRenderer?: unknown; slots?: unknown }).uiRenderer &&
    (ctx as unknown as { slots?: unknown }).slots
  ) {
    autoStartedPlugins.push('@deepseek-ai/dsh-client-ui-renderer');
  }

  await ctx.plugin(shortcutsMod);
  const shortcutsService = (ctx as unknown as {
    shortcuts?: {
      catalog?: { getSnapshot: () => readonly Array<{ id: string }> };
    };
  }).shortcuts;
  if (shortcutsService?.catalog) {
    autoStartedPlugins.push('@deepseek-ai/dsh-client-shortcuts');
  }

  await ctx.plugin(uiShortcutsMod);
  const catalogIds = shortcutsService?.catalog?.getSnapshot().map((entry) => entry.id) ?? [];
  if (catalogIds.includes('shortcuts.open')) {
    autoStartedPlugins.push('@deepseek-ai/dsh-client-ui-shortcuts');
  }

  const uiRendererService = (ctx as unknown as {
    uiRenderer: { mount: (container: HTMLElement) => () => void };
  }).uiRenderer;
  const unmountRenderer = uiRendererService.mount(mountCtx.root);

  const globalState: ParitySliceGlobalState = {
    verifiedBundles,
    autoStartedPlugins,
    onDemandLoaded: false,
  };
  (window as unknown as { __AIAPP_PARITY_SLICE__: ParitySliceGlobalState }).__AIAPP_PARITY_SLICE__ =
    globalState;

  return {
    unmount() {
      unmountRenderer();
      ctx.scope.dispose();
    },
  };
}

export default mount;
