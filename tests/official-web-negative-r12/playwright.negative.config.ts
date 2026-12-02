import { defineConfig } from '@playwright/test';

// Dedicated Playwright configuration for the R12 Official Web Negative Acceptance Gate (Z504).
// - Excluded from default offline `pnpm test:e2e` discovery by file suffix (`*.negative.ts`).
// - Runs strictly with retries=0.
// - Passes ONLY for the exact known missing-material blocked-offline state; fails non-zero
//   for any unrelated error, corrupted manifest, or digest mismatch.
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.negative\.ts$/,
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: '../../test-results/official-web-negative',
  use: {
    headless: true,
  },
});
