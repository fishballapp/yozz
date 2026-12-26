import { bindings, defineConfig } from 'cf/config';

export default defineConfig(({ mode }) => ({
  accountId: 'ef1db00eff7bafcb12e7acb5754d1377',
  worker: {
    name: 'yozz-api',
    entrypoint: './src/index.ts',
    compatibilityDate: '2026-12-01',
    // Prevent incoming Request.signal aborts from interrupting Effect request fibers (default
    // flipped on 2026-11-17). `nodejs_compat` is on by default from 2026-08-04.
    compatibilityFlags: ['disable_request_signal'],
    // Its domain, api.yozz.app, is attached on production builds only: omitting it during `cf dev`
    // and tests keeps local requests on localhost instead of adopting the production hostname.
    ...(mode !== 'development' && mode !== 'test' && { domains: ['api.yozz.app'] }),
    // Served on its own domain only: not on workers.dev, and with no preview URLs.
    workersDev: false,
    previewUrls: false,
    observability: {
      enabled: true,
      issues: { enabled: true },
    },
    env: {
      DB: bindings.d1({
        name: 'yozz',
        id: 'e613d9ec-35ce-46b9-a578-7566994c9753',
      }),
      // Private: no public domain and no CORS. Every byte goes through `routes/files.ts`.
      FILES: bindings.r2({
        name: 'yozz-files',
      }),
      RELAY_RATE_LIMIT: bindings.rateLimit({
        namespace: '1001',
        simple: { limit: 30, period: 60 },
      }),
      PAIRING_RATE_LIMIT: bindings.rateLimit({
        namespace: '1002',
        simple: { limit: 20, period: 60 },
      }),
      PAIRING_POLL_RATE_LIMIT: bindings.rateLimit({
        namespace: '1003',
        simple: { limit: 120, period: 60 },
      }),
      BETTER_AUTH_SECRET:
        mode === 'development' && process.env.BETTER_AUTH_SECRET !== undefined
          ? bindings.text(process.env.BETTER_AUTH_SECRET)
          : bindings.secret(),
      FORWARD_EMAIL_ALIAS_PASSWORD: bindings.secret(),
      // Optional dev-harness overrides (`apps/web/harness/attachment-drive.ts`).
      ...(mode === 'development' &&
        process.env.WEB_ORIGIN !== undefined && {
          WEB_ORIGIN: bindings.text(process.env.WEB_ORIGIN),
        }),
      ...(mode === 'development' &&
        process.env.BASE_URL !== undefined && { BASE_URL: bindings.text(process.env.BASE_URL) }),
      // Set MODE only for production builds: absent under `cf dev`, `env.ts` falls back to
      // localhost so CORS, Better Auth baseURL, passkey rpID and cookies match http://localhost:5177.
      ...(mode !== 'development' && mode !== 'test' && { MODE: bindings.text('production') }),
    },
  },
}));
