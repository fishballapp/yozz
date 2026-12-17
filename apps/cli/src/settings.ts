import { homedir } from 'node:os';
import * as Config from 'effect/Config';
import * as Context from 'effect/Context';
import type * as SecureRandom from 'effect/crypto/SecureRandom';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Redacted from 'effect/Redacted';
import * as Schema from 'effect/Schema';
import { reportFailure, usage } from './errors.ts';
import { writePrivateFile } from './files.ts';

export const DEFAULT_API_URL = 'https://api.yozz.app';
const DEFAULT_WEB_URL = 'https://mail.yozz.app';

/** The credentials file `yozz login` writes, and what `YOZZ_CLI_KEY` holds whole. */
export const CredentialsSchema = Schema.Struct({
  apiUrl: Schema.String,
  // It names directories (`stateDir`, `cacheDir`), so it holds nothing a path reads as its own.
  userId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u)),
  email: Schema.String,
  keyId: Schema.String,
  token: Schema.RedactedFromValue(Schema.String),
  privateKey: Schema.RedactedFromValue(Schema.String),
});
export type Credentials = typeof CredentialsSchema.Type;
export type Login = Readonly<{ credentials: Credentials; source: 'file' | 'env' }>;

const CredentialsJson = Schema.fromJsonString(CredentialsSchema);
const decodeCredentials = (json: string, invalidMessage: string) =>
  Schema.decodeEffect(CredentialsJson)(json).pipe(Effect.mapError(() => usage(invalidMessage)));

const withoutTrailingSlashes = (url: string) => url.replace(/\/+$/u, '');

const makeSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const fileServices = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();

  const xdgDirectory = (variable: string, fallbackInHome: string) =>
    Config.String(variable).pipe(Config.withDefault(path.join(homedir(), fallbackInHome)));
  const configHome = yield* xdgDirectory('XDG_CONFIG_HOME', '.config');
  const stateHome = yield* xdgDirectory('XDG_STATE_HOME', path.join('.local', 'state'));
  const cacheHome = yield* xdgDirectory('XDG_CACHE_HOME', '.cache');
  const credentialsFile = path.join(configHome, 'yozz', 'credentials.json');

  const loginFromFile = fs.readFileString(credentialsFile).pipe(
    Effect.flatMap(json =>
      decodeCredentials(
        json,
        `Invalid credentials file (fix it, or delete it and log in again): ${credentialsFile}`,
      ),
    ),
    Effect.map(credentials => Option.some<Login>({ credentials, source: 'file' })),
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeedNone),
  );
  const cliKey = yield* Config.Redacted('YOZZ_CLI_KEY').pipe(Config.option);
  const login: Option.Option<Login> = Option.isSome(cliKey)
    ? Option.some({
        credentials: yield* decodeCredentials(
          Redacted.value(cliKey.value),
          'YOZZ_CLI_KEY is not a yozz credentials file (copy the whole file into it)',
        ),
        source: 'env',
      })
    : yield* loginFromFile;

  const givenApiUrl = yield* Config.String('YOZZ_API_URL').pipe(Config.option);
  const webUrl = yield* Config.String('YOZZ_WEB_URL').pipe(Config.withDefault(DEFAULT_WEB_URL));
  const apiUrlOr = (fallback: string) =>
    withoutTrailingSlashes(Option.getOrElse(givenApiUrl, () => fallback));
  return {
    /** The API the current login's key belongs to. */
    apiUrl: apiUrlOr(Option.isSome(login) ? login.value.credentials.apiUrl : DEFAULT_API_URL),
    /** The API a new login's key will belong to. */
    loginApiUrl: apiUrlOr(DEFAULT_API_URL),
    webUrl: withoutTrailingSlashes(webUrl),
    login,
    credentialsFile,
    stateDir: (userId: string) => path.join(stateHome, 'yozz', userId),
    cacheDir: (userId: string) => path.join(cacheHome, 'yozz', userId),
    saveCredentials: Effect.fnUntraced(function* (credentials: Credentials) {
      const json = yield* Schema.encodeEffect(CredentialsJson)(credentials).pipe(Effect.orDie);
      yield* writePrivateFile(credentialsFile, `${json}\n`).pipe(
        Effect.provideContext(fileServices),
      );
    }),
    deleteCredentials: fs.remove(credentialsFile, { force: true }),
  };
});

export class Settings extends Context.Service<Settings, Effect.Success<typeof makeSettings>>()(
  '@yozz.app/cli/Settings',
) {
  static readonly layer = Layer.effect(Settings, reportFailure(makeSettings));
}
