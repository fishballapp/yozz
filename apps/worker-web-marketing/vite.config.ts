import { cloudflare } from '@cloudflare/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  publicDir: '../web-marketing/dist',
  preview: {
    port: 8183,
    strictPort: true,
  },
  plugins: [
    cloudflare({
      inspectorPort: 9244,
      types: { generate: false },
    }),
  ],
});
