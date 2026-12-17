import * as HttpRouter from 'effect/http/HttpRouter';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import { createAuth } from '../auth.ts';
import { deleteAccount } from '../db/account.ts';
import { deleteAllFileObjects } from '../db/files.ts';
import type { RuntimeEnv } from '../env.ts';
import { afterResponse, okResponse } from '../http.ts';
import { freshSessionEndpoint } from '../http-auth.ts';

/** Effect's cookie options take `sameSite` in lower case only. */
const toSameSite = (sameSite: string | undefined) => {
  const lowercased = sameSite?.toLowerCase();
  return lowercased === 'lax' || lowercased === 'strict' || lowercased === 'none'
    ? lowercased
    : undefined;
};

const okWithExpiredAuthCookies = async (env: RuntimeEnv) => {
  const { authCookies } = await createAuth(env).$context;
  return [authCookies.sessionToken, authCookies.sessionData, authCookies.dontRememberToken].reduce(
    (response, { name, attributes }) =>
      HttpServerResponse.setCookieUnsafe(response, name, '', {
        ...attributes,
        path: attributes.path ?? '/',
        sameSite: toSameSite(attributes.sameSite),
        maxAge: 0,
      }),
    okResponse,
  );
};

export const AccountRoutes = HttpRouter.addAll([
  /**
   * The signed-in user and everything stored for them. The session dies with the rows, so the
   * response also expires its cookies: there is no later sign-out to do it.
   */
  freshSessionEndpoint('DELETE', '/api/v1/account', async (context, { user }) => {
    const { env, database } = context;
    // Objects first: while the account stands, a failure here can be retried.
    await deleteAllFileObjects(env.FILES, user.id);
    await deleteAccount(database, { userId: user.id, email: user.email });
    // An upload whose `put` landed before the batch saw its row; the account answers either way.
    afterResponse(
      context,
      deleteAllFileObjects(env.FILES, user.id),
      'sweeping a deleted account’s files failed',
    );
    return okWithExpiredAuthCookies(env);
  }),
]);
