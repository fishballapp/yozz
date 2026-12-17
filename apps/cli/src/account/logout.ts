import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Err from '../errors.ts';
import { printJson } from '../output.ts';
import { Settings } from '../settings.ts';
import { revokeKey } from './revoke.ts';

export const runLogout = Effect.fn('account.logout')(function* () {
  const settings = yield* Settings;
  const fs = yield* FileSystem.FileSystem;
  if (Option.isNone(settings.login)) {
    return yield* new Err.NotLoggedIn({ message: 'Not logged in: there is no key to revoke' });
  }
  const { credentials, source } = settings.login.value;
  // Anything but a key revoked or gone already keeps the credentials, so a retry can still revoke it.
  yield* revokeKey(settings.apiUrl, credentials).pipe(
    Effect.mapError(error =>
      error._tag === 'ApiError'
        ? Err.apiError(`${error.message}; nothing was deleted`, error.status)
        : Err.networkError(`${error.message}; nothing was deleted`),
    ),
  );
  yield* fs.remove(settings.stateDir(credentials.userId), { recursive: true, force: true });
  yield* fs.remove(settings.cacheDir(credentials.userId), { recursive: true, force: true });
  // A key from YOZZ_CLI_KEY is not the file's, which may hold another login.
  if (source === 'file') yield* settings.deleteCredentials;
  yield* printJson({ loggedOut: true });
}, Err.reportFailure);
