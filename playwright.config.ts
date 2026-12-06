import { defineConfig } from '@playwright/test';

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  'postgresql:///spatial_agent_studio_test?host=/var/run/postgresql';

export default defineConfig({
  testDir: './e2e',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: 'http://127.0.0.1:7440',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  webServer: {
    command: 'pnpm run start:e2e',
    url: 'http://127.0.0.1:7440/api/health',
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      // API は本番と同じ最小権限ロール sas_app の権限で動かす（migration 004）。
      DATABASE_URL: `${TEST_DB}${TEST_DB.includes('?') ? '&' : '?'}options=${encodeURIComponent('-c role=sas_app')}`,
      PORT: '7440',
      APP_ORIGIN: 'http://127.0.0.1:7440',
      COOKIE_SECURE: 'false',
      NODE_ENV: 'test',
      SESSION_TTL_HOURS: '8',
    },
  },
});
