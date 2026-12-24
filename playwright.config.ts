import { defineConfig, devices } from '@playwright/test'

const PHONE = /phone\.spec\.ts/

// Every worker serves a site of its own (see tests/browser/fixtures.ts).
export default defineConfig({
  testDir: 'tests/browser',
  outputDir: 'test-results',
  globalSetup: './tests/browser/prepare.ts',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { ignoreHTTPSErrors: true, trace: 'retain-on-failure', locale: 'en-US' },
  projects: [
    { name: 'chromium', use: devices['Desktop Chrome'], testIgnore: PHONE },
    { name: 'safari', use: devices['Desktop Safari'], testIgnore: PHONE },
    { name: 'phone', use: devices['iPhone 15'], testMatch: PHONE },
  ],
})
