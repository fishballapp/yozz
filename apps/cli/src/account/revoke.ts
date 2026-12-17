import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as Err from '../errors.ts';
import type { Credentials } from '../settings.ts';
import { withCliKey } from '../vault/vault-api.ts';

/** Revokes the key on the API it belongs to; one already gone (401, 404) counts as revoked. */
export const revokeKey = Effect.fn('account.revokeKey')(function* (
  apiUrl: string,
  { token, userId, keyId }: Credentials,
) {
  const client = withCliKey({ apiUrl, token, userId })(yield* HttpClient.HttpClient);
  const { status } = yield* client
    .del(`/api/v1/vault/cli-keys/${encodeURIComponent(keyId)}`)
    .pipe(Effect.mapError(({ message }) => Err.networkError(message)));
  if (status !== 200 && status !== 401 && status !== 404) {
    return yield* Err.apiError(`The YOZZ API answered ${status} to revoking key ${keyId}`, status);
  }
});
