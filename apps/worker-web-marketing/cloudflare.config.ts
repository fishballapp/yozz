import { defineConfig } from 'cf/config';

// Assets-only: no Worker code, so no request is billed as an invocation. The build's _headers
// gives every page its CSP and _redirects sends the app's old paths to mail.yozz.app. An unknown
// path is 404.html under status 404. Build the site first: `pnpm -F @yozz.app/web-marketing build`.
export default defineConfig(({ mode }) => ({
  accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
  worker: {
    name: 'yozz-marketing',
    compatibilityDate: '2026-06-21',
    // The site's only hostname, the apex. Omit during `cf dev` (mode === 'development') so local
    // requests stay on localhost instead of adopting the production hostname.
    ...(mode !== 'development' && { domains: ['yozz.app'] }),
    // Served on its own domain only: not on workers.dev, and with no preview URLs.
    workersDev: false,
    previewUrls: false,
    assets: {
      notFoundHandling: '404-page',
    },
    observability: {
      enabled: true,
    },
  },
}));
