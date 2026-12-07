// P38 — Secrets host-adapter conformance suite. No in-repo control adapter
// exists for the Secrets capability, so the suite is proven against the small
// in-memory test adapter in tests/helpers/p38-in-memory-secrets-adapter.ts,
// plus negative controls for the two violations the capability exists to
// prevent: fingerprint drift and plaintext echo.
import { expect, test } from '@playwright/test';

import { ContractError } from '../src/contracts/errors.js';
import { sha256Hex } from '../src/contracts/hash.js';
import {
  runSecretsConformance,
  toAdapterSource,
  type ConformanceSecretsAdapter,
  type ConformanceSuiteReport,
} from '../src/control/host-conformance.js';
import { createInMemorySecretsAdapter } from './helpers/p38-in-memory-secrets-adapter.js';

function idsOf(report: ConformanceSuiteReport): string[] {
  return report.checks.map((check) => check.id);
}

test('P38 Secrets suite passes against the in-memory test adapter', async () => {
  const report = await runSecretsConformance(toAdapterSource(createInMemorySecretsAdapter()));
  expect(report.capability).toBe('secrets');
  expect(report.passed).toBe(true);
  expect(report.failures).toEqual([]);
  expect(report.checks.length).toBeGreaterThanOrEqual(10);
  const ids = idsOf(report);
  expect(new Set(ids).size).toBe(ids.length);
  for (const pinned of [
    'secrets/write/metadata-shape-no-echo',
    'secrets/fingerprint/deterministic-and-discriminating',
    'secrets/validation/refusal-order',
    'secrets/validation/plaintext-never-echoed',
    'secrets/namespace/isolation',
    'secrets/delete/lifecycle',
  ]) {
    expect(ids).toContain(pinned);
  }
});

test('P38 Secrets suite is deterministic across runs', async () => {
  const run = (): Promise<ConformanceSuiteReport> => runSecretsConformance(toAdapterSource(createInMemorySecretsAdapter()));
  expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
});

test('P38 negative control: an adapter with drifted fingerprint derivation fails the identity checks', async () => {
  const drifted: ConformanceSecretsAdapter = {
    ...createInMemorySecretsAdapter(),
    put(input) {
      const meta = createInMemorySecretsAdapter().put(input);
      return {
        ...meta,
        fingerprint: `sha256:${sha256Hex(typeof input.plaintext === 'string' ? input.plaintext : '')}`,
      };
    },
  };
  const report = await runSecretsConformance(toAdapterSource(drifted));
  expect(report.passed).toBe(false);
  const failedIds = report.failures.map((failure) => failure.id);
  expect(failedIds).toContain('secrets/write/metadata-shape-no-echo');
  expect(failedIds).toContain('secrets/fingerprint/deterministic-and-discriminating');
  const shape = report.failures.find((failure) => failure.id === 'secrets/write/metadata-shape-no-echo');
  expect(shape?.expected).toContain('"fingerprint":"sha256:');
  expect(shape?.observed).toContain('"fingerprint":"sha256:');
  expect(shape?.expected).not.toEqual(shape?.observed);
});

test('P38 negative control: an adapter that echoes plaintext into errors fails the never-echo checks', async () => {
  const echoing: ConformanceSecretsAdapter = {
    ...createInMemorySecretsAdapter(),
    put(input) {
      try {
        return createInMemorySecretsAdapter().put(input);
      } catch (err) {
        if (err instanceof ContractError && input.plaintext !== undefined) {
          throw new ContractError(`${err.message} (offending material: ${JSON.stringify(input.plaintext)}`);
        }
        throw err;
      }
    },
  };
  const report = await runSecretsConformance(toAdapterSource(echoing));
  expect(report.passed).toBe(false);
  const neverEcho = report.failures.find((failure) => failure.id === 'secrets/validation/plaintext-never-echoed');
  expect(neverEcho).toBeDefined();
  expect(neverEcho?.observed).toContain('TOPSECRET-MARKER');
  const refusalOrder = report.failures.find((failure) => failure.id === 'secrets/validation/refusal-order');
  expect(refusalOrder).toBeDefined();
});
