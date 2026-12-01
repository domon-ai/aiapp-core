export const PUBLIC_INVENTORY_SUMMARY = Object.freeze({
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

export function getPublicInventorySummary() {
  return PUBLIC_INVENTORY_SUMMARY;
}

export default PUBLIC_INVENTORY_SUMMARY;
