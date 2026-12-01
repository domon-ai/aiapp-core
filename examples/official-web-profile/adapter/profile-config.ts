/**
 * Browser-safe static configuration export (`official-web-profile-adapter#profileConfig`).
 *
 * Supplies the pinned 6-layer Web profile denominator summary through normal
 * `aiapp-core` view-manifest loading (`app.views.items` -> `id: "web-profile-config"`),
 * without depending on the standalone demo `/api/inventory` HTTP endpoint.
 *
 * Boundary note:
 * Reference harness adapter metadata only — NOT an official DSH compatibility claim.
 */
import {
  ADAPTER_BOUNDARY,
  ADAPTER_PACKAGE_ID,
  DEFAULT_WEB_PROFILE_HOST_ENDPOINT,
  type WebProfileConfigPayload,
} from './types.js';

export const WEB_PROFILE_CONFIG: Readonly<WebProfileConfigPayload> = Object.freeze({
  schemaVersion: 1,
  adapterId: ADAPTER_PACKAGE_ID,
  adapterBoundary: ADAPTER_BOUNDARY,
  officialCompatibilityClaim: false,
  upstreamTag: 'dsh-v0.2.2-rc.4',
  upstreamCommit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  hostEndpoint: DEFAULT_WEB_PROFILE_HOST_ENDPOINT,
  inventory: {
    layers: [
      {
        id: 'base',
        layerName: 'base',
        upstreamPath: 'packages/bundle/base/cordis.patch.yml',
        ruleCount: 1,
      },
      {
        id: 'web-app',
        layerName: 'web-app',
        upstreamPath: 'packages/bundle/web-app/cordis.patch.yml',
        ruleCount: 26,
      },
      {
        id: 'standard',
        layerName: 'presets/standard',
        upstreamPath: 'packages/bundle/web-app/presets/standard.patch.yml',
        ruleCount: 1,
      },
      {
        id: 'ptc',
        layerName: 'presets/ptc',
        upstreamPath: 'packages/bundle/web-app/presets/ptc.patch.yml',
        ruleCount: 1,
      },
      {
        id: 'minimal',
        layerName: 'presets/minimal',
        upstreamPath: 'packages/bundle/web-app/presets/minimal.patch.yml',
        ruleCount: 1,
      },
      {
        id: 'cordis',
        layerName: 'presets/cordis',
        upstreamPath: 'packages/bundle/web-app/presets/cordis.patch.yml',
        ruleCount: 1,
      },
    ],
    totalEffectiveRows: 202,
    counts: {
      active: 10,
      deferred: 163,
      disabled: 29,
      offlineExcluded: 36,
    },
    sessionQuerySqliteTag: 'mounted-index-never',
  },
});

export function getWebProfileConfig(): WebProfileConfigPayload {
  return {
    ...WEB_PROFILE_CONFIG,
    inventory: {
      ...WEB_PROFILE_CONFIG.inventory,
      layers: WEB_PROFILE_CONFIG.inventory.layers.map((layer) => ({ ...layer })),
      counts: { ...WEB_PROFILE_CONFIG.inventory.counts },
    },
  };
}

export default WEB_PROFILE_CONFIG;
