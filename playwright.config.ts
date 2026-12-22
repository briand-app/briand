import { availableParallelism } from 'node:os';
import { defineConfig, devices } from '@playwright/test';
// Another project's dev server on 5173 would be reused and tested by mistake;
// set BRIAND_TEST_PORT to run on a free port instead.
const port = Number(process.env.BRIAND_TEST_PORT || 5173);
export default defineConfig({
  testDir: './tests',
  testIgnore: ['**/service-worker.spec.ts', '**/microapps.spec.ts'],
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  fullyParallel: true,
  // Every page loads the app unbundled from one Vite dev server process. Past
  // ~8 browsers it saturates a core and app startup outlasts the 5 s assertion
  // timeout, so more workers only make the suite slower and flaky.
  workers: Math.min(8, Math.ceil(availableParallelism() / 2)),
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: `bun run --filter @briand/web dev -- --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    timeout: 120_000,
    reuseExistingServer: !process.env.CI,
    env: { ...process.env, BRIAND_DISABLE_FORWARD_CONSOLE: '1' },
  },
});
