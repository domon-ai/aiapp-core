// Real DSH/Cordis contribution plugins and scoped lifecycle mounting helper.
// Uses structural Cordis types so root `pnpm typecheck` passes without
// `@deepseek-ai/cordis` in root `node_modules`, while executing against
// `vendor/dsh-kernel/0.2.2-rc.4/base.mjs` inside `workerd`.

export const SCOPED_TEXT_COUNTER_PLUGIN_NAME = 'scoped-text-counter' as const;
export const FORMAT_NORMALIZER_PLUGIN_NAME = 'format-normalizer' as const;
export const FORMAT_STYLER_PLUGIN_NAME = 'format-styler' as const;

export const SCOPED_GROUP_SERVICES = ['textNormalizer', 'textStyler'] as const;

export type TextStyleMode = 'upper' | 'title' | 'slug';

export interface TextCounterResult {
  chars: number;
  utf8Bytes: number;
  lines: number;
  cjkCount: number;
}

export interface ScopedTextCounterService {
  count(text: string): TextCounterResult;
}

export interface TextNormalizerService {
  normalize(text: string): string;
}

export interface TextStylerService {
  style(text: string, mode: TextStyleMode): string;
}

export interface ScopedLifecycleEvidence {
  mountedPlugins: string[];
  disposedPlugins: string[];
  servicesPresent: string[];
  missingServices: string[];
  invokedMembers: string[];
}

export interface CordisFiberLike {
  dispose(): Promise<void> | void;
  then?: PromiseLike<CordisFiberLike>['then'];
}

export interface CordisContextLike {
  extend(meta?: Record<string, unknown>): CordisContextLike;
  isolate?(name: string, label?: symbol): CordisContextLike;
  plugin(plugin: unknown, config?: unknown): CordisFiberLike;
  inject?(deps: readonly string[], callback: (ctx: CordisContextLike) => unknown): CordisFiberLike;
  provide(name: string, value: unknown): unknown;
  get(name: string): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  effect?(callback: () => (() => void) | void): unknown;
  fiber?: CordisFiberLike;
  scopedTextCounter?: ScopedTextCounterService;
  textNormalizer?: TextNormalizerService;
  textStyler?: TextStylerService;
  [key: string]: unknown;
}

export interface ScopedPluginLifecycleConfig {
  onMount?: (pluginName: string) => void;
  onDispose?: (pluginName: string) => void;
  onInvoke?: (pluginName: string) => void;
}

function recordUnique(list: string[], value: string): void {
  if (!list.includes(value)) {
    list.push(value);
  }
}

function registerDisposeTracker(
  ctx: CordisContextLike,
  pluginName: string,
  onDispose?: (name: string) => void,
): void {
  let disposed = false;
  const markDisposed = () => {
    if (disposed) return;
    disposed = true;
    onDispose?.(pluginName);
  };

  // In vendor/dsh-kernel/0.2.2-rc.4/base.mjs, Fiber._unload() executes
  // disposables registered via `ctx.effect(...)` rather than emitting 'dispose'.
  // Register both `ctx.effect` and `ctx.on('dispose', ...)` (guarded) so
  // disposal is tracked reliably across both DSH Cordis v4 and Cordis v3.
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      markDisposed();
    });
  }
  if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => {
      markDisposed();
    });
  }
}

export const independentCounterPlugin = {
  name: SCOPED_TEXT_COUNTER_PLUGIN_NAME,
  apply(ctx: CordisContextLike, config: ScopedPluginLifecycleConfig = {}): void {
    config.onMount?.(SCOPED_TEXT_COUNTER_PLUGIN_NAME);
    registerDisposeTracker(ctx, SCOPED_TEXT_COUNTER_PLUGIN_NAME, config.onDispose);

    const encoder = new TextEncoder();
    const service: ScopedTextCounterService = {
      count(text: string): TextCounterResult {
        config.onInvoke?.(SCOPED_TEXT_COUNTER_PLUGIN_NAME);
        const chars = text.length;
        const utf8Bytes = encoder.encode(text).byteLength;
        const lines = text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length;
        const cjkCount = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) ?? []).length;
        return { chars, utf8Bytes, lines, cjkCount };
      },
    };

    ctx.provide('scopedTextCounter', service);
  },
};

