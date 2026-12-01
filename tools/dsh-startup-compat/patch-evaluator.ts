/**
 * Official DSH patch composition and bounded `disabled` expression evaluator.
 *
 * Implements the exact semantics from upstream `vendor/include/src/patch.ts`
 * and `packages/bundle/{base,web-app}/cordis.patch.yml`:
 * 1. Patches apply over an empty root `[]` in layer order (base -> web-app -> optional overlays).
 * 2. `insert` appends entries; non-insert patches target an entry by `id` and
 *    replace specified top-level keys (`config`, `disabled`, `inject`, `group`)
 *    whole-value (last write wins; `config` is replaced, never deep-merged).
 * 3. Row order carries NO load semantics: activation is service-availability
 *    driven (Cordis fiber injection), never determined by package name or line order.
 * 4. `disabled` expressions (`!!js`) are NEVER executed via `eval` or `new Function`.
 *    Instead, only the exact allowlisted condition forms present in upstream
 *    bundle patches are evaluated against the explicitly bounded `WebProfileEvalContext`;
 *    any unknown expression is rejected/flagged as `unsupported-expression`.
 */

import { createHash } from 'node:crypto';

import {
  DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE,
  isJsExprNode,
  type ComposedProfileExpectation,
  type CordisEntryRow,
  type CordisPatchOp,
  type Digest,
  type DisabledEvalReason,
  type EvaluatedRowDecision,
  type JsExprNode,
  type SupportedDshVersion,
  type WebProfileEvalContext,
} from './types.js';
import { parseCordisPatchYaml } from './yaml-patch-parser.js';

export interface PatchLayerInput {
  readonly layerName: string;
  readonly yamlText: string;
}

