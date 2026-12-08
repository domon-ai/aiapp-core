// verify-release-sources CLI: deterministic admission verdict for a multi-source
// release manifest. The entire verification (source-bound signature consistency,
// canonical digest cross-verification, conflict fail-closed) is the P31① control
// gate `tryAdmitMultiSourceReleaseManifest` — this CLI adds only argument
// parsing, the fs/JSON boundary, canonical serialization and the exit-code map.
//
// Usage:
//   node --import tsx scripts/verify-release-sources.ts --keystore <path> <input>...
//       [--allowlist <path> --permissions <path> --sbom <path> --pins <path>]
//
// Inputs:
//   --keystore <path>  keystore JSON file: {"keys": {"<sourceId>": "<secret>"}}
//   <input>...         one or more paths; a file is one signed envelope JSON
//                      document, a directory is scanned recursively for *.json
//                      (children in sorted order, regular files only). A path
//                      reachable twice (directly and via a directory) counts once.
//   --allowlist <path>   P39 provenance face: permission allowlist JSON
//                        ({kind: "aiapp-release-permission-allowlist/1", allowlist: [...]})
//   --permissions <path> P39 provenance face: declared permissions JSON
//                        ({kind: "aiapp-release-permissions/1", permissions: [...]})
//   --sbom <path>        P39 provenance face: release SBOM JSON
//                        ({kind: "aiapp-release-sbom/1", releaseId, components: [...]})
//   --pins <path>        P39 provenance face: SHA-256 dependency pins JSON
//                        ({kind: "aiapp-release-pins/1", releaseId, pins: [...]})
//
// The provenance face is atomic: giving any of the four flags requires all
// four. When given, the admitted release additionally passes the P39 composite
// gate `verifyReleaseProvenance` (permission allowlist, SBOM vs artifact
// inventory, hash pins); an admitted release then carries the "provenance"
// face (permissions, components with pin basis, sbomDigest) on stdout.
//
// Exit codes:
//   0 = all sources admitted (and provenance verified, when requested)
//   1 = admission refused — the named refusal code is in the JSON "code"
//       (P31 manifest refusals and P39 provenance refusals alike)
//   2 = invalid input (usage, missing/unreadable paths, non-JSON files, no
//       inputs, partial provenance flag set)
//
// stdout is always exactly one canonical (recursively key-sorted) JSON line —
// byte-for-byte identical for identical inputs. stderr carries a single human
// line on failure. Verification never merges divergent sources: agreement is
// the gate's canonical equality, nothing else.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalJson } from '../src/contracts/hash.js';
import { tryAdmitMultiSourceReleaseManifest } from '../src/control/release-sources.js';
import type { ReleaseSourceRefusalCode } from '../src/control/release-sources.js';
import { verifyReleaseProvenance } from '../src/control/release-provenance.js';
import type { ProvenanceRefusalCode, ProvenanceVerdict } from '../src/control/release-provenance.js';
import { parseSafeJson } from './safe-json.mjs';

export const EXIT_CODES = { ok: 0, refused: 1, invalidInput: 2 } as const;

export interface VerifyReleaseSourcesOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface OkPayload {
  readonly manifest: unknown;
  readonly manifestDigest: string;
  readonly ok: true;
  readonly provenance?: {
    readonly components: ProvenanceVerdict['components'];
    readonly permissions: ProvenanceVerdict['permissions'];
    readonly sbomDigest: string;
  };
  readonly releaseId: string;
  readonly sources: readonly {
    readonly keyId: string;
    readonly mac: string;
    readonly sourceId: string;
  }[];
}

interface FailurePayload {
  readonly code: ReleaseSourceRefusalCode | ProvenanceRefusalCode | 'invalid-input';
  readonly message: string;
  readonly ok: false;
}

type Outcome = { readonly exitCode: 0; readonly payload: OkPayload } | {
  readonly exitCode: 1 | 2;
  readonly payload: FailurePayload;
};

type Step<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly payload: FailurePayload };

const MANIFEST_SUFFIX = '.json';

