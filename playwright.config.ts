import { defineConfig } from '@playwright/test';

// Black-box acceptance configuration for the aiapp-core hello E2E suite.
// - tests live in tests/, one worker, serial order inside each scenario
// - all browser contexts are headless
// - failure artifacts (traces/screenshots) are written outside the repo
export default defineConfig({
  testDir: 'tests',
  testIgnore: ['**/*.test.mjs', '**/*.node.test.ts'],
  workers: 1,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: {
    headless: true,
    trace: 'retain-on-failure',
  },
});
