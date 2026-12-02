import { defineConfig } from '@playwright/test';

// Dedicated Playwright configuration for the A09 Official Web Live Acceptance Gate.
// - Excluded from default offline `pnpm test:e2e` discovery by file suffix (`*.live.ts`),
//   without using `testIgnore` so explicit runs always discover the gate.
// - Runs strictly with retries=0 and fails non-zero when no reachable official Web page
//   can be started from supplied offline/prebuilt inputs.
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.live\.ts$/,
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  outputDir: '../../test-results/official-web-live',
  use: {
    headless: true,
    trace: 'retain-on-failure',
  },
});
