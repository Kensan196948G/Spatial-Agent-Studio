import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

/** Firefox / WebKit の任意スモーク。必須の test:e2e と ci:local には含めない。 */
export default defineConfig({
  ...base,
  testMatch: '**/*.smoke.ts',
  reporter: [['list']],
  projects: [
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
