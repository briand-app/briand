import { defineConfig, devices } from '@playwright/test';

/** Production service-worker lifecycle checks. Build once before running. */
export default defineConfig({
  testDir: './tests',
  testMatch: 'service-worker.spec.ts',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  expect: { timeout: 15000 },
  use: { ...devices['Desktop Chrome'], serviceWorkers: 'allow', trace: 'retain-on-failure' },
});
