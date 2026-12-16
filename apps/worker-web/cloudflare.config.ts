import { defineConfig } from 'cf/config';

// Assets-only: no Worker code, so no request is billed as an invocation. Every path that is not a
// file is the app's index.html, for its client-side routes. The deploy builds the app with
// VITE_API_URL=https://api.yozz.app: apps/web/src/vault/api-base-url.ts reads it, and the vault
// screens refuse to work without it (isApiConfigured).
export default defineConfig(({ mode }) => ({
  accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
  worker: {
    name: 'yozz-web',
    compatibilityDate: '2026-06-21',
    // The app's only hostname. Omit during `cf dev` (mode === 'development') so local requests
    // stay on localhost instead of adopting the production hostname.
    ...(mode !== 'development' && { domains: ['mail.yozz.app'] }),
    // Served on its own domain only: not on workers.dev, and with no preview URLs.
    workersDev: false,
    previewUrls: false,
    assets: {
      notFoundHandling: 'single-page-application',
    },
    observability: {
      enabled: true,
    },
  },
}));
