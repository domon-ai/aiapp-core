/**
 * P32 Seat 1 — unit matrix for the `verify-release-sources` CLI core
 * (`runVerifyReleaseSources`): rejection class -> stdout JSON + exit code,
 * determinism pins, and the CLI/gate boundary split.
 *
 * Exit code contract (pinned here and by the process-level suite):
 *   0 = all sources admitted; 1 = admission refused with the named P31① code
 *   in the JSON `code` field; 2 = invalid input (usage/paths/JSON/no inputs).
 *
 * Fixtures are generated with the P31① signing contract itself
 * (`signReleaseSourceManifest`), so every scenario is a contract-shaped input;
 * the CLI owns nothing but arg parsing, the fs/JSON boundary, canonical
 * serialization and the exit-code mapping.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from '@playwright/test';

import { EXIT_CODES, runVerifyReleaseSources } from '../../scripts/verify-release-sources.js';
import type { ReleaseSourceRefusalCode } from '../../src/control/release-sources.js';
import {
  argvFor,
  baseManifest,
  expectArray,
  expectRecord,
  makeScenarioDir,
  RELEASE_ID,
  RELEASE_ID_OTHER,
  removeScenarioDir,
  reorderedManifest,
  SECRET_A,
  signFor,
  SECRET_B,
  SOURCE_A,
  SOURCE_B,
  writeDefaultKeystore,
  writeHappyPair,
  writeJsonFile,
  writeSourceEnvelope,
} from './scenario.js';

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function run(argv: readonly string[]): CliResult {
  return runVerifyReleaseSources(argv);
}

function parseStdoutJson(result: CliResult): Record<string, unknown> {
  expect(result.stdout.endsWith('\n'), 'stdout must end with exactly one trailing newline').toBe(true);
  expect(result.stdout.slice(0, -1).includes('\n'), 'stdout must be a single JSON line').toBe(false);
  return expectRecord(JSON.parse(result.stdout));
}

interface RefusalCase {
  readonly name: string;
  readonly expectedCode: ReleaseSourceRefusalCode;
  readonly build: (dir: string) => { readonly keystorePath: string; readonly inputs: readonly string[] };
}

function happyPairWith(dir: string, mutate: (files: { aPath: string; bPath: string }) => void): {
  keystorePath: string;
  inputs: string[];
} {
  const pair = writeHappyPair(dir);
  mutate({ aPath: pair.inputs[0]!, bPath: pair.inputs[1]! });
  return { keystorePath: pair.keystorePath, inputs: [...pair.inputs] };
}

const REFUSAL_CASES: readonly RefusalCase[] = [
  {
    name: 'malformed-keystore: keystore JSON without a keys field',
    expectedCode: 'malformed-keystore',
    build: (dir) => ({
      keystorePath: writeJsonFile(dir, 'keystore.json', {}),
      inputs: [
        writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest()),
        writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, reorderedManifest()),
      ],
    }),
  },
  {
    name: 'malformed-envelope: one input is not an envelope object at all',
    expectedCode: 'malformed-envelope',
    build: (dir) =>
      happyPairWith(dir, ({ aPath }) => {
        writeFileSync(aPath, `${JSON.stringify({ kind: 'something/else' }, null, 2)}\n`, 'utf8');
      }),
  },
  {
    name: 'malformed-manifest: manifests without a releaseId field',
    expectedCode: 'malformed-manifest',
    build: (dir) => {
      const headless = { version: '1.2.3', artifacts: [{ role: 'index-html', digest: `sha256:${'aa'.repeat(32)}` }], capabilities: ['/host/status'] };
      return {
        keystorePath: writeDefaultKeystore(dir),
        inputs: [
          writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, headless),
          writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, headless),
        ],
      };
    },
  },
  {
    name: 'insufficient-sources: a single envelope is not multi-source',
    expectedCode: 'insufficient-sources',
    build: (dir) => ({
      keystorePath: writeDefaultKeystore(dir),
      inputs: [writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest())],
    }),
  },
  {
    name: 'duplicate-source: two distinct files declaring the same sourceId',
    expectedCode: 'duplicate-source',
    build: (dir) => ({
      keystorePath: writeDefaultKeystore(dir),
      inputs: [
        writeSourceEnvelope(dir, 'copy-a.json', SOURCE_A, SECRET_A, baseManifest()),
        writeSourceEnvelope(dir, 'origin-a-again.json', SOURCE_A, SECRET_A, reorderedManifest()),
      ],
    }),
  },
  {
    name: 'release-id-conflict: sources describing different releases',
    expectedCode: 'release-id-conflict',
    build: (dir) => ({
      keystorePath: writeDefaultKeystore(dir),
      inputs: [
        writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest(), RELEASE_ID),
        writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, baseManifest(), RELEASE_ID_OTHER),
      ],
    }),
  },
  {
    name: 'source-key-mismatch: envelope of origin-b carries the origin-a key id',
    expectedCode: 'source-key-mismatch',
    build: (dir) => {
      const a = writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest());
      const b = writeJsonFile(dir, 'origin-b.json', {
        ...signFor(SOURCE_A, SECRET_A, baseManifest()),
        sourceId: SOURCE_B,
      });
      return { keystorePath: writeDefaultKeystore(dir), inputs: [a, b] };
    },
  },
  {
    name: 'source-unknown: envelope declares a source with no keystore key',
    expectedCode: 'source-unknown',
    build: (dir) => ({
      keystorePath: writeDefaultKeystore(dir),
      inputs: [
        writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest()),
        writeJsonFile(dir, 'mirror-c.json', {
          kind: 'aiapp-release-manifest-source/1',
          sourceId: 'mirror-c',
          releaseId: RELEASE_ID,
          manifest: baseManifest(),
          signature: { keyId: 'mirror-c', mac: 'A'.repeat(43) },
        }),
      ],
    }),
  },
  {
    name: 'signature-mismatch: origin-a MAC replaced by garbage',
    expectedCode: 'signature-mismatch',
    build: (dir) => ({
      keystorePath: writeDefaultKeystore(dir),
      inputs: [
        writeJsonFile(dir, 'origin-a.json', {
          ...signFor(SOURCE_A, SECRET_A, baseManifest()),
          signature: { keyId: SOURCE_A, mac: 'B'.repeat(43) },
        }),
        writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, reorderedManifest()),
      ],
    }),
  },
  {
    name: 'manifest-conflict: version drift between sources',
    expectedCode: 'manifest-conflict',
    build: (dir) => ({
      keystorePath: writeDefaultKeystore(dir),
      inputs: [
        writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest()),
        writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, {
          ...reorderedManifest(),
          version: '1.2.4',
        }),
      ],
    }),
  },
  {
    name: 'manifest-conflict: one source carries an extra field (never merged)',
    expectedCode: 'manifest-conflict',
    build: (dir) => ({
      keystorePath: writeDefaultKeystore(dir),
      inputs: [
        writeSourceEnvelope(dir, 'origin-a.json', SOURCE_A, SECRET_A, baseManifest()),
        writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, {
          ...reorderedManifest(),
          note: 'extra field only origin-b declares',
        }),
      ],
    }),
  },
];

interface InvalidInputCase {
  readonly name: string;
  readonly argv: readonly string[];
  readonly messagePart: string;
}

function invalidInputCases(dir: string): readonly InvalidInputCase[] {
  const pair = writeHappyPair(dir);
  const notJsonPath = writeJsonFile(dir, 'not-json.json', {});
  writeFileSync(notJsonPath, 'this is not json {{{', 'utf8');
  const emptyDir = join(dir, 'empty');
  mkdirSync(emptyDir);
  return [
    { name: 'no arguments at all', argv: [], messagePart: 'no input paths' },
    { name: 'missing --keystore', argv: pair.inputs, messagePart: '--keystore is required' },
    { name: '--keystore without a value', argv: ['--keystore'], messagePart: '--keystore requires a path argument' },
    {
      name: 'duplicate --keystore',
      argv: ['--keystore', pair.keystorePath, '--keystore', pair.keystorePath, ...pair.inputs],
      messagePart: '--keystore must be given exactly once',
    },
    {
      name: 'unknown option',
      argv: ['--keystore', pair.keystorePath, '--json', ...pair.inputs],
      messagePart: 'unknown option --json',
    },
    {
      name: 'nonexistent keystore path',
      argv: argvFor(join(dir, 'missing-keystore.json'), pair.inputs),
      messagePart: 'cannot read keystore',
    },
    {
      name: 'nonexistent input path',
      argv: argvFor(pair.keystorePath, [join(dir, 'missing-envelope.json')]),
      messagePart: 'cannot access input path',
    },
    {
      name: 'keystore path is a directory',
      argv: argvFor(dir, pair.inputs),
      messagePart: 'cannot read keystore',
    },
    {
      name: 'input file is not valid JSON',
      argv: argvFor(pair.keystorePath, [notJsonPath]),
      messagePart: 'is not valid JSON',
    },
    {
      name: 'directory without manifest files',
      argv: argvFor(pair.keystorePath, [emptyDir]),
      messagePart: 'no manifest files found',
    },
  ];
}

test.describe('P32 Seat 1: verify-release-sources CLI core', () => {
  let dir: string;

  test.beforeEach(() => {
    dir = makeScenarioDir();
  });

  test.afterEach(() => {
    removeScenarioDir(dir);
  });

  test('happy path: exit 0 with structured ok JSON over two agreeing sources', () => {
    const pair = writeHappyPair(dir);
    const result = run(argvFor(pair.keystorePath, pair.inputs));

    expect(result.exitCode).toBe(EXIT_CODES.ok);
    expect(result.stderr).toBe('');
    const payload = parseStdoutJson(result);
    expect(payload['ok']).toBe(true);
    expect(payload['releaseId']).toBe(RELEASE_ID);
    const digest = payload['manifestDigest'];
    expect(typeof digest).toBe('string');
    expect(String(digest).startsWith('sha256:')).toBe(true);

    const sources = expectArray(payload['sources']);
    expect(sources).toHaveLength(2);
    const first = expectRecord(sources[0]);
    const second = expectRecord(sources[1]);
    expect(first['sourceId']).toBe(SOURCE_A);
    expect(first['keyId']).toBe(SOURCE_A);
    expect(second['sourceId']).toBe(SOURCE_B);
    expect(String(first['mac'])).toHaveLength(43);

    const manifest = expectRecord(payload['manifest']);
    expect(manifest['version']).toBe('1.2.3');
    const artifacts = expectArray(manifest['artifacts']);
    expect(artifacts).toHaveLength(2);
    const capabilities = expectArray(manifest['capabilities']);
    expect(capabilities).toHaveLength(2);
  });

  test('byte determinism: repeated runs and reversed input order are byte-identical', () => {
    const pair = writeHappyPair(dir);
    const argv = argvFor(pair.keystorePath, pair.inputs);
    const first = run(argv);
    const second = run(argv);
    expect(second.stdout).toBe(first.stdout);
    expect(second.exitCode).toBe(first.exitCode);

    const reversed = run(argvFor(pair.keystorePath, [...pair.inputs].reverse()));
    expect(reversed.stdout).toBe(first.stdout);
    expect(reversed.exitCode).toBe(EXIT_CODES.ok);
  });

  test('refusal matrix: every named P31① code maps to exit 1 with its code in the JSON', () => {
    const originalDir = dir;
    for (const refusalCase of REFUSAL_CASES) {
      dir = makeScenarioDir();
      try {
        const built = refusalCase.build(dir);
        const result = run(argvFor(built.keystorePath, built.inputs));

        expect(result.exitCode, refusalCase.name).toBe(EXIT_CODES.refused);
        const payload = parseStdoutJson(result);
        expect(payload['ok'], refusalCase.name).toBe(false);
        expect(payload['code'], refusalCase.name).toBe(refusalCase.expectedCode);
        expect(String(payload['message']), refusalCase.name).toContain(
          'multi-source release manifest admission refused',
        );
        expect(result.stderr.startsWith('verify-release-sources: '), refusalCase.name).toBe(true);
      } finally {
        removeScenarioDir(dir);
        dir = originalDir;
      }
    }
  });

  test('invalid-input matrix: usage and boundary defects map to exit 2', () => {
    for (const invalidCase of invalidInputCases(dir)) {
      const result = run(invalidCase.argv);
      expect(result.exitCode, invalidCase.name).toBe(EXIT_CODES.invalidInput);
      const payload = parseStdoutJson(result);
      expect(payload['ok'], invalidCase.name).toBe(false);
      expect(payload['code'], invalidCase.name).toBe('invalid-input');
      expect(String(payload['message']), invalidCase.name).toContain(invalidCase.messagePart);
    }
  });

  test('a file reachable via both a directory scan and a positional arg counts once', () => {
    const pair = writeHappyPair(dir);
    const result = run(argvFor(pair.keystorePath, [dir, pair.inputs[0]!]));
    expect(result.exitCode).toBe(EXIT_CODES.ok);
    const payload = parseStdoutJson(result);
    expect(expectArray(payload['sources'])).toHaveLength(2);
  });

  test('valid JSON with a wrong envelope shape is a gate refusal, not a CLI input error', () => {
    const pair = writeHappyPair(dir);
    writeJsonFile(dir, 'broken-envelope.json', { nope: true });
    const result = run(argvFor(pair.keystorePath, [...pair.inputs, join(dir, 'broken-envelope.json')]));
    expect(result.exitCode).toBe(EXIT_CODES.refused);
    const payload = parseStdoutJson(result);
    expect(payload['code']).toBe('malformed-envelope');
  });
});
