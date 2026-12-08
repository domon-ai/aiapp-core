import { expect, test } from '@playwright/test';

import { validateAssemblyDualNamespaces } from '../src/build/dual-namespace-guard.js';
import { ContractError } from '../src/contracts/errors.js';
import {
  DEFAULT_ISOLATE_DISPATCH_TIMEOUT_MS,
  MAX_ISOLATE_DISPATCH_TIMEOUT_MS,
} from '../src/runtime/isolate-dispatcher.js';

test('validateAssemblyDualNamespaces rejects oversized in-memory cordisPatchYaml (> 64 KiB)', () => {
  const oversizedYaml = `- insert:\n    id: big\n    note: "${'a'.repeat(65 * 1024)}"\n`;
  expect(() =>
    validateAssemblyDualNamespaces([
      {
        pluginId: 'oversized-patch',
        packageJson: {
          name: '@domon-ai/dsh-oversized-patch',
          dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
        },
        cordisPatchYaml: oversizedYaml,
      },
    ]),
  ).toThrow(ContractError);
});

test('isolate-dispatcher exports bounded default and max dispatch timeouts', () => {
  expect(DEFAULT_ISOLATE_DISPATCH_TIMEOUT_MS).toBe(30_000);
  expect(MAX_ISOLATE_DISPATCH_TIMEOUT_MS).toBe(120_000);
});
