import { passkey } from '@better-auth/passkey';
import {
  ACCOUNT_HEADER,
  PASSKEY_NAME_MAX_LENGTH,
  WEBAUTHN_TIMEOUT_MS,
} from '@yozz.app/vault-contract/constants';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { magicLink } from 'better-auth/plugins';
import { withCloudflare } from 'better-auth-cloudflare';
import { rejectAuthRequest } from './auth-error.ts';
import { createQueryDb } from './db/sql.ts';
import { devicePairingPlugin } from './device-pairing-plugin.ts';
import { consoleEmailSender, createProductionEmailSender, type EmailSender } from './email.ts';
import { getBaseUrl, getPasskeyRpId, getWebOrigin, type RuntimeEnv } from './env.ts';

/**
 * Changing how a vault opens needs a session this young. A stolen older cookie can read ciphertext
 * but cannot plant a credential that outlives it, or delete the account.
 */
export const SESSION_FRESH_AGE_SECONDS = 86_400;

/** The plugin hard-codes SimpleWebAuthn's 60 s and exposes no option for it. */
const PASSKEY_OPTIONS_PATH = /^\/passkey\/generate-(register|authenticate)-options$/;

export type CreateAuthOverrides = { readonly emailSender?: EmailSender };

/**
 * Whether a request names the account whose session it carries. The session cookie belongs to the
 * browser, so another tab's sign-in can replace it under a request one tab made for its own account.
 */
export const isNamedAccount = (headers: Headers, userId: string): boolean =>
  headers.get(ACCOUNT_HEADER) === userId;

/** The session a request carries, without waking Better Auth for one with no cookie. */
export const getSessionFast = (
  env: RuntimeEnv,
  headers: Headers,
  overrides?: CreateAuthOverrides,
) =>
  headers.get('cookie')
    ? createAuth(env, overrides).api.getSession({ headers })
    : Promise.resolve(null);

type PolicyContext = {
  env: RuntimeEnv;
  overrides?: CreateAuthOverrides;
  body: unknown;
  headers?: Headers;
};

const requireNamedAccount = async ({ env, overrides, headers = new Headers() }: PolicyContext) => {
  const authSession = await getSessionFast(env, headers, overrides);
  if (!authSession) rejectAuthRequest('UNAUTHORIZED', 'Authentication required');
  if (!isNamedAccount(headers, authSession.user.id)) {
    rejectAuthRequest(
      'FORBIDDEN',
      'This browser is signed in to another account now',
      'ACCOUNT_MISMATCH',
    );
  }
  return authSession;
};

/**
 * Every Better Auth path the app calls, with what the vault requires of it (`null`: nothing more).
 * Any other path is refused: a password change or reset, an email change or a signup would each
 * change a live unlock credential without re-wrapping the DEK, and the rest would act on whichever
 * account holds the cookie. Signing in names no account: whoever signs in is the account.
 */
const ENDPOINT_POLICIES: Readonly<
  Record<string, null | ((context: PolicyContext) => Promise<unknown>)>