export const formatNormalizerPlugin = {
  name: FORMAT_NORMALIZER_PLUGIN_NAME,
  apply(ctx: CordisContextLike, config: ScopedPluginLifecycleConfig = {}): void {
    config.onMount?.(FORMAT_NORMALIZER_PLUGIN_NAME);
    registerDisposeTracker(ctx, FORMAT_NORMALIZER_PLUGIN_NAME, config.onDispose);

    const service: TextNormalizerService = {
      normalize(text: string): string {
        config.onInvoke?.(FORMAT_NORMALIZER_PLUGIN_NAME);
        return text.trim().replace(/\s+/g, ' ');
      },
    };

    ctx.provide('textNormalizer', service);
  },
};

export const formatStylerPlugin = {
  name: FORMAT_STYLER_PLUGIN_NAME,
  inject: ['textNormalizer'] as const,
  apply(ctx: CordisContextLike, config: ScopedPluginLifecycleConfig = {}): void {
    config.onMount?.(FORMAT_STYLER_PLUGIN_NAME);
    registerDisposeTracker(ctx, FORMAT_STYLER_PLUGIN_NAME, config.onDispose);

    const service: TextStylerService = {
      style(text: string, mode: TextStyleMode): string {
        const normalizer =
          (ctx.get('textNormalizer') as TextNormalizerService | undefined) ?? ctx.textNormalizer;
        if (!normalizer) {
          throw new Error('textNormalizer service is not available');
        }
        config.onInvoke?.(FORMAT_STYLER_PLUGIN_NAME);
        const normalized = normalizer.normalize(text);
        if (mode === 'upper') {
          return normalized.toUpperCase();
        }
        if (mode === 'title') {
          return normalized
            .split(' ')
            .filter(Boolean)
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
            .join(' ');
        }
        return normalized
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '');
      },
    };

    ctx.provide('textStyler', service);
  },
};

export async function mountScopedContributionGroup<T>(
  parentCtx: CordisContextLike,
  options: { enabled: boolean },
  callback: (groupCtx: CordisContextLike) => Promise<T> | T,
): Promise<{ result: T; lifecycle: ScopedLifecycleEvidence }> {
  // Isolate scoped group services on a child context created from `parentCtx`
  // so concurrent/sequential requests do not collide or leak into `parentCtx`,
  // while `scopedTextCounter` on `parentCtx` remains inherited and unaffected.
  const childCtx =
    typeof parentCtx.isolate === 'function'
      ? (parentCtx.isolate('textNormalizer').isolate?.('textStyler') ?? parentCtx.isolate('textNormalizer'))
      : parentCtx.extend();

  const mountedPlugins: string[] = [];
  const disposedPlugins: string[] = [];
  const invokedMembers: string[] = [];
  const mountedFibers: CordisFiberLike[] = [];

  const lifecycleConfig: ScopedPluginLifecycleConfig = {
    onMount: (name) => recordUnique(mountedPlugins, name),
    onDispose: (name) => recordUnique(disposedPlugins, name),
    onInvoke: (name) => recordUnique(invokedMembers, name),
  };

  let result: T;
  const servicesPresent: string[] = [];
  const missingServices: string[] = [];

  try {
    if (options.enabled) {
      const normalizerFiber = childCtx.plugin(formatNormalizerPlugin, lifecycleConfig);
      mountedFibers.push(normalizerFiber);
      const stylerFiber = childCtx.plugin(formatStylerPlugin, lifecycleConfig);
      mountedFibers.push(stylerFiber);

      await Promise.all(
        mountedFibers.map((fiber) =>
          fiber && typeof fiber.then === 'function' ? Promise.resolve(fiber) : Promise.resolve(fiber),
        ),
      );
    }

    for (const serviceName of SCOPED_GROUP_SERVICES) {
      if (childCtx.get(serviceName)) {
        servicesPresent.push(serviceName);
      } else {
        missingServices.push(serviceName);
      }
    }

    result = await callback(childCtx);
  } finally {
    // Dispose mounted fibers in reverse order (dependents before providers).
    for (const fiber of [...mountedFibers].reverse()) {
      if (fiber && typeof fiber.dispose === 'function') {
        await fiber.dispose();
      }
    }
  }

  return {
    result,
    lifecycle: {
      mountedPlugins,
      disposedPlugins,
      servicesPresent,
      missingServices,
      invokedMembers,
    },
  };
}
