import * as Effect from 'effect/Effect';
import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { createAuth } from '../auth.ts';
import { deleteAccount } from '../db/account.ts';
import { deleteAllFileObjects } from '../db/files.ts';
import {
  afterResponse,
  dieOnReject,
  requireFreshSession,
  requireNamedSession,
  WorkerEnv,
} from '../http.ts';

type CookieAttributes = Awaited<
  ReturnType<typeof createAuth>['$context']
>['authCookies']['sessionToken']['attributes'];

/** Effect's cookie options take `sameSite` in lower case only. */
const SAME_SITE = {
  Lax: 'lax',
  lax: 'lax',
  Strict: 'strict',
  strict: 'strict',
  None: 'none',
  none: 'none',
} as const satisfies Record<NonNullable<CookieAttributes['sameSite']>, string>;

const cookieOptionsOf = ({
  domain,
  expires,
  path,
  secure,
  httpOnly,
  partitioned,
  sameSite,
}: CookieAttributes) => ({
  domain,
  expires,
  path: path ?? '/',
  secure,
  httpOnly,
  partitioned,
  sameSite: sameSite === undefined ? undefined : SAME_SITE[sameSite],
});

/** The signed-in user and everything stored for them. The session dies with the rows, so the response also expires its cookies: there is no later sign-out to do it. */
export const AccountRoutes = HttpRouter.add(
  'DELETE',
  '/api/v1/account',
  Effect.gen(function* () {
    const { user, session } = yield* requireNamedSession;
    yield* requireFreshSession(session);
    const env = yield* WorkerEnv;
    const { id, email } = user;
    // Objects first: while the account stands, a failure here can be retried.
    yield* dieOnReject(() => deleteAllFileObjects(env.FILES, id));
    yield* dieOnReject(() => deleteAccount(env.DB, { userId: id, email }));
    // An upload whose `put` landed before the batch saw its row; the account answers either way.
    yield* afterResponse(
      dieOnReject(() => deleteAllFileObjects(env.FILES, id)),
      'sweeping a deleted account’s files failed',
    );

    const { authCookies } = yield* dieOnReject(() => createAuth(env).$context);
    return [
      authCookies.sessionToken,
      authCookies.sessionData,
      authCookies.dontRememberToken,
    ].reduce(
      (response, { name, attributes }) =>
        HttpServerResponse.setCookieUnsafe(response, name, '', {
          ...cookieOptionsOf(attributes),
          maxAge: 0,
        }),
      HttpServerResponse.jsonUnsafe({ ok: true }),
    );
  }),
);
