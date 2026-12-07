/**
 * Control-plane admission of a multi-source release manifest (SPEC: 多源
 * release manifest 来源签名/摘要一致性校验与冲突 fail-closed).
 *
 * Pure admission gate over the contracts layer
 * (`src/contracts/release-manifest-sources.ts`): the unknown boundary (raw
 * keystore material and raw source envelopes) is parsed exactly once, and the
 * contracts gate's fail-closed verdict is either admitted as the assembled
 * release or reported as a structured refusal. This module adds no policy of
 * its own, never persists anything, and never merges divergent sources —
 * refusal codes are extracted from the contracts gate's named refusals so
 * control surfaces (CLI/HTTP) can classify outcomes without string-matching
 * at every call site.
 */
import { ContractError } from '../contracts/errors.js';
import {
  assembleMultiSourceReleaseManifest,
  createReleaseManifestKeystore,
} from '../contracts/release-manifest-sources.js';
import type {
  AssembledMultiSourceReleaseManifest,
  ReleaseGateRefusalCode,
  ReleaseManifestKeystore,
} from '../contracts/release-manifest-sources.js';

export type ReleaseSourceRefusalCode = ReleaseGateRefusalCode;

const REFUSAL_CODES: ReadonlySet<string> = new Set<string>([
  'malformed-keystore',
  'malformed-envelope',
  'malformed-manifest',
  'insufficient-sources',
  'duplicate-source',
  'release-id-conflict',
  'source-key-mismatch',
  'source-unknown',
  'signature-mismatch',
  'manifest-conflict',
]);

const ADMISSION_PREFIX = 'multi-source release manifest admission refused';

export interface ReleaseSourceRefusal {
  readonly code: ReleaseSourceRefusalCode;
  readonly message: string;
}

export type TryAdmitResult =
  | { readonly ok: true; readonly release: AssembledMultiSourceReleaseManifest }
  | { readonly ok: false; readonly refusal: ReleaseSourceRefusal };

export interface AdmitMultiSourceReleaseOptions {
  /** Raw source envelopes (unknown JSON shapes), at least two distinct sources. */
  readonly envelopes: readonly unknown[];
  /** Raw keystore material: `{ keys: { [sourceId]: secret } }`. */
  readonly keystore: unknown;
}

function classifyRefusal(error: ContractError): ReleaseSourceRefusalCode {
  const match = /\(([^)]+)\)/.exec(error.message);
  const token = match === null ? undefined : match[1];
  if (token !== undefined && REFUSAL_CODES.has(token)) {
    return token as ReleaseSourceRefusalCode;
  }
  return error.message.includes('keystore') ? 'malformed-keystore' : 'malformed-envelope';
}

function prefixedRefusal(error: ContractError): ContractError {
  const code = classifyRefusal(error);
  return new ContractError(`${ADMISSION_PREFIX} (${code}): ${error.message}`);
}

/**
 * Admit a multi-source release manifest: parse the keystore boundary, run the
 * contracts gate (source-bound signature verification, digest cross-verification,
 * conflict fail-closed), and return the single agreed release. Every refusal
 * throws a ContractError prefixed with
 * `multi-source release manifest admission refused (<code>):`.
 */
export function admitMultiSourceReleaseManifest(args: AdmitMultiSourceReleaseOptions): AssembledMultiSourceReleaseManifest {
  let keystore: ReleaseManifestKeystore;
  try {
    keystore = createReleaseManifestKeystore(args.keystore);
  } catch (err) {
    if (err instanceof ContractError) throw prefixedRefusal(err);
    throw err;
  }
  try {
    return assembleMultiSourceReleaseManifest({ envelopes: args.envelopes, keystore });
  } catch (err) {
    if (err instanceof ContractError) throw prefixedRefusal(err);
    throw err;
  }
}

/**
 * Non-throwing admission variant: either the agreed release, or a structured
 * refusal {code, message} for control surfaces that classify outcomes.
 * The message carries the same prefixed text as `admitMultiSourceReleaseManifest`.
 */
export function tryAdmitMultiSourceReleaseManifest(args: AdmitMultiSourceReleaseOptions): TryAdmitResult {
  try {
    return { ok: true, release: admitMultiSourceReleaseManifest(args) };
  } catch (err) {
    if (err instanceof ContractError) {
      const code = classifyRefusal(err);
      return { ok: false, refusal: { code, message: `${ADMISSION_PREFIX} (${code}): ${err.message}` } };
    }
    throw err;
  }
}