> = {
  '/get-session': null,
  '/magic-link/verify': null,
  '/passkey/generate-authenticate-options': null,
  '/passkey/generate-register-options': requireNamedAccount,
  '/passkey/list-user-passkeys': requireNamedAccount,
  '/sign-out': requireNamedAccount,
  // Better Auth's own origin check skips a request with no cookie, and a redeem has none yet.
  '/device-pairing/redeem': async ({ env, headers }) => {
    if (headers?.get('Origin') !== getWebOrigin(env)) rejectAuthRequest('FORBIDDEN', 'Forbidden');
  },
  // One endpoint serves signup and recovery: a recovery link (`?reset=true`) for an unknown address
  // would otherwise create an account.
  '/sign-in/magic-link': async ({ env, body }) => {
    const { email, callbackURL } = (body as { email?: string; callbackURL?: string }) ?? {};
    if (!email) rejectAuthRequest('BAD_REQUEST', 'Magic link requires an email');
    const isRecovery =
      callbackURL && new URL(callbackURL, 'http://x').searchParams.get('reset') === 'true';
    if (!isRecovery) return;
    const isKnownEmail = await createQueryDb(env.DB)
      .has`SELECT 1 FROM user WHERE lower(email) = lower(${email.trim()})`;
    if (!isKnownEmail) rejectAuthRequest('NOT_FOUND', 'No account for that email');
  },
  '/sign-in/email': async ({ env, body }) => {
    const email = (body as { email?: string } | undefined)?.email;
    if (!email) rejectAuthRequest('BAD_REQUEST', 'Password sign-in requires an email');
    const account = await createQueryDb(env.DB).one<{ unlockMode: string | null }>`
      SELECT vault_account.unlock_mode AS unlockMode FROM user
      LEFT JOIN vault_account ON vault_account.user_id = user.id
      WHERE lower(user.email) = lower(${email.trim()})`;
    // An unknown user falls through to Better Auth's own refusal: no enumeration oracle here.
    if (account && account.unlockMode !== 'password') {
      rejectAuthRequest('FORBIDDEN', 'Account is not in password mode', 'INVALID_MODE');
    }
  },
  '/passkey/verify-authentication': async ({ env, body }) => {
    // `response` is the WebAuthn AuthenticationResponseJSON; its `id` is the credential id.
    const credentialId = (body as { response?: { id?: string } } | undefined)?.response?.id;
    if (!credentialId) {
      rejectAuthRequest('BAD_REQUEST', 'Passkey authentication requires a credential id');
    }
    const passkeyAccount = await createQueryDb(env.DB).one<
      Record<'unlockMode' | 'wrappedDek', string | null>
    >`
      SELECT vault_account.unlock_mode AS unlockMode, vault_passkey_wrap.wrapped_dek AS wrappedDek
      FROM passkey
      LEFT JOIN vault_account ON vault_account.user_id = passkey.userId
      LEFT JOIN vault_passkey_wrap ON vault_passkey_wrap.user_id = passkey.userId
        AND vault_passkey_wrap.passkey_id = passkey.id
      WHERE passkey.credentialID = ${credentialId}`;
    if (!passkeyAccount) return;
    if (passkeyAccount.unlockMode !== 'passkey' || !passkeyAccount.wrappedDek) {
      rejectAuthRequest(
        'FORBIDDEN',
        'Account is not in passkey mode or passkey is not wrapped',
        'INVALID_MODE',
      );
    }
  },
  // Registration from a session must not mint a second session that outlives the first.
  '/passkey/verify-registration': async context => {
    await requireNamedAccount(context);
    const { createSession } = (context.body as { createSession?: unknown } | undefined) ?? {};
    if (createSession !== undefined) {
      rejectAuthRequest('BAD_REQUEST', 'Adding a passkey never creates a session');
    }
  },
  '/passkey/update-passkey': async context => {
    const { user } = await requireNamedAccount(context);
    const { id, name } = (context.body as { id?: unknown; name?: unknown } | undefined) ?? {};
    if (typeof id !== 'string' || typeof name !== 'string') {
      rejectAuthRequest('BAD_REQUEST', 'Renaming a passkey requires its id and a name');
    }
    if (name.trim().length > PASSKEY_NAME_MAX_LENGTH) {
      rejectAuthRequest(
        'BAD_REQUEST',
        `A passkey name is at most ${PASSKEY_NAME_MAX_LENGTH} characters`,
      );
    }
    const isOwnPasskey = await createQueryDb(context.env.DB)
      .has`SELECT 1 FROM passkey WHERE id = ${id} AND userId = ${user.id}`;
    // Not theirs and not there look the same.
    if (!isOwnPasskey) rejectAuthRequest('NOT_FOUND', 'Passkey not found');
  },
};

// biome-ignore lint/suspicious/noExplicitAny: avoids TS2883 non-portable ReturnType<typeof betterAuth>
type AuthInstance = ReturnType<typeof betterAuth<any>>;

