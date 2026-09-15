/**
 * Playwright config for the AZIZ dashboard's end-to-end suite.
 *
 * Two specs, two targets:
 *  - `e2e/live-smoke.spec.ts` drives the user's own LIVE dashboard instance
 *    (read-only, no mutation).
 *  - `e2e/admin-flows.spec.ts` drives a disposable dashboard the spec itself
 *    spawns against a temporary `AZIZ_HOME`.
 *
 * Neither spec shares a base URL, so `use.baseURL` is deliberately left
 * unset -- each spec navigates with its own full URL (including `?token=`).
 */
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  globalSetup: './e2e/global-setup.ts',
  use: {
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
