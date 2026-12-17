import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Vitest 5 enables `fsModuleCache` by default, and `@cloudflare/vitest-plugin` inlines the entire
  // warm module snapshot into a single WebSocket message that exceeds `workerd`'s 32 MiB limit
  // (`1009 Message is too large`, cloudflare/workers-sdk#16349). Remove once upstream fixes it.
  test: { fsModuleCache: false },
  plugins: [
    cloudflareTest({
      config: true,
      miniflare: {
        d1Databases: {
          DB: 'yozz',
        },
        bindings: {
          MODE: 'production',
          BETTER_AUTH_SECRET: 'test_better_auth_secret_that_is_at_least_32_bytes_long',
          FORWARD_EMAIL_ALIAS_PASSWORD: 'test_forward_email_password',
        },
      },
    }),
  ],
});
