import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: { EVAL_ENABLED: 'true' } },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], testTimeout: 30_000 },
});
