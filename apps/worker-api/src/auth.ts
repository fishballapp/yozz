import { passkey } from '@better-auth/passkey';
import { WEBAUTHN_TIMEOUT_MS } from '@yozz.app/vault-contract';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { magicLink } from 'better-auth/plugins';
import { withCloudflare } from 'better-auth-cloudflare';
import { ENDPOINT_POLICIES } from './auth-policy.ts';
import { devicePairingPlugin } from './device-pairing-plugin.ts';
import { consoleEmailSender, createProductionEmailSender, type EmailSender } from './email.ts';

import { getBaseUrl, getPasskeyRpId, getWebOrigin, type RuntimeEnv } from './env.ts';

/**
 * Changing how a vault opens needs a session this young: Better Auth's passkey registration, our
 * `PUT /unlock`, vault reset and account deletion (`requireFreshSession`). A stolen older cookie can
 * read ciphertext but cannot plant a credential that outlives it, or delete the account.
 */
export const SESSION_FRESH_AGE_SECONDS = 60 * 60 * 24;

/** The plugin hard-codes SimpleWebAuthn's 60 s and exposes no option for it. */
const PASSKEY_OPTIONS_PATHS: ReadonlySet<string> = new Set([
  '/passkey/generate-register-options',
  '/passkey/generate-authenticate-options',
]);

export type CreateAuthOverrides = {
  readonly emailSender?: EmailSender;
};

export const createAuth = (
  env: RuntimeEnv,
  overrides?: CreateAuthOverrides,
  // biome-ignore lint/suspicious/noExplicitAny: without it the inferred type is not portable (TS2883), and `ReturnType<typeof betterAuth>` instantiates a generic whose `appName` is required
): ReturnType<typeof betterAuth<any>> => {
  const webOrigin = getWebOrigin(env);
  const emailSender =
    overrides?.emailSender ??
    (env.MODE === 'production' ? createProductionEmailSender(env) : consoleEmailSender);

  return betterAuth(
    withCloudflare(
      {
        d1Native: env.DB,
        autoDetectIpAddress: true,
        geolocationTracking: false,
        cf: {},
      },
      {
        appName: 'YOZZ',
        baseURL: getBaseUrl(env),
        trustedOrigins: [webOrigin],
        secret: env.BETTER_AUTH_SECRET,
        // This factory is per-request; committed migrations and db:check-auth own schema validation
        // so auth requests do not introspect D1 every time.
        advanced: { database: { validateSchema: false } },
        emailAndPassword: {
          enabled: true,
          disableSignUp: true,
        },
        user: {
          changeEmail: {
            enabled: false,
          },
        },
        session: { freshAge: SESSION_FRESH_AGE_SECONDS },
        hooks: {
          before: createAuthMiddleware(async ctx => {
            const policies = ENDPOINT_POLICIES[ctx.path];
            if (policies === undefined) {
              // Only a call over HTTP carries a request; one without is this Worker's own route
              // calling `auth.api` (`setPassword`, which has no path of its own).
              if (ctx.request === undefined) return;
              throw new APIError('FORBIDDEN', {
                message: 'Endpoint is disabled',
                code: 'FORBIDDEN',
              });
            }
            for (const policy of policies) {
              await policy({ env, overrides, body: ctx.body, headers: ctx.headers });
            }
          }),
          after: createAuthMiddleware(async ctx => {
            const options = ctx.context.returned;
            if (!PASSKEY_OPTIONS_PATHS.has(ctx.path) || options instanceof APIError) return;
            return ctx.json({ ...(options as object), timeout: WEBAUTHN_TIMEOUT_MS });
          }),
        },
        plugins: [
          magicLink({
            // The email copy promises 10 minutes.
            expiresIn: 600,
            sendMagicLink: async ({ email, url, token }) => {
              await emailSender({ to: email, url, token });
            },
          }),
          passkey({
            rpID: getPasskeyRpId(env),
            rpName: 'YOZZ',
            origin: webOrigin,
            // PRF is requested by the client: the plugin's `extensions` type has no `prf` member.
          }),
          devicePairingPlugin(env),
        ],
      },
    ),
  );
};
