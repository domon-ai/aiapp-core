/**
 * Release provenance: supply-chain SBOM verification and SHA-256 hash-pinning
 * over an admitted multi-source release (SPEC: SBOM 声明严格解析、组件清单 vs
 * 产物清单失配具名拒、每组件可选 digest pin，无 pin 组件语义钉).
 *
 * Pure control-plane contract: the unknown boundaries (SBOM document, pins
 * document) parse exactly once under exact key sets — unknown fields are
 * refused, nothing is repaired, nothing persists. The component inventory must
 * match the shipped artifact inventory of the admitted release exactly
 * (component name = artifact role, digest = digest); extra, missing and
 * drifted components are named refusals. Every component may carry an optional
 * SHA-256 pin; a pin mismatch names the declared pin digest and the actual
 * digest. A component without a pin carries the semantic pin of its SBOM
 * declaration (name + version + digest), recorded as `semantic-pin` in the
 * verdict. All judgments iterate in sorted component order, so the same input
 * always yields the same verdict.
 *
 * Every refusal is a ContractError whose message starts with
 * `release provenance refused (<code>):` so control surfaces (CLI/HTTP) can
 * classify outcomes without string-matching at call sites.
 */
import { ContractError } from '../contracts/errors.js';
import { digestOfJson } from '../contracts/hash.js';
import type { Digest } from '../contracts/types.js';
import { parseExactSemverVersion } from '../contracts/version-range.js';
import {
  evaluatePermissionDeclarationVsAllowlist,
  parseDeclaredReleasePermissions,
  parseReleasePermissionAllowlist,
  type ReleasePermission,
} from './release-sources.js';
import type { AssembledMultiSourceReleaseManifest } from '../contracts/release-manifest-sources.js';
import { expectDigest, expectKnownFields, expectObject, fmt, isRecord } from '../contracts/validate.js';

export type ProvenanceRefusalCode =
  | 'malformed-allowlist'
  | 'malformed-permissions'
  | 'superset-declaration'
  | 'unknown-permission'
  | 'malformed-sbom'
  | 'malformed-pins'
  | 'malformed-manifest'
  | 'release-id-mismatch'
  | 'sbom-component-missing'
  | 'sbom-component-extra'
  | 'sbom-component-drift'
  | 'orphan-pin'
  | 'pin-mismatch';

export const RELEASE_SBOM_KIND = 'aiapp-release-sbom/1';
export const RELEASE_PINS_KIND = 'aiapp-release-pins/1';

export interface SbomComponent {
  readonly name: string;
  readonly version: string;
  readonly digest: Digest;
}

export interface ReleaseSbom {
  readonly releaseId: Digest;
  readonly components: readonly SbomComponent[];
}

export interface ComponentPin {
  readonly name: string;
  readonly digest: Digest;
}

export interface ReleasePins {
  readonly releaseId: Digest;
  readonly pins: readonly ComponentPin[];
}

export type ComponentPinBasis = 'digest-pin' | 'semantic-pin';

export interface ProvenanceComponentVerdict {
  readonly name: string;
  readonly version: string;
  readonly digest: Digest;
  readonly pin: ComponentPinBasis;
}

export interface ProvenanceVerdict {
  readonly releaseId: Digest;
  /** Canonical digest of the verified SBOM (releaseId + sorted components). */
  readonly sbomDigest: Digest;
  readonly permissions: readonly ReleasePermission[];
  readonly components: readonly ProvenanceComponentVerdict[];
}

export interface ProvenanceRefusal {
  readonly code: ProvenanceRefusalCode;
  readonly message: string;
}

export type VerifyReleaseProvenanceResult =
  | { readonly ok: true; readonly verdict: ProvenanceVerdict }
  | { readonly ok: false; readonly refusal: ProvenanceRefusal };

export interface VerifyReleaseProvenanceArgs {
  /** The admitted multi-source release (`tryAdmitMultiSourceReleaseManifest` ok face). */
  readonly release: AssembledMultiSourceReleaseManifest;
  /** Raw permission allowlist document (unknown JSON shape). */
  readonly allowlist: unknown;
  /** Raw declared-permissions document (unknown JSON shape). */
  readonly permissions: unknown;
  /** Raw SBOM document (unknown JSON shape). */
  readonly sbom: unknown;
  /** Raw dependency-pins document (unknown JSON shape). */
  readonly pins: unknown;
}

