import type { Context } from '@deepseek-ai/cordis';
import {
  apply as applyOfficialResources,
  type Resources,
} from '@deepseek-ai/dsh-client-resources';

export interface IdleProbeResourceValue {
  readonly pluginId: 'resources';
  readonly packageName: '@deepseek-ai/dsh-client-resources';
  readonly upstreamTag: 'dsh-v0.2.2-rc.4';
  readonly protocol: 'idle-probe';
  readonly address: string;
  readonly phase: 'auto-backfilled-live';
}

/**
 * Upstream `packages/bundle/base/cordis.patch.yml` marks only host-side
 * `session-query-sqlite` with `openAt: never`; the official browser profile
 * has no on-demand browser contributions, so none are invented here.
 */
export const OFFICIAL_ON_DEMAND_BROWSER_CONTRIBUTIONS = [] as const;

export interface OfficialResourcesContributionHandle {
  readonly pluginId: 'resources';
  readonly packageName: '@deepseek-ai/dsh-client-resources';
  readonly protocol: 'idle-probe';
  readonly address: 'dsh-resource://idle-probe/status';
  readonly onDemandContributions: typeof OFFICIAL_ON_DEMAND_BROWSER_CONTRIBUTIONS;
  readonly dispose: () => Promise<void>;
}

/**
 * Installs the official `@deepseek-ai/dsh-client-resources` plugin onto a live
 * Cordis `Context` and registers the deterministic read-only `'idle-probe'`
 * resource protocol provider.
 */
export async function installOfficialResourcesContribution(
  ctx: Context,
): Promise<OfficialResourcesContributionHandle> {
  const fiber = await ctx.plugin({
    name: '@deepseek-ai/dsh-client-resources',
    inject: ['slots'],
    apply: applyOfficialResources,
  });

  const resources = (ctx as Context & { resources?: Resources }).resources;
  if (!resources) {
    throw new Error('official-idle-resources-contrib: ctx.resources was not provided after applying @deepseek-ai/dsh-client-resources');
  }

  const unregisterProbe = resources.register({
    protocol: 'idle-probe',
    async *open(address) {
      yield {
        ok: true,
        value: {
          pluginId: 'resources',
          packageName: '@deepseek-ai/dsh-client-resources',
          upstreamTag: 'dsh-v0.2.2-rc.4',
          protocol: 'idle-probe',
          address,
          phase: 'auto-backfilled-live',
        },
      };
    },
  });

  const dispose = async (): Promise<void> => {
    unregisterProbe();
    const disposable = fiber as { dispose?: () => Promise<void> | void } | undefined;
    if (disposable && typeof disposable.dispose === 'function') {
      await disposable.dispose();
    }
  };

  return {
    pluginId: 'resources',
    packageName: '@deepseek-ai/dsh-client-resources',
    protocol: 'idle-probe',
    address: 'dsh-resource://idle-probe/status',
    onDemandContributions: OFFICIAL_ON_DEMAND_BROWSER_CONTRIBUTIONS,
    dispose,
  };
}
