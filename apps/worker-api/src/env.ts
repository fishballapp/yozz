import { passkeyRpIdOf } from '@yozz.app/vault-contract/constants';

export type RuntimeEnv = Env & {
  BETTER_AUTH_SECRET: string;
  FORWARD_EMAIL_ALIAS_PASSWORD: string;
  /** Absent under `cf dev`; `cloudflare.config.ts` sets `'production'` on deploy. */
  MODE?: string;
  BASE_URL?: string;
  WEB_ORIGIN?: string;
};

/** The web app's origin: the one CORS, the relay and Better Auth trust. */
export const getWebOrigin = (env: RuntimeEnv): string =>
  env.WEB_ORIGIN ?? (env.MODE === 'production' ? 'https://mail.yozz.app' : 'http://localhost:5177');

/**
 * The WebAuthn relying party: the registrable domain `yozz.app` for the app on any of its
 * subdomains, since every passkey was enrolled under it and its PRF output, the vault's key, is
 * bound to the rpID (DECISIONS.md, "Two origins: yozz.app and mail.yozz.app").
 */
export const getPasskeyRpId = (env: RuntimeEnv): string =>
  passkeyRpIdOf(new URL(getWebOrigin(env)).hostname);

export const getBaseUrl = (env: RuntimeEnv): string =>
  env.BASE_URL ?? (env.MODE === 'production' ? 'https://api.yozz.app' : 'http://localhost:8177');
