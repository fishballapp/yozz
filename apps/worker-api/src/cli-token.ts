import { timingSafeEqual } from 'node:crypto';
import { formatCliToken } from '@yozz.app/vault-contract/cli-keys';

const TOKEN_BYTES = 32;
const UNPADDED_BASE64URL = { alphabet: 'base64url', omitPadding: true } as const;

const textEncoder = new TextEncoder();

/** A plain SHA-256: a token is 256 random bits, so there is nothing for a slow hash to stretch. */
const digestToken = async (token: string) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(token)));

export const randomToken256 = (): string =>
  crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)).toBase64(UNPADDED_BASE64URL);

/** All the Worker keeps of a token. */
export const hashToken = async (token: string): Promise<string> =>
  (await digestToken(token)).toBase64(UNPADDED_BASE64URL);

/** A new CLI key's id and bearer token, with the hash to keep of it. */
export const mintCliToken = async () => {
  const keyId = crypto.randomUUID();
  const token = formatCliToken({ keyId, secret: randomToken256() });
  return { keyId, token, tokenHash: await hashToken(token) };
};

export const isTokenOf = async (token: string, tokenHash: string): Promise<boolean> => {
  const storedDigest = Uint8Array.fromBase64(tokenHash, { alphabet: 'base64url' });
  const presentedDigest = await digestToken(token);
  return (
    storedDigest.length === presentedDigest.length && timingSafeEqual(storedDigest, presentedDigest)
  );
};