function invalidInput(message: string): FailurePayload {
  return { code: 'invalid-input', message, ok: false };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface ProvenancePaths {
  readonly allowlist: string;
  readonly permissions: string;
  readonly pins: string;
  readonly sbom: string;
}

interface ParsedInputs {
  readonly keystorePath: string;
  readonly inputPaths: readonly string[];
  readonly provenance: ProvenancePaths | undefined;
}

const PROVENANCE_FLAGS = ['--allowlist', '--permissions', '--sbom', '--pins'] as const;

function parseArgs(argv: readonly string[]): Step<ParsedInputs> {
  let keystorePath: string | undefined;
  const inputPaths: string[] = [];
  const provenanceByFlag = new Map<(typeof PROVENANCE_FLAGS)[number], string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--keystore') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) {
        return { ok: false, payload: invalidInput('--keystore requires a path argument') };
      }
      if (keystorePath !== undefined) {
        return { ok: false, payload: invalidInput('--keystore must be given exactly once') };
      }
      keystorePath = value;
      index += 1;
      continue;
    }
    const flag = PROVENANCE_FLAGS.find((candidate) => candidate === token);
    if (flag !== undefined) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('-')) {
        return { ok: false, payload: invalidInput(`${flag} requires a path argument`) };
      }
      if (provenanceByFlag.has(flag)) {
        return { ok: false, payload: invalidInput(`${flag} must be given exactly once`) };
      }
      provenanceByFlag.set(flag, value);
      index += 1;
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      return { ok: false, payload: invalidInput(`unknown option ${token}`) };
    }
    inputPaths.push(token);
  }
  if (inputPaths.length === 0) {
    return { ok: false, payload: invalidInput('no input paths given (expected manifest files or directories)') };
  }
  if (keystorePath === undefined) {
    return { ok: false, payload: invalidInput('--keystore is required (path to the signing keystore JSON)') };
  }
  let provenance: ProvenancePaths | undefined;
  const given = PROVENANCE_FLAGS.filter((flag) => provenanceByFlag.has(flag));
  if (given.length > 0) {
    const missing = PROVENANCE_FLAGS.filter((flag) => !provenanceByFlag.has(flag));
    if (missing.length > 0) {
      return {
        ok: false,
        payload: invalidInput(
          `the provenance face is atomic: ${PROVENANCE_FLAGS.join(', ')} must all be given — missing ${missing.join(', ')}`,
        ),
      };
    }
    provenance = {
      allowlist: provenanceByFlag.get('--allowlist')!,
      permissions: provenanceByFlag.get('--permissions')!,
      sbom: provenanceByFlag.get('--sbom')!,
      pins: provenanceByFlag.get('--pins')!,
    };
  }
  return { ok: true, value: { keystorePath, inputPaths, provenance } };
}

/**
 * Collect the manifest files behind the input paths: positional files count
 * regardless of extension, directories are scanned recursively for *.json in
 * sorted child order, everything is deduped by resolved absolute path. The
 * keystore file itself is never collected as a manifest, even when it lies
 * inside a scanned directory.
 */
function collectManifestFiles(inputPaths: readonly string[], keystorePath: string): Step<readonly string[]> {
  const collected: string[] = [];
  const seen = new Set<string>();
  const keystoreKey = resolve(keystorePath);
  const addFile = (path: string): void => {
    const key = resolve(path);
    if (key === keystoreKey) return;
    if (!seen.has(key)) {
      seen.add(key);
      collected.push(key);
    }
  };
  const visit = (path: string): FailurePayload | undefined => {
    let stats;
    try {
      stats = lstatSync(path);
    } catch (err) {
      return invalidInput(`cannot access input path ${path}: ${messageOf(err)}`);
    }
    if (stats.isSymbolicLink()) {
      return invalidInput(`refusing symlink input path ${path}`);
    }
    if (stats.isDirectory()) {
      let names: string[];
      try {
        names = readdirSync(path).sort();
      } catch (err) {
        return invalidInput(`cannot read directory ${path}: ${messageOf(err)}`);
      }
      for (const name of names) {
        const failure = visit(join(path, name));
        if (failure !== undefined) return failure;
      }
      return undefined;
    }
    if (stats.isFile() && path.endsWith(MANIFEST_SUFFIX)) addFile(path);
    return undefined;
  };
  for (const path of inputPaths) {
    const failure = visit(path);
    if (failure !== undefined) return { ok: false, payload: failure };
  }
  if (collected.length === 0) {
    return { ok: false, payload: invalidInput('no manifest files found behind the given input paths') };
  }
  return { ok: true, value: collected };
}

