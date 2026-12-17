import * as SecureRandom from 'effect/crypto/SecureRandom';
import * as Effect from 'effect/Effect';
import * as Base64Url from 'effect/encoding/Base64Url';
import * as FileSystem from 'effect/FileSystem';
import * as Path from 'effect/Path';

type Bytes = Uint8Array<ArrayBuffer>;

// AES-256-GCM, its parts laid end to end: iv[12] ‖ ciphertext ‖ authentication tag[16].
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

/** `bytes` from `start` to `end`, without a copy unless WebCrypto could not take the buffer. */
const sliceForWebCrypto = (bytes: Uint8Array, start: number, end = bytes.byteLength): Bytes =>
  bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset + start, end - start)
    : bytes.slice(start, end);

export const sealRaw = async (
  key: CryptoKey,
  additionalData: Bytes,
  plaintext: Bytes,
  iv: Bytes = crypto.getRandomValues(new Uint8Array(IV_BYTES)),
): Promise<Bytes> => {
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData },
    key,
    plaintext,
  );
  const sealed = new Uint8Array(IV_BYTES + ciphertext.byteLength);
  sealed.set(iv);
  sealed.set(new Uint8Array(ciphertext), IV_BYTES);
  return sealed;
};

/** What `sealRaw` sealed; null when it does not open. */
export const unsealRaw = async (
  key: CryptoKey,
  additionalData: Bytes,
  sealed: Uint8Array,
): Promise<Bytes | null> => {
  if (sealed.byteLength < IV_BYTES + AUTH_TAG_BYTES) return null;
  try {
    const iv = sliceForWebCrypto(sealed, 0, IV_BYTES);
    const ciphertext = sliceForWebCrypto(sealed, IV_BYTES);
    const algorithm = { name: 'AES-GCM', iv, additionalData };
    return new Uint8Array(await crypto.subtle.decrypt(algorithm, key, ciphertext));
  } catch {
    return null;
  }
};

/** Writes a file only its owner can read, whole or not at all: a reader never sees half of it. */
export const writePrivateFile = Effect.fn('files.writePrivateFile')(function* (
  file: string,
  content: string | Uint8Array,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secureRandom = yield* SecureRandom.SecureRandom;

  const directory = path.dirname(file);
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  // `mode` is ignored for a directory that was already there.
  yield* fs.chmod(directory, 0o700);

  const suffix = Base64Url.encode(yield* secureRandom.randomBytes(12));
  const temporaryFile = path.join(directory, `.${path.basename(file)}.${suffix}.tmp`);
  const options = { flag: 'wx', mode: 0o600 } as const;
  yield* typeof content === 'string'
    ? fs.writeFileString(temporaryFile, content, options)
    : fs.writeFile(temporaryFile, content, options);
  yield* fs
    .rename(temporaryFile, file)
    .pipe(Effect.onError(() => Effect.ignore(fs.remove(temporaryFile, { force: true }))));
});

export const seal = Effect.fn('files.seal')(function* ({
  key,
  additionalData,
  plaintext,
}: Readonly<{ key: CryptoKey; additionalData: Bytes; plaintext: Bytes }>) {
  const secureRandom = yield* SecureRandom.SecureRandom;
  const iv = new Uint8Array(yield* secureRandom.randomBytes(IV_BYTES));
  return yield* Effect.promise(() => sealRaw(key, additionalData, plaintext, iv));
});
