import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

// Pinned to 8177 (not 8787, which is reserved on this machine, and strictPort prevents silently
// walking up into another project's port). Pairs with the SPA's 5177 (docs/infra.md → Local ports).
export default defineConfig({
  server: {
    cors: false,
    port: 8177,
    strictPort: true,
  },
  plugins: [
    cloudflare({
      ...(process.env.YOZZ_PERSIST_TO !== undefined && {
        persistState: { path: process.env.YOZZ_PERSIST_TO },
      }),
    }),
  ],
});
