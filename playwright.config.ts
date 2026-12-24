import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  use: { baseURL: 'http://127.0.0.1:8787', channel: 'chrome' },
  webServer: {
    command: 'npm run dev:e2e',
    url: 'http://127.0.0.1:8787',
    timeout: 120_000,
  },
});
