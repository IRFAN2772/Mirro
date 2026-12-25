import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: {
        EVAL_ENABLED: 'true', GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '', OAUTH_REDIRECT_URI: '',
      } },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000 },
});
