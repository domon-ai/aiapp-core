/**
 * Public, non-sensitive, locked static inventory summary module for the
 * standard Web Profile consumer App.
 *
 * Security / visibility boundary:
 * - Browser-delivered assets (`/assets/<hex>.js`) are publicly inspectable
 *   client code (never described as closed-source).
 * - Accordingly, this export carries ONLY the public aggregate 6-layer
 *   denominator summary matching `public-inventory-summary.json`: zero raw
 *   inventory rows, zero Host configuration, zero private manifests, zero
 *   credentials, and zero machine-local paths.
 */

export interface PublicInventoryLayerSummary {
  readonly id: string;
  readonly layerName: string;
  readonly ruleCount: number;
}

export interface OfficialWebPublicInventorySummary {
  readonly schemaVersion: 1;
  readonly kind: 'official-web-profile-public-inventory-summary';
  readonly upstreamTag: 'dsh-v0.2.2-rc.4';
  readonly upstreamCommit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23';
  readonly profile: 'web';
  readonly offline: true;
  readonly layers: readonly PublicInventoryLayerSummary[];
  readonly totalEffectiveRows: number;
  readonly counts: {
    readonly active: number;
    readonly deferred: number;
    readonly disabled: number;
    readonly offlineExcluded: number;
  };
  readonly sessionQuerySqliteTag: 'mounted-index-never';
}

export const PUBLIC_INVENTORY_SUMMARY: OfficialWebPublicInventorySummary = Object.freeze({
  schemaVersion: 1,
  kind: 'official-web-profile-public-inventory-summary',
  upstreamTag: 'dsh-v0.2.2-rc.4',
  upstreamCommit: '3f321d32bfe382212a8ed8785c1d47a5a300aa23',
  profile: 'web',
  offline: true,
  layers: Object.freeze([
    Object.freeze({ id: 'base', layerName: 'base', ruleCount: 1 }),
    Object.freeze({ id: 'web-app', layerName: 'web-app', ruleCount: 26 }),
    Object.freeze({ id: 'standard', layerName: 'presets/standard', ruleCount: 1 }),
    Object.freeze({ id: 'ptc', layerName: 'presets/ptc', ruleCount: 1 }),
    Object.freeze({ id: 'minimal', layerName: 'presets/minimal', ruleCount: 1 }),
    Object.freeze({ id: 'cordis', layerName: 'presets/cordis', ruleCount: 1 }),
  ]),
  totalEffectiveRows: 202,
  counts: Object.freeze({
    active: 10,
    deferred: 163,
    disabled: 29,
    offlineExcluded: 36,
  }),
  sessionQuerySqliteTag: 'mounted-index-never',
});

export function getPublicInventorySummary(): OfficialWebPublicInventorySummary {
  return PUBLIC_INVENTORY_SUMMARY;
}

export default PUBLIC_INVENTORY_SUMMARY;
