import { ContractError } from './errors.js';
import { fmt } from './validate.js';

/**
 * The pinned manifest compatibility matrix: the ONLY negotiable schema
 * versions for each kernel document kind. Negotiation is explicit — a parser
 * either matches a matrix row exactly or refuses with an error naming the
 * matrix. There are no ranges, no unknown-major tolerance, and no implicit
 * fallbacks; the matrix is the single declaration of the negotiable range.
 */
export const MANIFEST_COMPAT_MATRIX: Readonly<
  Record<
    | 'plugin.json'
    | 'app.json'
    | 'composition-lock'
    | 'build-info'
    | 'plugin-layer-contract'
    | 'package-dependency-lock',
    readonly [1]
  >
> = Object.freeze({
  'plugin.json': Object.freeze([1] as const),
  'app.json': Object.freeze([1] as const),
  'composition-lock': Object.freeze([1] as const),
  'build-info': Object.freeze([1] as const),
  'plugin-layer-contract': Object.freeze([1] as const),
  'package-dependency-lock': Object.freeze([1] as const),
});

export type ManifestCompatDocumentKind = keyof typeof MANIFEST_COMPAT_MATRIX;

function formatMatrixRow(kind: ManifestCompatDocumentKind): string {
  const versions = MANIFEST_COMPAT_MATRIX[kind];
  return versions.length === 1 && versions[0] === 1
    ? 'exactly 1'
    : `one of ${versions.join(' | ')}`;
}

/**
 * Negotiate a document's `schemaVersion` against the pinned compatibility
 * matrix. Returns the negotiated version; throws `ContractError` naming the
 * document kind, the observed value, and the matrix row on unknown major
 * versions, missing fields, or type drift.
 */
export function negotiateManifestSchemaVersion(
  documentKind: ManifestCompatDocumentKind,
  value: unknown,
  where: string = documentKind,
): 1 {
  const supported = MANIFEST_COMPAT_MATRIX[documentKind];
  if (typeof value === 'number' && supported.includes(value as 1)) {
    return value as 1;
  }
  const observed = value === undefined ? 'missing' : fmt(value);
  throw new ContractError(
    `${where}.schemaVersion: expected ${formatMatrixRow(documentKind)} per the ` +
      `${documentKind} compatibility matrix, got ${observed} ` +
      `(unknown major versions and type drift are refused; supported matrix: ` +
      `${(Object.keys(MANIFEST_COMPAT_MATRIX) as ManifestCompatDocumentKind[])
        .map((kind) => `${kind}=${MANIFEST_COMPAT_MATRIX[kind].join('/')}`)
        .join(', ')})`,
  );
}

/**
 * The explicit legacy-lock host-interface tolerance, declared as part of the
 * compatibility surface: any lock whose `hostInterfaceVersion` is absent or
 * not a readable integer >= 1 negotiates as `1` when it carries a host export
 * and `null` when it does not; a readable value >= 1 negotiates as itself.
 * This is the ONLY tolerated shape drift, and it is declared here rather than
 * inferred at call sites.
 */
export function negotiateLockHostInterfaceVersion(
  raw: unknown,
  hasHostExport: boolean,
): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) {
    return raw;
  }
  return hasHostExport ? 1 : null;
}
