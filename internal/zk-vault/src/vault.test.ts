import { beforeAll, describe, expect, it } from 'vitest';
import { VaultError } from './bytes.ts';
import { type AccountKeys, vaultKeys } from './keys.ts';
import { type Vault as SchemeVault, vaults } from './vault.ts';

type Vault = SchemeVault<'yozz-cli-cache'>;

const { deriveAccountKeys } = vaultKeys('yozz');
const { createVault, openVault, rewrapDek } = vaults({
  namespace: 'yozz',
  localKeyPurposes: ['yozz-cli-cache'],
});

const EMAIL = 'jason@example.com';
const PASSWORD = 'correct horse battery staple';

const ACCOUNT = { email: EMAIL, password: PASSWORD };

/** PBKDF2 is ~0.2 s, so each account derives once. */
let keys: AccountKeys;
let other: AccountKeys;
let vault: Vault;
let wrappedDek: string;

beforeAll(async () => {
  [keys, other] = await Promise.all([
    deriveAccountKeys(ACCOUNT),
    deriveAccountKeys({ ...ACCOUNT, email: 'someone@example.com' }),
  ]);
  ({ vault, wrappedDek } = await createVault(keys));
});

const flipLastByte = (base64: string): string => {
  const bytes = Uint8Array.fromBase64(base64);
  return bytes.map((byte, index) => (index === bytes.length - 1 ? byte ^ 0x01 : byte)).toBase64();
};

const NATURAL_KEY = 'jason@posteo.de';

const record = (plaintext: string, revision = 1) =>
  vault.encryptRecord({ type: 'account', naturalKey: NATURAL_KEY, revision, plaintext });

const read = (v: Vault, ciphertext: string) =>
  v.decryptRecord({ type: 'account', naturalKey: NATURAL_KEY, ciphertext });

const readPlaintext = async (v: Vault, ciphertext: string): Promise<string> =>
  (await read(v, ciphertext)).plaintext;

describe('opening a vault', () => {
  it('reopens with the same password', async () => {
    const reopened = await openVault(await deriveAccountKeys(ACCOUNT), wrappedDek);
    const stored = await record('{"host":"posteo.de","password":"hunter2"}');

    expect(await readPlaintext(reopened, stored.ciphertext)).toBe(
      '{"host":"posteo.de","password":"hunter2"}',
    );
  });

  it('refuses the wrong password', async () => {
    const wrong = await deriveAccountKeys({
      ...ACCOUNT,
      password: 'correct horse battery stapler',
    });

    await expect(openVault(wrong, wrappedDek)).rejects.toThrow(
      new VaultError('unreadable', 'the wrapped DEK did not authenticate'),
    );
  });

  it('refuses a wrapped DEK that is truncated or not base64', async () => {
    for (const broken of ['', 'not base64!!', wrappedDek.slice(0, 8)]) {
      await expect(openVault(keys, broken)).rejects.toMatchObject({ code: 'malformed' });
    }
  });

  it('refuses a wrapped DEK whose ciphertext was altered', async () => {
    await expect(openVault(keys, flipLastByte(wrappedDek))).rejects.toMatchObject({
      code: 'unreadable',
    });
  });
});

describe('the blind index', () => {
  it('is stable for one natural key and different for every other input', async () => {
    const id = await vault.recordId('account', 'jason@posteo.de');

    expect(await vault.recordId('account', 'jason@posteo.de')).toBe(id);
    expect(await vault.recordId('identity', 'jason@posteo.de')).not.toBe(id);
    expect(await vault.recordId('account', 'jason@gmail.com')).not.toBe(id);
  });

  it('cannot be framed into a collision', async () => {
    // `${type}:${naturalKey}` would give these two the same id.
    expect(await vault.recordId('account:x', 'y')).not.toBe(await vault.recordId('account', 'x:y'));
  });

  it('differs between two vaults for the same natural key', async () => {
    const theirs = (await createVault(other)).vault;

    expect(await theirs.recordId('account', 'jason@posteo.de')).not.toBe(
      await vault.recordId('account', 'jason@posteo.de'),
    );
  });

  it('reveals nothing about the natural key it came from', async () => {
    const id = await vault.recordId('account', 'jason@posteo.de');

    expect(id).toMatch(/^[\w-]{43}$/);
    expect(id).not.toContain('posteo');
  });
});