const REFUSAL_PREFIX = 'release provenance refused';
const MAX_COMPONENTS = 256;
const MAX_NAME_LENGTH = 256;
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f]');

const REFUSAL_CODES: ReadonlySet<string> = new Set<string>([
  'malformed-allowlist',
  'malformed-permissions',
  'superset-declaration',
  'unknown-permission',
  'malformed-sbom',
  'malformed-pins',
  'malformed-manifest',
  'release-id-mismatch',
  'sbom-component-missing',
  'sbom-component-extra',
  'sbom-component-drift',
  'orphan-pin',
  'pin-mismatch',
]);

function refuse(code: ProvenanceRefusalCode, detail: string): never {
  throw new ContractError(`${REFUSAL_PREFIX} (${code}): ${detail}`);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Run a leaf validation helper and tag its failure with a refusal code. */
function coded<T>(code: ProvenanceRefusalCode, run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof ContractError) return refuse(code, messageOf(err));
    throw err;
  }
}

function classifyRefusal(error: ContractError): ProvenanceRefusalCode {
  const match = /\(([^)]+)\)/.exec(error.message);
  const token = match === null ? undefined : match[1];
  if (token !== undefined && REFUSAL_CODES.has(token)) {
    return token as ProvenanceRefusalCode;
  }
  return 'malformed-sbom';
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function expectComponentName(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(value)) {
    throw new ContractError(
      `${where}: expected a non-empty string of at most ${String(MAX_NAME_LENGTH)} characters without control characters, got ${fmt(value)}`,
    );
  }
  return value;
}

/**
 * Parse the SBOM document strictly from unknown: exactly the
 * `kind` + `releaseId` + `components` fields, every component exactly
 * {name, version, digest}, semver versions, sha256 digests, no duplicate
 * component names, at least one and at most 256 components. The result is
 * frozen and sorted by component name.
 */
export function parseReleaseSbom(raw: unknown): ReleaseSbom {
  const record = coded('malformed-sbom', () => expectObject(raw, 'release sbom'));
  coded('malformed-sbom', () => expectKnownFields(record, 'release sbom', ['kind', 'releaseId', 'components']));
  if (record['kind'] !== RELEASE_SBOM_KIND) {
    refuse('malformed-sbom', `release sbom.kind must be ${JSON.stringify(RELEASE_SBOM_KIND)}, got ${fmt(record['kind'])}`);
  }
  const releaseId = coded('malformed-sbom', () => expectDigest(record['releaseId'], 'release sbom.releaseId'));
  const componentsRaw = record['components'];
  if (!Array.isArray(componentsRaw)) {
    refuse('malformed-sbom', `release sbom.components: expected an array of component records, got ${fmt(componentsRaw)}`);
  }
  if (componentsRaw.length === 0) {
    refuse('malformed-sbom', 'release sbom.components: must declare at least one component');
  }
  if (componentsRaw.length > MAX_COMPONENTS) {
    refuse('malformed-sbom', `release sbom.components: more than ${String(MAX_COMPONENTS)} components are outside the contract`);
  }
  const components: SbomComponent[] = [];
  const names = new Set<string>();
  for (const [index, item] of componentsRaw.entries()) {
    const where = `release sbom.components[${String(index)}]`;
    const entry = coded('malformed-sbom', () => expectObject(item, where));
    coded('malformed-sbom', () => expectKnownFields(entry, where, ['name', 'version', 'digest']));
    const name = coded('malformed-sbom', () => expectComponentName(entry['name'], `${where}.name`));
    if (names.has(name)) {
      refuse('malformed-sbom', `${where}: duplicate component name ${JSON.stringify(name)}`);
    }
    names.add(name);
    const version = coded('malformed-sbom', () => parseExactSemverVersion(entry['version'], `${where}.version`));
    const digest = coded('malformed-sbom', () => expectDigest(entry['digest'], `${where}.digest`));
    components.push({ name, version, digest });
  }
  components.sort((a, b) => compareNames(a.name, b.name));
  return { releaseId, components: Object.freeze(components) };
}