/**
 * Building a Better Auth instance dominates a request, so one is kept per `env`. A request can bring
 * a new `env` object over the same bindings, so it is found by its D1 binding too, as long as every
 * variable the instance was built from still matches.
 */
const authByEnv = new WeakMap<RuntimeEnv, AuthInstance>();
const authByDatabase = new WeakMap<D1Database, { env: RuntimeEnv; auth: AuthInstance }>();
const AUTH_ENV_KEYS = [
  'DB',
  'MODE',
  'BETTER_AUTH_SECRET',
  'WEB_ORIGIN',
  'BASE_URL',
  'PAIRING_RATE_LIMIT',
  'FORWARD_EMAIL_ALIAS_PASSWORD',
] as const satisfies readonly (keyof RuntimeEnv)[];

const findCachedAuth = (env: RuntimeEnv): AuthInstance | undefined => {
  const cachedForEnv = authByEnv.get(env);
  if (cachedForEnv) return cachedForEnv;
  const cachedForDatabase = authByDatabase.get(env.DB);
  if (!cachedForDatabase) return undefined;
  if (!AUTH_ENV_KEYS.every(key => cachedForDatabase.env[key] === env[key])) return undefined;
  authByEnv.set(env, cachedForDatabase.auth);
  return cachedForDatabase.auth;
};

/** The Better Auth instance for `env`; one with `overrides` is built anew and never cached. */
export const createAuth = (env: RuntimeEnv, overrides?: CreateAuthOverrides): AuthInstance => {
  const cachedAuth = overrides === undefined ? findCachedAuth(env) : undefined;
  if (cachedAuth) return cachedAuth;

  const webOrigin = getWebOrigin(env);
  const emailSender =
    overrides?.emailSender ??
    (env.MODE === 'production' ? createProductionEmailSender(env) : consoleEmailSender);

  const auth = betterAuth(
    withCloudflare(
      { d1Native: env.DB, autoDetectIpAddress: true, geolocationTracking: false, cf: {} },
      {
        appName: 'YOZZ',
        baseURL: getBaseUrl(env),
        trustedOrigins: [webOrigin],
        secret: env.BETTER_AUTH_SECRET,
        // Committed migrations and db:check-auth own schema validation, so no request introspects D1.
        advanced: { database: { validateSchema: false } },
        emailAndPassword: { enabled: true, disableSignUp: true },
        user: { changeEmail: { enabled: false } },
        session: { freshAge: SESSION_FRESH_AGE_SECONDS },
        hooks: {
          before: createAuthMiddleware(async ctx => {
            if (!Object.hasOwn(ENDPOINT_POLICIES, ctx.path)) {
              // Only a call over HTTP carries a request; one without is this Worker's own.
              if (ctx.request === undefined) return;
              rejectAuthRequest('FORBIDDEN', 'Endpoint is disabled');
            }
            const enforcePolicy = ENDPOINT_POLICIES[ctx.path];
            await enforcePolicy?.({ env, overrides, body: ctx.body, headers: ctx.headers });
          }),
          after: createAuthMiddleware(async ctx => {
            const passkeyOptions = ctx.context.returned;
            if (!PASSKEY_OPTIONS_PATH.test(ctx.path) || passkeyOptions instanceof APIError) return;
            return ctx.json({ ...(passkeyOptions as object), timeout: WEBAUTHN_TIMEOUT_MS });
          }),
        },
        plugins: [
          magicLink({
            // The email copy promises 10 minutes.
            expiresIn: 600,
            sendMagicLink: async ({ email: to, url, token }) => emailSender({ to, url, token }),
          }),
          passkey({ rpID: getPasskeyRpId(env), rpName: 'YOZZ', origin: webOrigin }),
          devicePairingPlugin(env),
        ],
      },
    ),
  );
  if (overrides === undefined) {
    authByEnv.set(env, auth);
    authByDatabase.set(env.DB, { env, auth });
  }
  return auth;
};
