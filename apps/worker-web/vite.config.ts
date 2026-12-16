import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: '../web/dist',
  preview: {
    port: 8182,
    strictPort: true,
  },
  plugins: [
    cloudflare({
      inspectorPort: 9242,
      types: { generate: false },
    }),
  ],
});