export interface ComposePatchResult {
  readonly rows: CordisEntryRow[];
  readonly warnings: string[];
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'number' || t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

export function sha256Digest(bytes: Buffer | string): Digest {
  const hex = createHash('sha256').update(bytes).digest('hex');
  return `sha256:${hex}`;
}

export function sha256JsonDigest(value: unknown): Digest {
  return sha256Digest(Buffer.from(canonicalJson(value), 'utf8'));
}

/**
 * Apply ordered `cordis.patch.yml` layers onto an empty root `[]`, matching
 * upstream `applyPatches` semantics (last write wins per row/key; whole `config`
 * replacement).
 */
export function composePatchLayers(layers: readonly PatchLayerInput[]): ComposePatchResult {
  const rows: CordisEntryRow[] = [];
  const byId = new Map<string, CordisEntryRow>();
  const warnings: string[] = [];

  const registerRows = (list: CordisEntryRow[], layerName: string): void => {
    for (const entry of list) {
      entry.insertedBy = layerName;
      entry.patchedBy = [];
      byId.set(entry.id, entry);
      if (entry.group && Array.isArray(entry.config)) {
        registerRows(entry.config as CordisEntryRow[], layerName);
      }
    }
  };

  for (const layer of layers) {
    const ops: CordisPatchOp[] = parseCordisPatchYaml(layer.yamlText);
    for (const op of ops) {
      if (op.insert) {
        const cloned = structuredClone(op.insert);
        if (op.id) {
          const target = byId.get(op.id);
          if (!target) {
            warnings.push(`${layer.layerName}: patch insert target "${op.id}" not found`);
            continue;
          }
          if (!target.group) {
            warnings.push(`${layer.layerName}: patch insert target "${op.id}" is not a group`);
            continue;
          }
          if (!Array.isArray(target.config)) {
            target.config = [];
          }
          (target.config as CordisEntryRow[]).push(...cloned);
        } else {
          rows.push(...cloned);
        }
        registerRows(cloned, layer.layerName);
        continue;
      }

      if (!op.id) {
        warnings.push(`${layer.layerName}: non-insert patch missing id`);
        continue;
      }
      const target = byId.get(op.id);
      if (!target) {
        warnings.push(`${layer.layerName}: patch target "${op.id}" not found`);
        continue;
      }
      if (op.name !== undefined && op.name !== target.name) {
        warnings.push(
          `${layer.layerName}: patch name mismatch for "${op.id}" (expected "${target.name}", got "${op.name}")`,
        );
        continue;
      }

      if (Object.hasOwn(op, 'disabled')) {
        target.disabled = structuredClone(op.disabled);
      }
      if (Object.hasOwn(op, 'inject')) {
        target.inject = structuredClone(op.inject);
      }
      if (Object.hasOwn(op, 'group')) {
        target.group = structuredClone(op.group);
      }
      if (Object.hasOwn(op, 'config')) {
        // Whole-value replacement, matching upstream `applyPatches`.
        target.config = structuredClone(op.config);
      }
      target.patchedBy ??= [];
      if (!target.patchedBy.includes(layer.layerName)) {
        target.patchedBy.push(layer.layerName);
      }
    }
  }

  for (let i = 0; i < rows.length; i += 1) {
    rows[i]!.sourceRowIndex = i;
  }

  return { rows, warnings };
}

function normalizeExpr(expr: string): string {
  return expr.trim().replace(/\s+/g, ' ');
}

/**
 * Evaluate a `disabled` field strictly via an explicit allowlist of upstream
 * condition shapes. Never calls `eval` or `new Function`.
 */
export function evaluateDisabledField(
  rawDisabled: boolean | JsExprNode | null | undefined,
  evalCtx: WebProfileEvalContext,
): { disabled: boolean; reason: DisabledEvalReason; unsupported: boolean } {
  if (rawDisabled === undefined || rawDisabled === null || rawDisabled === false) {
    return { disabled: false, reason: 'explicit-false-or-omitted', unsupported: false };
  }
  if (rawDisabled === true) {
    return { disabled: true, reason: 'explicit-true', unsupported: false };
  }
  if (!isJsExprNode(rawDisabled)) {
    return { disabled: true, reason: 'unsupported-expression', unsupported: true };
  }

  const expr = normalizeExpr(rawDisabled.__jsExpr);

  if (expr === "!ctx.get('profileContext')") {
    return evalCtx.hasProfileContext
      ? { disabled: false, reason: 'expr-profile-context-present', unsupported: false }
      : { disabled: true, reason: 'expr-profile-context-absent', unsupported: false };
  }

  if (expr === "ctx.get('profileContext')?.name !== 'desktop'") {
    const isDesktop = evalCtx.hasProfileContext && evalCtx.profileName === 'desktop';
    return isDesktop
      ? { disabled: false, reason: 'expr-is-desktop', unsupported: false }
      : { disabled: true, reason: 'expr-not-desktop', unsupported: false };
  }

  if (
    expr ===
    "ctx.get('profileContext')?.name !== 'desktop' || !process.env.DSH_PRIMARY_RUNTIME"
  ) {
    const isDesktop = evalCtx.hasProfileContext && evalCtx.profileName === 'desktop';
    const hasPrimary = typeof evalCtx.dshPrimaryRuntime === 'string' && evalCtx.dshPrimaryRuntime.length > 0;
    return isDesktop && hasPrimary
      ? { disabled: false, reason: 'expr-is-desktop', unsupported: false }
      : { disabled: true, reason: 'expr-not-desktop-or-no-primary-runtime', unsupported: false };
  }

  if (expr === "process.platform === 'win32'") {
    return evalCtx.platform === 'win32'
      ? { disabled: true, reason: 'expr-platform-win32', unsupported: false }
      : { disabled: false, reason: 'expr-platform-non-win32', unsupported: false };
  }

  if (expr === "process.platform !== 'win32'") {
    return evalCtx.platform !== 'win32'
      ? { disabled: true, reason: 'expr-platform-non-win32', unsupported: false }
      : { disabled: false, reason: 'expr-platform-win32', unsupported: false };
  }

  // Fail closed on any arbitrary/unrecognized JS expression (never eval).
  return { disabled: true, reason: 'unsupported-expression', unsupported: true };
}

function normalizeInjectList(inject: CordisEntryRow['inject']): string[] {
  if (Array.isArray(inject)) {
    return inject.filter((item): item is string => typeof item === 'string');
  }
  if (inject && typeof inject === 'object') {
    return Object.keys(inject).sort();
  }
  return [];
}

function summarizeConfig(config: unknown): Record<string, unknown> | null {
  if (config === undefined || config === null || typeof config !== 'object' || Array.isArray(config)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(config as Record<string, unknown>).sort()) {
    const val = (config as Record<string, unknown>)[key];
    if (isJsExprNode(val)) {
      out[key] = { __jsExpr: val.__jsExpr };
    } else if (typeof val === 'string') {
      out[key] = val.length > 160 ? `${val.slice(0, 120)}...<len:${val.length}>` : val;
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val.map((item) => (isJsExprNode(item) ? { __jsExpr: item.__jsExpr } : item));
    } else if (typeof val === 'object') {
      out[key] = summarizeConfig(val);
    }
  }
  return out;
}

/**
 * Evaluate the composed `base + web-app` patch stack for a locked upstream tag
 * under an explicitly bounded Web profile configuration.
 */
export function evaluateWebProfileExpectation(params: {
  version: SupportedDshVersion;
  upstreamTag: string;
  commit: string;
  baseYamlText: string;
  webAppYamlText: string;
  extraLayers?: readonly PatchLayerInput[];
  evalContext?: WebProfileEvalContext;
}): ComposedProfileExpectation {
  const evalContext = params.evalContext ?? DEFAULT_NO_ACCOUNT_NO_MODEL_WEB_PROFILE;
  const layers: PatchLayerInput[] = [
    { layerName: 'bundle:base', yamlText: params.baseYamlText },
    { layerName: 'bundle:web-app', yamlText: params.webAppYamlText },
    ...(params.extraLayers ?? []),
  ];
  const { rows } = composePatchLayers(layers);

  const evaluated: EvaluatedRowDecision[] = [];
  const unsupportedExpressionIds: string[] = [];
  const webOverridesBaseIds: string[] = [];

  for (const row of rows) {
    const res = evaluateDisabledField(row.disabled, evalContext);
    if (res.unsupported) {
      unsupportedExpressionIds.push(row.id);
    }
    const insertedBy = row.insertedBy ?? 'unknown';
    const patchedBy = row.patchedBy ?? [];
    const webLayerOverrodeBase = insertedBy === 'bundle:base' && patchedBy.includes('bundle:web-app');
    if (webLayerOverrodeBase) {
      webOverridesBaseIds.push(row.id);
    }
    const effectiveLayer = patchedBy.length > 0 ? patchedBy[patchedBy.length - 1]! : insertedBy;

    evaluated.push({
      id: row.id,
      name: row.name,
      insertedBy,
      patchedBy: [...patchedBy],
      sourceRowIndex: row.sourceRowIndex ?? -1,
      rawDisabled: row.disabled,
      disabled: res.disabled,
      disabledReason: res.reason,
      unsupportedExpression: res.unsupported,
      inject: normalizeInjectList(row.inject),
      configSummary: summarizeConfig(row.config),
      webLayerOverrodeBase,
      effectiveLayer,
    });
  }

  // Canonical digest is order-independent with respect to row order (sorted by id),
  // reinforcing that row order carries no load semantics.
  const canonicalForDigest = [...evaluated]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => ({
      id: r.id,
      name: r.name,
      disabled: r.disabled,
      disabledReason: r.disabledReason,
      inject: r.inject,
      configSummary: r.configSummary,
      effectiveLayer: r.effectiveLayer,
    }));

  const enabledCount = evaluated.filter((r) => !r.disabled).length;
  const disabledCount = evaluated.length - enabledCount;

  return {
    version: params.version,
    upstreamTag: params.upstreamTag,
    commit: params.commit,
    evalContext,
    rowOrderHasNoLoadSemantics: true,
    totalRows: evaluated.length,
    enabledCount,
    disabledCount,
    unsupportedExpressionIds: [...unsupportedExpressionIds].sort(),
    webOverridesBaseIds: [...webOverridesBaseIds].sort(),
    rows: evaluated,
    canonicalRowsSha256: sha256JsonDigest(canonicalForDigest),
  };
}
