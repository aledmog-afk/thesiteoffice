import { defineConfig, devices } from '@playwright/test';

/**
 * Browser end-to-end tests (npm run e2e): the built app, served by `vite preview`,
 * driven in a phone-sized Chromium. Network calls to Open-Meteo and postcodes.io are
 * answered by e2e/mocks.ts, so the tests never depend on live services.
 */
export default defineConfig({
  testDir: 'e2e',
  testMatch: '*.e2e.ts',
  timeout: 60_000,
  retries: 0,
  reporter: [['list']],
  use: {
    ...devices['Pixel 7'],
    baseURL: 'http://localhost:4174',
    acceptDownloads: true,
  },
  projects: [{ name: 'phone', use: { ...devices['Pixel 7'] } }],
  webServer: {
    command: 'npm run build && npx vite preview --port 4174 --strictPort',
    url: 'http://localhost:4174',
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