describe('a record', () => {
  it('round-trips arbitrary text', async () => {
    for (const plaintext of ['', '{"a":1}', 'ünïcode ✉️ 郵件', 'x'.repeat(100_000)]) {
      expect(await readPlaintext(vault, (await record(plaintext)).ciphertext)).toBe(plaintext);
    }
  });

  it('comes back from a listing with its natural key authenticated', async () => {
    const stored = await vault.encryptRecord({
      type: 'identity',
      naturalKey: 'jason@yozz.app',
      revision: 4,
      plaintext: 'send-only',
    });

    expect(await vault.decryptListedRecord('identity', stored)).toEqual({
      revision: 4,
      naturalKey: 'jason@yozz.app',
      plaintext: 'send-only',
    });
  });

  it('cannot answer a listing of one type with a whole record of another', async () => {
    const identity = await vault.encryptRecord({
      type: 'identity',
      naturalKey: 'jason@yozz.app',
      revision: 1,
      plaintext: 'send-only',
    });

    await expect(vault.decryptListedRecord('account', identity)).rejects.toMatchObject({
      code: 'unreadable',
    });
  });

  it('encrypts the same plaintext to different bytes every time', async () => {
    const [first, second] = await Promise.all([record('same'), record('same')]);

    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(await readPlaintext(vault, second.ciphertext)).toBe('same');
  });

  it('reports the revision a superseded ciphertext was written at, not the current one', async () => {
    const before = await record('{"host":"old-host.example"}', 3);
    const after = await record('{"host":"new-host.example"}', 4);

    // A replay still opens: `[id, type]` is identical for every revision. It reports 3, and refusing is the caller's job.
    expect(await read(vault, before.ciphertext)).toEqual({
      revision: 3,
      plaintext: '{"host":"old-host.example"}',
    });
    expect(await read(vault, after.ciphertext)).toEqual({
      revision: 4,
      plaintext: '{"host":"new-host.example"}',
    });
  });

  it('round-trips revisions that a string comparison would order wrongly', async () => {
    // `"10" < "9"` as strings.
    expect((await read(vault, (await record('x', 9)).ciphertext)).revision).toBe(9);
    expect((await read(vault, (await record('x', 10)).ciphertext)).revision).toBe(10);
    expect((await read(vault, (await record('x', 0)).ciphertext)).revision).toBe(0);
  });

  it('refuses a revision it could not read back, at the door', async () => {
    for (const revision of [-1, 1.5, Number.NaN, 2 ** 53]) {
      await expect(record('x', revision)).rejects.toMatchObject({ code: 'malformed' });
    }
  });

  it("cannot be answered with another of the vault's OWN records", async () => {
    const substituted = await vault.encryptRecord({
      type: 'account',
      naturalKey: 'jason@gmail.com',
      revision: 1,
      plaintext: '{"password":"someone else\'s"}',
    });

    // Catches row substitution: decryptRecord verifies the record against what
    // was requested, not the ID returned by the store.
    await expect(read(vault, substituted.ciphertext)).rejects.toMatchObject({
      code: 'unreadable',
    });
  });

  it('cannot be listed under an id it was not filed at', async () => {
    const mine = await record('{"password":"hunter2"}');
    const elsewhere = await vault.recordId('account', 'jason@gmail.com');

    await expect(
      vault.decryptListedRecord('account', { ...mine, id: elsewhere }),
    ).rejects.toMatchObject({ code: 'unreadable' });
  });

  it('cannot be altered a byte', async () => {
    const mine = await record('{"password":"hunter2"}');

    await expect(read(vault, flipLastByte(mine.ciphertext))).rejects.toMatchObject({
      code: 'unreadable',
    });
  });

  it('cannot be read by another vault', async () => {
    const mine = await record('{"password":"hunter2"}');
    const theirs = (await createVault(other)).vault;

    await expect(read(theirs, mine.ciphertext)).rejects.toMatchObject({ code: 'unreadable' });
  });

  it('refuses a ciphertext too short to hold an IV, or not base64', async () => {
    for (const ciphertext of ['', 'not base64!!', new Uint8Array(12).toBase64()]) {
      await expect(read(vault, ciphertext)).rejects.toMatchObject({ code: 'malformed' });
    }
  });
});

describe('rewrapDek', () => {
  it('moves the DEK to a new password without touching a record', async () => {
    const stored = await record('{"password":"hunter2"}');
    const changed = await deriveAccountKeys({ ...ACCOUNT, password: 'a different password' });

    const reopened = await openVault(changed, await rewrapDek(keys, changed, wrappedDek));

    // The point of the DEK: 32 bytes moved, and `stored` was written before the
    // password changed and is read after it.
    expect(await readPlaintext(reopened, stored.ciphertext)).toBe('{"password":"hunter2"}');
  });

  it('leaves every record id exactly where it was', async () => {
    const changed = await deriveAccountKeys({ ...ACCOUNT, password: 'a different password' });
    const reopened = await openVault(changed, await rewrapDek(keys, changed, wrappedDek));

    // Deriving indexKey from DEK keeps record IDs stable across password changes;
    // deriving from masterKey would strand records after re-wrapping the DEK.
    expect(await reopened.recordId('account', 'jason@posteo.de')).toBe(
      await vault.recordId('account', 'jason@posteo.de'),
    );
  });

  it('refuses to re-wrap under the wrong old keys', async () => {
    await expect(rewrapDek(other, keys, wrappedDek)).rejects.toMatchObject({ code: 'unreadable' });
  });
});