/**
 * Parse the dependency-pins document strictly from unknown: exactly the
 * `kind` + `releaseId` + `pins` fields, every pin exactly {name, digest},
 * sha256 digests, no duplicate pin names. An empty pins list is valid (every
 * component falls back to its semantic pin). The result is frozen and sorted
 * by pin name.
 */
export function parseReleasePins(raw: unknown): ReleasePins {
  const record = coded('malformed-pins', () => expectObject(raw, 'release provenance pins'));
  coded('malformed-pins', () => expectKnownFields(record, 'release provenance pins', ['kind', 'releaseId', 'pins']));
  if (record['kind'] !== RELEASE_PINS_KIND) {
    refuse('malformed-pins', `release provenance pins.kind must be ${JSON.stringify(RELEASE_PINS_KIND)}, got ${fmt(record['kind'])}`);
  }
  const releaseId = coded('malformed-pins', () => expectDigest(record['releaseId'], 'release provenance pins.releaseId'));
  const pinsRaw = record['pins'];
  if (!Array.isArray(pinsRaw)) {
    refuse('malformed-pins', `release provenance pins.pins: expected an array of pin records, got ${fmt(pinsRaw)}`);
  }
  if (pinsRaw.length > MAX_COMPONENTS) {
    refuse('malformed-pins', `release provenance pins.pins: more than ${String(MAX_COMPONENTS)} pins are outside the contract`);
  }
  const pins: ComponentPin[] = [];
  const names = new Set<string>();
  for (const [index, item] of pinsRaw.entries()) {
    const where = `release provenance pins.pins[${String(index)}]`;
    const entry = coded('malformed-pins', () => expectObject(item, where));
    coded('malformed-pins', () => expectKnownFields(entry, where, ['name', 'digest']));
    const name = coded('malformed-pins', () => expectComponentName(entry['name'], `${where}.name`));
    if (names.has(name)) {
      refuse('malformed-pins', `${where}: duplicate pin for component ${JSON.stringify(name)}`);
    }
    names.add(name);
    const digest = coded('malformed-pins', () => expectDigest(entry['digest'], `${where}.digest`));
    pins.push({ name, digest });
  }
  pins.sort((a, b) => compareNames(a.name, b.name));
  return { releaseId, pins: Object.freeze(pins) };
}

interface ManifestArtifactFace {
  readonly digests: ReadonlyMap<string, Digest>;
}

/** Typed face of the admitted release manifest: role -> digest. */
function manifestArtifactFace(manifest: unknown): ManifestArtifactFace {
  return coded('malformed-manifest', () => {
    const record = expectObject(manifest, 'admitted release manifest');
    const artifactsRaw = record['artifacts'];
    if (!Array.isArray(artifactsRaw)) {
      throw new ContractError(
        `admitted release manifest.artifacts: expected an array of artifact records, got ${fmt(artifactsRaw)}`,
      );
    }
    const digests = new Map<string, Digest>();
    for (const [index, item] of artifactsRaw.entries()) {
      const where = `admitted release manifest.artifacts[${String(index)}]`;
      const entry = expectObject(item, where);
      const role = expectComponentName(entry['role'], `${where}.role`);
      const digest = expectDigest(entry['digest'], `${where}.digest`);
      if (digests.has(role)) {
        throw new ContractError(`${where}: duplicate artifact role ${JSON.stringify(role)}`);
      }
      digests.set(role, digest);
    }
    return { digests };
  });
}

/**
 * The composite provenance gate: parse the allowlist and declared permissions
 * (face A), judge the declaration against the allowlist, parse the SBOM and
 * pins (faces B/C), require the same release id as the admitted release, and
 * verify the component inventory against the shipped artifact inventory and
 * every pin. The gate order is fixed, every judgment iterates in sorted
 * component order and nothing is merged — the same input always yields the
 * same verdict. Every refusal is reported as a structured
 * {code, message} with the `release provenance refused (<code>):` prefix.
 */
