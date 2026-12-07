/**
 * P32 Seat 1 — process-level acceptance for the `verify-release-sources` CLI.
 *
 * Spawns the real command (`node_modules/.bin/tsx scripts/verify-release-sources.ts`)
 * as a child process, asserts exit codes, parses the stdout JSON, and pins the
 * byte-identical rerun determinism. Complements the unit matrix in
 * `verify-release-sources.unit.test.ts` with process behavior: stream capture,
 * signal-free exit, and the pinned exit codes observed from outside the process.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { expect, test } from '@playwright/test';

import { EXIT_CODES } from '../../scripts/verify-release-sources.js';
import {
  argvFor,
  baseManifest,
  expectArray,
  expectRecord,
  makeScenarioDir,
  RELEASE_ID,
  removeScenarioDir,
  reorderedManifest,
  SECRET_A,
  SECRET_B,
  signFor,
  SOURCE_A,
  SOURCE_B,
  writeDefaultKeystore,
  writeHappyPair,
  writeJsonFile,
  writeSourceEnvelope,
} from './scenario.js';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TSX_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const CLI_SCRIPT = join(REPO_ROOT, 'scripts', 'verify-release-sources.ts');
const CLI_TIMEOUT_MS = 60_000;

interface CliRun {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[]): Promise<CliRun> {
  return new Promise((resolveRun, rejectRun) => {
    const child: ChildProcessByStdio<null, Readable, Readable> = spawn(TSX_BIN, [CLI_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(
        new Error(
          `verify-release-sources CLI did not exit within ${String(CLI_TIMEOUT_MS)}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, CLI_TIMEOUT_MS);
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolveRun({ exitCode: code ?? -1, signal, stdout, stderr });
    });
  });
}

function parseStdoutJson(run: CliRun): Record<string, unknown> {
  expect(run.stdout.endsWith('\n'), 'stdout must end with exactly one trailing newline').toBe(true);
  return expectRecord(JSON.parse(run.stdout));
}

test.describe('P32 Seat 1: verify-release-sources CLI process behavior', () => {
  const dirs: string[] = [];

  function scenario(): string {
    const dir = makeScenarioDir();
    dirs.push(dir);
    return dir;
  }

  test.afterEach(() => {
    for (const dir of dirs.splice(0)) removeScenarioDir(dir);
  });

  test('happy path: spawn exits 0 and stdout parses to the ok verdict JSON', async () => {
    const dir = scenario();
    const pair = writeHappyPair(dir);
    const run = await runCli(argvFor(pair.keystorePath, pair.inputs));

    expect(run.signal).toBeNull();
    expect(run.exitCode).toBe(EXIT_CODES.ok);
    const payload = parseStdoutJson(run);
    expect(payload['ok']).toBe(true);
    expect(payload['releaseId']).toBe(RELEASE_ID);
    const sources = expectArray(payload['sources']);
    expect(sources).toHaveLength(2);
    expect(expectRecord(sources[0])['sourceId']).toBe(SOURCE_A);
    expect(expectRecord(sources[1])['sourceId']).toBe(SOURCE_B);
    const manifest = expectRecord(payload['manifest']);
    expect(manifest['version']).toBe('1.2.3');
    expect(run.stderr).toBe('');
  });

  test('rerunning the same inputs is byte-identical on stdout', async () => {
    const dir = scenario();
    const pair = writeHappyPair(dir);
    const argv = argvFor(pair.keystorePath, pair.inputs);
    const first = await runCli(argv);
    const second = await runCli(argv);

    expect(first.exitCode).toBe(EXIT_CODES.ok);
    expect(second.stdout).toBe(first.stdout);
    expect(second.exitCode).toBe(first.exitCode);
  });

  test('reversed input order yields byte-identical stdout', async () => {
    const dir = scenario();
    const pair = writeHappyPair(dir);
    const forward = await runCli(argvFor(pair.keystorePath, pair.inputs));
    const backward = await runCli(argvFor(pair.keystorePath, [...pair.inputs].reverse()));

    expect(backward.exitCode).toBe(EXIT_CODES.ok);
    expect(backward.stdout).toBe(forward.stdout);
  });

  test('refused admission: exit 1 with the named refusal code in the stdout JSON', async () => {
    const dir = scenario();
    const keystorePath = writeDefaultKeystore(dir);
    const tamperedA = writeJsonFile(dir, 'origin-a.json', {
      ...signFor(SOURCE_A, SECRET_A, baseManifest()),
      signature: { keyId: SOURCE_A, mac: 'B'.repeat(43) },
    });
    const b = writeSourceEnvelope(dir, 'origin-b.json', SOURCE_B, SECRET_B, reorderedManifest());
    const run = await runCli(argvFor(keystorePath, [tamperedA, b]));

    expect(run.signal).toBeNull();
    expect(run.exitCode).toBe(EXIT_CODES.refused);
    const payload = parseStdoutJson(run);
    expect(payload['ok']).toBe(false);
    expect(payload['code']).toBe('signature-mismatch');
    expect(String(payload['message'])).toContain('multi-source release manifest admission refused');
    expect(run.stderr.startsWith('verify-release-sources: ')).toBe(true);
  });

  test('invalid input: exit 2 with the invalid-input code in the stdout JSON', async () => {
    const run = await runCli(['--keystore']);

    expect(run.signal).toBeNull();
    expect(run.exitCode).toBe(EXIT_CODES.invalidInput);
    const payload = parseStdoutJson(run);
    expect(payload['ok']).toBe(false);
    expect(payload['code']).toBe('invalid-input');
  });
});