function readJsonFile(path: string, what: string): Step<unknown> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    return { ok: false, payload: invalidInput(`cannot read ${what} ${path}: ${messageOf(err)}`) };
  }
  try {
    return { ok: true, value: parseSafeJson(text) };
  } catch (err) {
    return { ok: false, payload: invalidInput(`${what} ${path} is not valid JSON: ${messageOf(err)}`) };
  }
}

function outcomeFor(argv: readonly string[]): Outcome {
  const args = parseArgs(argv);
  if (!args.ok) return { exitCode: EXIT_CODES.invalidInput, payload: args.payload };

  const files = collectManifestFiles(args.value.inputPaths, args.value.keystorePath);
  if (!files.ok) return { exitCode: EXIT_CODES.invalidInput, payload: files.payload };

  const keystore = readJsonFile(args.value.keystorePath, 'keystore');
  if (!keystore.ok) return { exitCode: EXIT_CODES.invalidInput, payload: keystore.payload };

  const envelopes: unknown[] = [];
  for (const file of files.value) {
    const envelope = readJsonFile(file, 'manifest');
    if (!envelope.ok) return { exitCode: EXIT_CODES.invalidInput, payload: envelope.payload };
    envelopes.push(envelope.value);
  }

  const verdict = tryAdmitMultiSourceReleaseManifest({ envelopes, keystore: keystore.value });
  if (!verdict.ok) {
    return {
      exitCode: EXIT_CODES.refused,
      payload: { code: verdict.refusal.code, message: verdict.refusal.message, ok: false },
    };
  }

  const release = verdict.release;
  const provenancePaths = args.value.provenance;
  if (provenancePaths === undefined) {
    return {
      exitCode: EXIT_CODES.ok,
      payload: {
        manifest: release.manifest,
        manifestDigest: release.manifestDigest,
        ok: true,
        releaseId: release.releaseId,
        sources: release.sources,
      },
    };
  }

  const allowlist = readJsonFile(provenancePaths.allowlist, 'permission allowlist');
  if (!allowlist.ok) return { exitCode: EXIT_CODES.invalidInput, payload: allowlist.payload };
  const permissions = readJsonFile(provenancePaths.permissions, 'declared permissions');
  if (!permissions.ok) return { exitCode: EXIT_CODES.invalidInput, payload: permissions.payload };
  const sbom = readJsonFile(provenancePaths.sbom, 'release sbom');
  if (!sbom.ok) return { exitCode: EXIT_CODES.invalidInput, payload: sbom.payload };
  const pins = readJsonFile(provenancePaths.pins, 'release pins');
  if (!pins.ok) return { exitCode: EXIT_CODES.invalidInput, payload: pins.payload };

  const provenance = verifyReleaseProvenance({
    release,
    allowlist: allowlist.value,
    permissions: permissions.value,
    sbom: sbom.value,
    pins: pins.value,
  });
  if (!provenance.ok) {
    return {
      exitCode: EXIT_CODES.refused,
      payload: { code: provenance.refusal.code, message: provenance.refusal.message, ok: false },
    };
  }
  return {
    exitCode: EXIT_CODES.ok,
    payload: {
      manifest: release.manifest,
      manifestDigest: release.manifestDigest,
      ok: true,
      provenance: {
        components: provenance.verdict.components,
        permissions: provenance.verdict.permissions,
        sbomDigest: provenance.verdict.sbomDigest,
      },
      releaseId: release.releaseId,
      sources: release.sources,
    },
  };
}

export function runVerifyReleaseSources(argv: readonly string[]): VerifyReleaseSourcesOutcome {
  const outcome = outcomeFor(argv);
  return {
    exitCode: outcome.exitCode,
    stdout: `${canonicalJson(outcome.payload)}\n`,
    stderr: outcome.exitCode === EXIT_CODES.ok ? '' : `verify-release-sources: ${outcome.payload.message}\n`,
  };
}

function main(): void {
  const outcome = runVerifyReleaseSources(process.argv.slice(2));
  process.stdout.write(outcome.stdout, 'utf8');
  process.stderr.write(outcome.stderr, 'utf8');
  process.exitCode = outcome.exitCode;
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