export function verifyReleaseProvenance(args: VerifyReleaseProvenanceArgs): VerifyReleaseProvenanceResult {
  try {
    return { ok: true, verdict: admitReleaseProvenance(args) };
  } catch (err) {
    if (err instanceof ContractError) {
      return { ok: false, refusal: { code: classifyRefusal(err), message: err.message } };
    }
    throw err;
  }
}

/**
 * Throwing variant of `verifyReleaseProvenance`: returns the verdict or throws
 * a ContractError prefixed `release provenance refused (<code>):`.
 */
export function admitReleaseProvenance(args: VerifyReleaseProvenanceArgs): ProvenanceVerdict {
  const allowlist = parseReleasePermissionAllowlist(args.allowlist);
  const declared = parseDeclaredReleasePermissions(args.permissions);
  const permissionVerdict = evaluatePermissionDeclarationVsAllowlist({
    allowlist: allowlist.permissions,
    declared: declared.permissions,
  });
  if (!permissionVerdict.ok) {
    throw new ContractError(permissionVerdict.refusal.message);
  }

  const sbom = parseReleaseSbom(args.sbom);
  const pins = parseReleasePins(args.pins);
  const releaseId = args.release.releaseId;
  if (sbom.releaseId !== releaseId) {
    refuse(
      'release-id-mismatch',
      `SBOM declares release ${sbom.releaseId} but the admitted release is ${releaseId} — ` +
        'provenance must describe the same release',
    );
  }
  if (pins.releaseId !== releaseId) {
    refuse(
      'release-id-mismatch',
      `pins declare release ${pins.releaseId} but the admitted release is ${releaseId} — ` +
        'provenance must describe the same release',
    );
  }

  const artifacts = manifestArtifactFace(args.release.manifest);
  const componentByName = new Map<string, SbomComponent>(sbom.components.map((component) => [component.name, component]));
  const inventory = [...new Set<string>([...componentByName.keys(), ...artifacts.digests.keys()])].sort(compareNames);
  for (const name of inventory) {
    const component = componentByName.get(name);
    const artifactDigest = artifacts.digests.get(name);
    if (component === undefined) {
      refuse(
        'sbom-component-missing',
        `artifact role ${JSON.stringify(name)} ships in the release manifest but the SBOM declares no such ` +
          'component — the component inventory must cover every shipped artifact',
      );
    }
    if (artifactDigest === undefined) {
      refuse(
        'sbom-component-extra',
        `SBOM declares component ${JSON.stringify(name)} but no shipped artifact carries that role — ` +
          'the SBOM must not declare phantom components',
      );
    }
    if (component.digest !== artifactDigest) {
      refuse(
        'sbom-component-drift',
        `component ${JSON.stringify(name)} drifts: SBOM declares ${component.digest}, ` +
          `the shipped artifact carries ${artifactDigest} — the component inventory and the artifact ` +
          'inventory must agree byte-exactly',
      );
    }
  }

  const pinByName = new Map<string, ComponentPin>(pins.pins.map((pin) => [pin.name, pin]));
  for (const pin of pins.pins) {
    if (!componentByName.has(pin.name)) {
      refuse(
        'orphan-pin',
        `pin names component ${JSON.stringify(pin.name)} but the SBOM declares no such component — ` +
          'pins may only pin declared components',
      );
    }
  }

  const components: ProvenanceComponentVerdict[] = [];
  for (const component of sbom.components) {
    const pin = pinByName.get(component.name);
    if (pin !== undefined && pin.digest !== component.digest) {
      refuse(
        'pin-mismatch',
        `component ${JSON.stringify(component.name)} is pinned to ${pin.digest} but its verified digest is ` +
          `${component.digest} — the declared pin and the actual digest must match byte-exactly`,
      );
    }
    components.push({
      name: component.name,
      version: component.version,
      digest: component.digest,
      pin: pin === undefined ? 'semantic-pin' : 'digest-pin',
    });
  }

  return Object.freeze({
    releaseId,
    sbomDigest: digestOfJson({ releaseId, components: sbom.components }),
    permissions: Object.freeze(permissionVerdict.permissions),
    components: Object.freeze(components),
  });
}
