import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.BRIAND_CONF_TEST_PORT || 5199);

export default defineConfig({
  testDir: './tests',
  testMatch: '**/confidential-*.spec.ts',
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'desktop', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `bun run dev -- --port ${port} --strictPort`,
    url: `http://127.0.0.1:${port}`,
    timeout: 120_000,
    reuseExistingServer: false,
    env: {
      ...process.env,
      VITE_CONFIDENTIAL_MODE: '1',
      VITE_API_ORIGIN: 'https://private-api.briand.app',
      VITE_BUILD_FINGERPRINT: 'sha256:playwright-test',
      BRIAND_DISABLE_FORWARD_CONSOLE: '1',
    },
  },
});