describe('createVault', () => {
  it('mints a fresh DEK each time, so two vaults never share one', async () => {
    const first = await createVault(keys);
    const second = await createVault(keys);
    const stored = await first.vault.encryptRecord({
      type: 'account',
      naturalKey: 'jason@posteo.de',
      revision: 1,
      plaintext: 'secret',
    });

    // Same encKey, so both wrapped DEKs unwrap — the records must not cross.
    await expect(read(second.vault, stored.ciphertext)).rejects.toMatchObject({
      code: 'unreadable',
    });
  });
});

describe('a local key', () => {
  const seal = async (key: CryptoKey, plaintext: string) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const body = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        key,
        new TextEncoder().encode(plaintext),
      ),
    );
    return { iv, body };
  };
  const open = async (
    key: CryptoKey,
    { iv, body }: { iv: Uint8Array<ArrayBuffer>; body: Uint8Array<ArrayBuffer> },
  ) => new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, body));

  it('is the same key every time the vault opens', async () => {
    const cached = await seal(vault.localKey('yozz-cli-cache'), 'a cached summary');
    const reopened = await openVault(keys, wrappedDek);

    expect(await open(reopened.localKey('yozz-cli-cache'), cached)).toBe('a cached summary');
  });

  it('is not the record key, so it cannot open a record', async () => {
    const stored = await record('{"password":"hunter2"}');
    const bytes = Uint8Array.fromBase64(stored.ciphertext);
    const additionalData = new TextEncoder().encode(JSON.stringify([stored.id, stored.type]));

    await expect(
      crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData },
        vault.localKey('yozz-cli-cache'),
        bytes.subarray(12),
      ),
    ).rejects.toMatchObject({ name: 'OperationError' });
  });

  it("is another vault's own, and never leaves WebCrypto", async () => {
    const cached = await seal(vault.localKey('yozz-cli-cache'), 'a cached summary');
    const another = await createVault(keys);

    await expect(open(another.vault.localKey('yozz-cli-cache'), cached)).rejects.toMatchObject({
      name: 'OperationError',
    });
    await expect(
      crypto.subtle.exportKey('raw', vault.localKey('yozz-cli-cache')),
    ).rejects.toMatchObject({ name: 'InvalidAccessError' });
  });
});

describe('files', () => {
  const FILE_ID = '6f9619ff-8b86-4011-b42d-00c04fc964ff';
  const OTHER_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
  const BYTES = new TextEncoder().encode('the attachment');

  it('round-trips and reopens under the same DEK', async () => {
    const stored = await vault.encryptFile(FILE_ID, BYTES);
    const reopened = await openVault(await deriveAccountKeys(ACCOUNT), wrappedDek);

    expect(await reopened.decryptFile(FILE_ID, stored)).toEqual(BYTES);
  });

  it('is iv ‖ ciphertext ‖ tag, with a fresh IV each time', async () => {
    const [first, second] = await Promise.all([
      vault.encryptFile(FILE_ID, BYTES),
      vault.encryptFile(FILE_ID, BYTES),
    ]);

    expect(first.length).toBe(12 + BYTES.length + 16);
    expect(first.subarray(0, 12)).not.toEqual(second.subarray(0, 12));
  });

  it('refuses a ciphertext swapped from another id', async () => {
    const stored = await vault.encryptFile(FILE_ID, BYTES);

    await expect(vault.decryptFile(OTHER_ID, stored)).rejects.toMatchObject({
      code: 'unreadable',
    });
  });

  it('refuses a changed byte, a cut file and a stub too short for an IV', async () => {
    const stored = await vault.encryptFile(FILE_ID, BYTES);
    const flipped = stored.map((byte, index) => (index === 20 ? byte ^ 0x01 : byte));

    await expect(vault.decryptFile(FILE_ID, flipped)).rejects.toMatchObject({ code: 'unreadable' });
    await expect(vault.decryptFile(FILE_ID, stored.subarray(0, -1))).rejects.toMatchObject({
      code: 'unreadable',
    });
    await expect(vault.decryptFile(FILE_ID, stored.subarray(0, 12))).rejects.toMatchObject({
      code: 'malformed',
    });
  });

  it('opens under no other vault', async () => {
    const { vault: another } = await createVault(other);
    const stored = await vault.encryptFile(FILE_ID, BYTES);

    await expect(another.decryptFile(FILE_ID, stored)).rejects.toMatchObject({
      code: 'unreadable',
    });
  });
});
