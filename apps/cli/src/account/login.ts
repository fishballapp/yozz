import { hostname } from 'node:os';
import { approveInBrowser } from '@internal/cli-login';
import {
  deriveCliKeys,
  generateCliKeyPair,
  openCliLogin,
  pairingCode as pairingCodeOf,
} from '@yozz.app/vault';
import { CliLoginCallbackSchema, CliTokenSchema } from '@yozz.app/vault-contract/cli-keys';
import { PASSKEY_NAME_MAX_LENGTH } from '@yozz.app/vault-contract/constants';
import * as Console from 'effect/Console';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Redacted from 'effect/Redacted';
import * as Err from '../errors.ts';
import { printJson } from '../output.ts';
import { Settings } from '../settings.ts';
import { revokeKey } from './revoke.ts';

/** The hostname, cut to the contract's limit; `CLI` when nothing is left. */
const defaultKeyName = () => hostname().slice(0, PASSKEY_NAME_MAX_LENGTH).trim() || 'CLI';

export const runLogin = Effect.fn('account.login')(function* ({
  name: givenName,
}: {
  readonly name: Option.Option<string>;
}) {
  const settings = yield* Settings;
  const name = Option.getOrElse(givenName, defaultKeyName).trim();
  const keyPair = yield* Effect.promise(() => generateCliKeyPair());
  const pairingCode = yield* Effect.promise(() => pairingCodeOf(keyPair.publicKey));
  yield* Console.error(
    `Pairing code: ${pairingCode}\nApprove only if mail.yozz.app shows this same code.`,
  );

  const login = yield* approveInBrowser({
    product: 'yozz',
    consentUrl: `${settings.webUrl}/cli/approve`,
    params: { publicKey: keyPair.publicKey, name },
    accept: Effect.fnUntraced(function* ({ state, query }) {
      const callback = CliLoginCallbackSchema.safeParse(query);
      if (!callback.success || !('sealedLogin' in callback.data)) return Option.none();
      const { ephemeralPublicKey, sealedLogin } = callback.data;
      const opened = yield* Effect.tryPromise({
        try: async () => {
          const { tokenKey } = await deriveCliKeys({
            privateKey: keyPair.privateKey,
            ephemeralPublicKey,
          });
          return openCliLogin(tokenKey, { state, sealedLogin });
        },
        catch: () =>
          new Err.LoginFailed({
            message:
              'The approval did not open with this login’s key. Run `yozz login` again, and approve only the URL it prints.',
          }),
      });
      return Option.some({ ...opened, keyId: CliTokenSchema.parse(opened.token).keyId });
    }),
  });
  yield* settings.saveCredentials({
    // The API that goes with the page that made this key, never the old login's.
    apiUrl: settings.loginApiUrl,
    userId: login.userId,
    email: login.email,
    keyId: login.keyId,
    token: Redacted.make(login.token),
    privateKey: Redacted.make(keyPair.privateKey),
  });
  // The key the file held is gone from this machine now, so nothing else would ever revoke it. One
  // from YOZZ_CLI_KEY is someone else's to manage.
  if (Option.isSome(settings.login) && settings.login.value.source === 'file') {
    const { credentials: previous } = settings.login.value;
    yield* revokeKey(previous.apiUrl, previous).pipe(
      Effect.catch(({ message }) =>
        Console.error(
          `Logged in, but the previous key (${previous.keyId}) was not revoked: ${message}. Revoke it in mail.yozz.app's Settings.`,
        ),
      ),
    );
  }
  yield* printJson({ email: login.email, keyId: login.keyId, name });
}, Err.reportFailure);
