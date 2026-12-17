import { env } from 'cloudflare:test';
import {
  createVault,
  derivePairingApprovalKeys,
  derivePairingDeviceKeys,
  generatePairingKeyPair,
  openVault,
  rewrapDek,
  type VaultKey,
} from '@yozz.app/vault';
import {
  ACCOUNT_HEADER,
  PAIRING_REDEEM_TTL_MS,
  PAIRING_TTL_MS,
} from '@yozz.app/vault-contract/constants';
import {
  ApproverPairingStatusResponseSchema,
  ClaimPairingResponseSchema,
  CreateFromNewDevicePairingResponseSchema,
  CreateFromUnlockedPairingResponseSchema,
  PollPairingResponseSchema,
  RedeemPairingResponseSchema,
} from '@yozz.app/vault-contract/pairing';
import {
  UnlockStatusResponseSchema,
  UnlockStatusV2ResponseSchema,
} from '@yozz.app/vault-contract/unlock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createAuth } from '../src/auth.ts';
import { applyMigrations } from './apply-migrations.ts';
import { settledRequest } from './settled-request.ts';

const ORIGIN = 'https://mail.yozz.app';
const PINNED_NOW = Temporal.Instant.from('2026-06-15T12:00:00Z');
const PINNED_NOW_MS = PINNED_NOW.epochMilliseconds;
const VAULT_CREATED_AT = 1_700_000_000_000;

type Person = {
  readonly userId: string;
  readonly email: string;
  readonly cookie: string;
  readonly sessionId: string;
  readonly mode: 'password' | 'passkey';
  readonly vaultCreatedAt: number;
  readonly vaultUnlockVersion: number;
  readonly unlockKey: VaultKey;
  readonly wrappedDek: string;
};

const makeUnlockKey = async (): Promise<VaultKey> => ({
  encKey: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'wrapKey',
    'unwrapKey',
  ]),
});

const authValueOf = (fill: number): string => new Uint8Array(32).fill(fill).toBase64();

const signInMagicLink = async (
  email: string,
): Promise<{ userId: string; cookie: string; sessionId: string }> => {
  let magicUrl = '';
  const app = createApp({
    emailSender: async mail => {
      magicUrl = mail.url;
    },
  });
  await app.request(
    'http://localhost/api/auth/sign-in/magic-link',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, name: email }),
    },
    env,
  );
  const verified = await app.request(magicUrl, { method: 'GET' }, env);
  const cookie = verified.headers.get('set-cookie') ?? '';
  const user = await env.DB.prepare('SELECT id FROM "user" WHERE email = ?')
    .bind(email)
    .first<{ id: string }>();
  if (user === null) throw new Error(`User not found for ${email}`);
  const token = decodeURIComponent(cookie).match(/session_token=([^.;]+)/)?.[1];
  const session = await env.DB.prepare('SELECT id FROM session WHERE token = ?')
    .bind(token ?? '')
    .first<{ id: string }>();
  if (session === null) throw new Error(`Session not found for ${email}`);
  return { userId: user.id, cookie, sessionId: session.id };
};

const signUpWithVault = async (
  email: string,
  mode: 'password' | 'passkey' = 'passkey',
): Promise<Person> => {
  const { userId, cookie, sessionId } = await signInMagicLink(email);
  const key = await makeUnlockKey();
  const { wrappedDek } = await createVault(key);

  if (mode === 'password') {
    const { password } = await createAuth(env).$context;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at)
         VALUES (?, 'password', ?, ?, ?)`,
      ).bind(userId, wrappedDek, VAULT_CREATED_AT, VAULT_CREATED_AT),
      env.DB.prepare(
        `INSERT INTO account (id, accountId, providerId, userId, password, createdAt, updatedAt)
         VALUES (?, ?, 'credential', ?, ?, '2026-06-15T12:00:00.000Z', '2026-06-15T12:00:00.000Z')`,
      ).bind(`cred-${userId}`, userId, userId, await password.hash(authValueOf(1))),
    ]);
  } else {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO vault_account (user_id, unlock_mode, password_wrapped_dek, created_at, updated_at)
         VALUES (?, 'passkey', NULL, ?, ?)`,
      ).bind(userId, VAULT_CREATED_AT, VAULT_CREATED_AT),
      ...['1', '2'].flatMap(n => [
        env.DB.prepare(
          `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
           VALUES (?, ?, 'pub', ?, ?, 0, 'platform', 1, 1000)`,
        ).bind(`pk-${userId}-${n}`, `Key ${n}`, userId, `cred-${userId}-${n}`),
        env.DB.prepare(
          `INSERT INTO vault_passkey_wrap (user_id, passkey_id, wrapped_dek, created_at, updated_at)
           VALUES (?, ?, ?, 1000, 1000)`,
        ).bind(userId, `pk-${userId}-${n}`, wrappedDek),
      ]),
    ]);
  }

  return {
    userId,
    email,
    cookie,
    sessionId,
    mode,
    vaultCreatedAt: VAULT_CREATED_AT,
    vaultUnlockVersion: 1,
    unlockKey: key,
    wrappedDek,
  };
};

let nextIpCounter = 1;
const uniqueIp = () => `203.0.113.${(nextIpCounter++ % 250) + 1}`;

const request = (
  path: string,
  {
    method = 'POST',
    headers = {},
    body,
    origin = ORIGIN,
    ip = uniqueIp(),
    bindings,
  }: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    origin?: string | null;
    ip?: string;
    bindings?: typeof env;
  } = {},
) =>
  settledRequest(
    `http://localhost${path}`,
    {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(origin === null ? {} : { Origin: origin }),
        'cf-connecting-ip': ip,
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    bindings,
  );

const asSession = ({ cookie, userId }: Pick<Person, 'cookie' | 'userId'>) => ({
  Cookie: cookie,
  [ACCOUNT_HEADER]: userId,
});

const sessionCountOf = async (userId: string): Promise<number> => {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM session WHERE userId = ?')
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
};

describe('Cross-device QR pairing', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(PINNED_NOW_MS);
    await applyMigrations(env.DB);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('happy paths (both directions)', () => {
    it('Direction A: create -> claim -> status -> approve -> poll -> redeem gives a working Better Auth session and decrypts vault records', async () => {
      const alice = await signUpWithVault('dir-a@example.com', 'passkey');
      const approverVault = await openVault(alice.unlockKey, alice.wrappedDek);
      const record = await approverVault.encryptRecord({
        type: 'address',
        naturalKey: 'alice@posteo.de',
        revision: 1,
        plaintext: '{"password":"app-password-a"}',
      });
      expect(
        (
          await request(`/api/v1/vault/records/address/${record.id}`, {
            method: 'PUT',
            headers: asSession(alice),
            body: { ciphertext: record.ciphertext, revision: 1 },
          })
        ).status,
      ).toBe(200);

      // 1. Approver creates Direction A slot
      const createRes = await request('/api/v1/vault/pairings', { headers: asSession(alice) });
      expect(createRes.status).toBe(200);
      const { pairingId, expiresAt, expiresInMs } = CreateFromUnlockedPairingResponseSchema.parse(
        await createRes.json(),
      );
      expect(expiresAt).toBe(PINNED_NOW_MS + PAIRING_TTL_MS);
      expect(expiresInMs).toBe(PAIRING_TTL_MS);

      // Approver sees awaiting_peer
      const beforeClaimRes = await request('/api/v1/vault/pairings/status', {
        headers: asSession(alice),
        body: { pairingId },
      });
      expect(beforeClaimRes.status).toBe(200);
      expect(ApproverPairingStatusResponseSchema.parse(await beforeClaimRes.json())).toEqual({
        status: 'awaiting_peer',
        direction: 'from-unlocked',
        expiresAt,
        expiresInMs: PAIRING_TTL_MS,
      });

      // 2. New device claims slot with in-memory non-extractable X25519 key pair
      const devicePair = await generatePairingKeyPair();
      const claimRes = await request('/api/v1/pairings/claim', {
        body: { pairingId, devicePublicKey: devicePair.publicKey },
      });
      expect(claimRes.status).toBe(200);
      const { pollToken, expiresInMs: claimExpiresInMs } = ClaimPairingResponseSchema.parse(
        await claimRes.json(),
      );
      expect(claimExpiresInMs).toBe(PAIRING_TTL_MS);

      // 3. Approver polls status and sees claimed with devicePublicKey
      const statusRes = await request('/api/v1/vault/pairings/status', {
        headers: asSession(alice),
        body: { pairingId },
      });
      expect(statusRes.status).toBe(200);
      expect(ApproverPairingStatusResponseSchema.parse(await statusRes.json())).toEqual({
        status: 'claimed',
        direction: 'from-unlocked',
        devicePublicKey: devicePair.publicKey,
        expiresAt,
        expiresInMs: PAIRING_TTL_MS,
      });

      // New device polls and sees claimed
      const poll1 = await request('/api/v1/pairings/poll', { body: { pairingId, pollToken } });
      expect(poll1.status).toBe(200);
      expect(PollPairingResponseSchema.parse(await poll1.json())).toEqual({ status: 'claimed' });

      // 4. Approver rewraps DEK under pairing transfer key and approves
      const approval = await derivePairingApprovalKeys({
        direction: 'from-unlocked',
        pairingId,
        devicePublicKey: devicePair.publicKey,
      });
      const pairingWrappedDek = await rewrapDek(alice.unlockKey, approval, alice.wrappedDek);
      const approveRes = await request('/api/v1/vault/pairings/approve', {
        headers: asSession(alice),
        body: {
          pairingId,
          devicePublicKey: devicePair.publicKey,
          ephemeralPublicKey: approval.ephemeralPublicKey,
          wrappedDek: pairingWrappedDek,
          vaultMode: alice.mode,
          vaultCreatedAt: alice.vaultCreatedAt,
          vaultUnlockVersion: alice.vaultUnlockVersion,
        },
      });
      expect(approveRes.status).toBe(200);

      // New device polls and sees approved
      const poll2 = await request('/api/v1/pairings/poll', { body: { pairingId, pollToken } });
      expect(poll2.status).toBe(200);
      expect(PollPairingResponseSchema.parse(await poll2.json())).toEqual({ status: 'approved' });

      // 5. New device redeems via Better Auth plugin
      const redeemRes = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId, pollToken },
      });
      expect(redeemRes.status).toBe(200);
      const newCookie = redeemRes.headers.get('set-cookie') ?? '';
      expect(newCookie).toContain('better-auth.session_token=');

      const redeemed = RedeemPairingResponseSchema.parse(await redeemRes.json());
      expect(redeemed).toEqual({
        userId: alice.userId,
        email: alice.email,
        direction: 'from-unlocked',
        mode: 'passkey',
        vaultCreatedAt: alice.vaultCreatedAt,
        vaultUpdatedAt: alice.vaultCreatedAt,
        unlockVersion: 1,
        ephemeralPublicKey: approval.ephemeralPublicKey,
        wrappedDek: pairingWrappedDek,
      });

      // Row is consumed (single-use)
      expect(
        await env.DB.prepare('SELECT id FROM device_pairing WHERE id = ?').bind(pairingId).first(),
      ).toBeNull();

      // 6. Verify Set-Cookie passes getSession and reads vault records
      const getSessionRes = await request('/api/auth/get-session', {
        method: 'GET',
        headers: { Cookie: newCookie },
      });
      expect(getSessionRes.status).toBe(200);
      const sessionJson = await getSessionRes.json<{
        user: { id: string; email: string };
        session: { createdAt: string };
      }>();
      expect(sessionJson.user.id).toBe(alice.userId);
      expect(sessionJson.user.email).toBe(alice.email);

      const readRes = await request(`/api/v1/vault/records/address/${record.id}`, {
        method: 'GET',
        headers: { Cookie: newCookie, [ACCOUNT_HEADER]: alice.userId },
      });
      expect(readRes.status).toBe(200);
      const { ciphertext } = await readRes.json<{ ciphertext: string }>();

      // New device rewraps into fresh local key and decrypts
      const transferKey = await derivePairingDeviceKeys({
        direction: redeemed.direction,
        pairingId,
        privateKey: devicePair.privateKey,
        ephemeralPublicKey: redeemed.ephemeralPublicKey,
      });
      const localKey = await makeUnlockKey();
      const localWrappedDek = await rewrapDek(transferKey, localKey, redeemed.wrappedDek);
      const pairedVault = await openVault(localKey, localWrappedDek);
      expect(
        await pairedVault.decryptRecord({
          type: 'address',
          naturalKey: 'alice@posteo.de',
          ciphertext,
        }),
      ).toEqual({ revision: 1, plaintext: '{"password":"app-password-a"}' });
    });

    it('Direction B: anonymous create -> approver status -> approve -> redeem gives a working session and decrypts records', async () => {
      const alice = await signUpWithVault('dir-b@example.com', 'password');
      const approverVault = await openVault(alice.unlockKey, alice.wrappedDek);
      const record = await approverVault.encryptRecord({
        type: 'address',
        naturalKey: 'alice@fastmail.com',
        revision: 1,
        plaintext: '{"password":"app-password-b"}',
      });
      await request(`/api/v1/vault/records/address/${record.id}`, {
        method: 'PUT',
        headers: asSession(alice),
        body: { ciphertext: record.ciphertext, revision: 1 },
      });

      // 1. New device creates anonymous Direction B slot
      const devicePair = await generatePairingKeyPair();
      const createRes = await request('/api/v1/pairings', {
        body: { devicePublicKey: devicePair.publicKey },
      });
      expect(createRes.status).toBe(200);
      const { pairingId, pollToken, expiresAt } = CreateFromNewDevicePairingResponseSchema.parse(
        await createRes.json(),
      );

      // 2. Approver checks liveness via /status
      const statusRes = await request('/api/v1/vault/pairings/status', {
        headers: asSession(alice),
        body: { pairingId },
      });
      expect(statusRes.status).toBe(200);
      expect(ApproverPairingStatusResponseSchema.parse(await statusRes.json())).toEqual({
        status: 'claimed',
        direction: 'from-new-device',
        devicePublicKey: devicePair.publicKey,
        expiresAt,
        expiresInMs: 180_000,
      });

      // 3. Approver approves
      const approval = await derivePairingApprovalKeys({
        direction: 'from-new-device',
        pairingId,
        devicePublicKey: devicePair.publicKey,
      });
      const pairingWrappedDek = await rewrapDek(alice.unlockKey, approval, alice.wrappedDek);
      const approveRes = await request('/api/v1/vault/pairings/approve', {
        headers: asSession(alice),
        body: {
          pairingId,
          devicePublicKey: devicePair.publicKey,
          ephemeralPublicKey: approval.ephemeralPublicKey,
          wrappedDek: pairingWrappedDek,
          vaultMode: alice.mode,
          vaultCreatedAt: alice.vaultCreatedAt,
          vaultUnlockVersion: alice.vaultUnlockVersion,
        },
      });
      expect(approveRes.status).toBe(200);

      // 4. New device redeems
      const redeemRes = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId, pollToken },
      });
      expect(redeemRes.status).toBe(200);
      const newCookie = redeemRes.headers.get('set-cookie') ?? '';
      const redeemed = RedeemPairingResponseSchema.parse(await redeemRes.json());
      expect(redeemed.direction).toBe('from-new-device');
      expect(redeemed.mode).toBe('password');

      const readRes = await request(`/api/v1/vault/records/address/${record.id}`, {
        method: 'GET',
        headers: { Cookie: newCookie, [ACCOUNT_HEADER]: alice.userId },
      });
      expect(readRes.status).toBe(200);
      const { ciphertext } = await readRes.json<{ ciphertext: string }>();

      const transferKey = await derivePairingDeviceKeys({
        direction: redeemed.direction,
        pairingId,
        privateKey: devicePair.privateKey,
        ephemeralPublicKey: redeemed.ephemeralPublicKey,
      });
      const localKey = await makeUnlockKey();
      const localWrappedDek = await rewrapDek(transferKey, localKey, redeemed.wrappedDek);
      const pairedVault = await openVault(localKey, localWrappedDek);
      expect(
        await pairedVault.decryptRecord({
          type: 'address',
          naturalKey: 'alice@fastmail.com',
          ciphertext,
        }),
      ).toEqual({ revision: 1, plaintext: '{"password":"app-password-b"}' });
    });
  });

  describe('security invariants', () => {
    /** Helper: creates a Direction B slot ready for approval. */
    const createDirB = async () => {
      const devicePair = await generatePairingKeyPair();
      const res = await request('/api/v1/pairings', {
        body: { devicePublicKey: devicePair.publicKey },
      });
      expect(res.status).toBe(200);
      const created = CreateFromNewDevicePairingResponseSchema.parse(await res.json());
      return { devicePair, ...created };
    };

    /** Helper: approves a claimed slot. */
    const approveSlot = async (
      person: Person,
      {
        direction,
        pairingId,
        devicePublicKey,
      }: {
        direction: 'from-unlocked' | 'from-new-device';
        pairingId: string;
        devicePublicKey: string;
      },
    ) => {
      const approval = await derivePairingApprovalKeys({ direction, pairingId, devicePublicKey });
      const wrappedDek = await rewrapDek(person.unlockKey, approval, person.wrappedDek);
      return request('/api/v1/vault/pairings/approve', {
        headers: asSession(person),
        body: {
          pairingId,
          devicePublicKey,
          ephemeralPublicKey: approval.ephemeralPublicKey,
          wrappedDek,
          vaultMode: person.mode,
          vaultCreatedAt: person.vaultCreatedAt,
          vaultUnlockVersion: person.vaultUnlockVersion,
        },
      });
    };

    it('1. enforces 9-min freshness buffer on Dir A create (>= 23h 51m) and 5-min buffer on Dir A/B approve (>= 23h 55m)', async () => {
      const alice = await signUpWithVault('freshness@example.com');
      const dirB = await createDirB();

      // At 23h 51m old (9-min create buffer): Dir A create is refused, while Dir B approve is still allowed.
      const createBoundary = PINNED_NOW.subtract({
        seconds: 23 * 3600 + 51 * 60,
      }).toString({ fractionalSecondDigits: 3 });
      await env.DB.prepare('UPDATE session SET createdAt = ? WHERE id = ?')
        .bind(createBoundary, alice.sessionId)
        .run();

      const createAt9Min = await request('/api/v1/vault/pairings', { headers: asSession(alice) });
      expect(createAt9Min.status).toBe(403);
      expect(await createAt9Min.json()).toMatchObject({ error: { code: 'SESSION_NOT_FRESH' } });
      const dirBAt9Min = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirBAt9Min.pairingId,
            devicePublicKey: dirBAt9Min.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      // At 23h 50m old: Dir A create succeeds (leaving >= 5 min after 3m slot + 1m redeem).
      const beforeCreateBoundary = PINNED_NOW.subtract({
        seconds: 23 * 3600 + 50 * 60,
      }).toString({ fractionalSecondDigits: 3 });
      await env.DB.prepare('UPDATE session SET createdAt = ? WHERE id = ?')
        .bind(beforeCreateBoundary, alice.sessionId)
        .run();

      const createFresh = await request('/api/v1/vault/pairings', { headers: asSession(alice) });
      expect(createFresh.status).toBe(200);
      const dirA = CreateFromUnlockedPairingResponseSchema.parse(await createFresh.json());
      const deviceA = await generatePairingKeyPair();
      expect(
        (
          await request('/api/v1/pairings/claim', {
            body: { pairingId: dirA.pairingId, devicePublicKey: deviceA.publicKey },
          })
        ).status,
      ).toBe(200);

      // Age the session to exactly 23h 55m old (5-min approve buffer, hardcoded independently).
      const approveBoundary = PINNED_NOW.subtract({
        seconds: 23 * 3600 + 55 * 60,
      }).toString({ fractionalSecondDigits: 3 });
      await env.DB.prepare('UPDATE session SET createdAt = ? WHERE id = ?')
        .bind(approveBoundary, alice.sessionId)
        .run();

      const createStale = await request('/api/v1/vault/pairings', { headers: asSession(alice) });
      expect(createStale.status).toBe(403);
      expect(await createStale.json()).toMatchObject({ error: { code: 'SESSION_NOT_FRESH' } });

      const approveA = await approveSlot(alice, {
        direction: 'from-unlocked',
        pairingId: dirA.pairingId,
        devicePublicKey: deviceA.publicKey,
      });
      expect(approveA.status).toBe(403);
      expect(await approveA.json()).toMatchObject({ error: { code: 'SESSION_NOT_FRESH' } });

      const approveB = await approveSlot(alice, {
        direction: 'from-new-device',
        pairingId: dirB.pairingId,
        devicePublicKey: dirB.devicePair.publicKey,
      });
      expect(approveB.status).toBe(403);
      expect(await approveB.json()).toMatchObject({ error: { code: 'SESSION_NOT_FRESH' } });
    });

    it('2. redeemed session inherits approver createdAt and cannot daisy-chain freshness', async () => {
      const alice = await signUpWithVault('inherit@example.com');
      // Age approver session to 20 hours old (still fresh for pairing, 4h left)
      const twentyHoursAgo = PINNED_NOW.subtract({ hours: 20 }).toString({
        fractionalSecondDigits: 3,
      });
      await env.DB.prepare('UPDATE session SET createdAt = ? WHERE id = ?')
        .bind(twentyHoursAgo, alice.sessionId)
        .run();

      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      const redeemRes = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
      });
      expect(redeemRes.status).toBe(200);
      const pairedCookie = redeemRes.headers.get('set-cookie') ?? '';

      // Check D1 directly AND get-session response
      const token = decodeURIComponent(pairedCookie).match(/session_token=([^.;]+)/)?.[1];
      const storedSession = await env.DB.prepare('SELECT createdAt FROM session WHERE token = ?')
        .bind(token ?? '')
        .first<{ createdAt: string }>();
      expect(storedSession?.createdAt).toBe(twentyHoursAgo);

      const getSessionRes = await request('/api/auth/get-session', {
        method: 'GET',
        headers: { Cookie: pairedCookie },
      });
      const sessionBody = await getSessionRes.json<{ session: { createdAt: string } }>();
      expect(sessionBody.session.createdAt).toBe(twentyHoursAgo);

      // Advance clock by 4 hours -> paired session is now 24h old (stale), even though it was redeemed 4h ago!
      vi.setSystemTime(PINNED_NOW.add({ hours: 4 }).epochMilliseconds);
      const daisyChain = await request('/api/v1/vault/pairings', {
        headers: { Cookie: pairedCookie, [ACCOUNT_HEADER]: alice.userId },
      });
      expect(daisyChain.status).toBe(403);
      expect(await daisyChain.json()).toMatchObject({ error: { code: 'SESSION_NOT_FRESH' } });
    });

    it('3. refuses wrong or missing Yozz-Account header on all authenticated pairing routes', async () => {
      const alice = await signUpWithVault('acct-a@example.com');
      const bob = await signUpWithVault('acct-b@example.com');
      const dirB = await createDirB();

      for (const account of [bob.userId, undefined]) {
        const headers = {
          Cookie: alice.cookie,
          ...(account === undefined ? {} : { [ACCOUNT_HEADER]: account }),
        };
        for (const [path, body] of [
          ['/api/v1/vault/pairings', undefined],
          ['/api/v1/vault/pairings/status', { pairingId: dirB.pairingId }],
          ['/api/v1/vault/pairings/reject', { pairingId: dirB.pairingId }],
          ['/api/v1/vault/pairings/cancel', { pairingId: dirB.pairingId }],
          [
            '/api/v1/vault/pairings/approve',
            {
              pairingId: dirB.pairingId,
              devicePublicKey: dirB.devicePair.publicKey,
              ephemeralPublicKey: dirB.devicePair.publicKey,
              wrappedDek: 'd3JhcA==',
              vaultMode: 'passkey',
              vaultCreatedAt: VAULT_CREATED_AT,
              vaultUnlockVersion: 1,
            },
          ],
        ] as const) {
          const res = await request(path, { headers, body });
          expect(res.status, `${path} account=${String(account)}`).toBe(403);
          expect(await res.json()).toMatchObject({ error: { code: 'ACCOUNT_MISMATCH' } });
        }
      }
    });

    it('4. refuses wrong or missing Origin on all pairing routes AND on /api/auth/device-pairing/redeem (without cookie)', async () => {
      const alice = await signUpWithVault('origin@example.com');
      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      for (const badOrigin of ['https://evil.example', 'https://yozz.app', null]) {
        expect(
          (
            await request('/api/v1/vault/pairings', {
              headers: asSession(alice),
              origin: badOrigin,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await request('/api/v1/pairings', {
              body: { devicePublicKey: dirB.devicePair.publicKey },
              origin: badOrigin,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await request('/api/v1/pairings/claim', {
              body: { pairingId: dirB.pairingId, devicePublicKey: dirB.devicePair.publicKey },
              origin: badOrigin,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await request('/api/v1/pairings/poll', {
              body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
              origin: badOrigin,
            })
          ).status,
        ).toBe(403);
        // Critical: cookie-less redeem must still reject wrong/missing Origin with 403!
        const redeemBad = await request('/api/auth/device-pairing/redeem', {
          body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
          origin: badOrigin,
        });
        expect(redeemBad.status, `redeem origin=${String(badOrigin)}`).toBe(403);
      }

      // Slot is still intact and redeemable from the legitimate origin
      const redeemOk = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
      });
      expect(redeemOk.status).toBe(200);
    });

    it('5. binds Direction A slot strictly to creator user AND creator session', async () => {
      const alice1 = await signUpWithVault('bind-alice@example.com');
      // Second session of the SAME user
      const alice2Auth = await signInMagicLink('bind-alice@example.com');
      const alice2: Person = {
        ...alice1,
        cookie: alice2Auth.cookie,
        sessionId: alice2Auth.sessionId,
      };
      const bob = await signUpWithVault('bind-bob@example.com');

      const created = CreateFromUnlockedPairingResponseSchema.parse(
        await (await request('/api/v1/vault/pairings', { headers: asSession(alice1) })).json(),
      );
      const device = await generatePairingKeyPair();
      expect(
        (
          await request('/api/v1/pairings/claim', {
            body: { pairingId: created.pairingId, devicePublicKey: device.publicKey },
          })
        ).status,
      ).toBe(200);

      for (const intruder of [alice2, bob]) {
        expect(
          (
            await request('/api/v1/vault/pairings/status', {
              headers: asSession(intruder),
              body: { pairingId: created.pairingId },
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await approveSlot(intruder, {
              direction: 'from-unlocked',
              pairingId: created.pairingId,
              devicePublicKey: device.publicKey,
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await request('/api/v1/vault/pairings/reject', {
              headers: asSession(intruder),
              body: { pairingId: created.pairingId },
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await request('/api/v1/vault/pairings/cancel', {
              headers: asSession(intruder),
              body: { pairingId: created.pairingId },
            })
          ).status,
        ).toBe(404);
      }

      // Original creator session can still see and approve it
      expect(
        (
          await approveSlot(alice1, {
            direction: 'from-unlocked',
            pairingId: created.pairingId,
            devicePublicKey: device.publicKey,
          })
        ).status,
      ).toBe(200);
    });

    it('6. refuses a second claimant on a Direction A slot', async () => {
      const alice = await signUpWithVault('claim-once@example.com');
      const created = CreateFromUnlockedPairingResponseSchema.parse(
        await (await request('/api/v1/vault/pairings', { headers: asSession(alice) })).json(),
      );
      const firstDevice = await generatePairingKeyPair();
      const secondDevice = await generatePairingKeyPair();

      expect(
        (
          await request('/api/v1/pairings/claim', {
            body: { pairingId: created.pairingId, devicePublicKey: firstDevice.publicKey },
          })
        ).status,
      ).toBe(200);

      const second = await request('/api/v1/pairings/claim', {
        body: { pairingId: created.pairingId, devicePublicKey: secondDevice.publicKey },
      });
      expect(second.status).toBe(404);

      const status = ApproverPairingStatusResponseSchema.parse(
        await (
          await request('/api/v1/vault/pairings/status', {
            headers: asSession(alice),
            body: { pairingId: created.pairingId },
          })
        ).json(),
      );
      expect(status).toMatchObject({ status: 'claimed', devicePublicKey: firstDevice.publicKey });
    });

    it('7 & 8. refuses wrong pollToken on /poll and /redeem, and refuses replay of /redeem', async () => {
      const alice = await signUpWithVault('token-replay@example.com');
      const dirB = await createDirB();
      const wrongToken = `${'B'.repeat(42)}A`;

      expect(
        (
          await request('/api/v1/pairings/poll', {
            body: { pairingId: dirB.pairingId, pollToken: wrongToken },
          })
        ).status,
      ).toBe(404);

      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirB.pairingId, pollToken: wrongToken },
          })
        ).status,
      ).toBe(404);
      expect(await sessionCountOf(alice.userId)).toBe(1);

      // First redeem succeeds
      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
          })
        ).status,
      ).toBe(200);
      expect(await sessionCountOf(alice.userId)).toBe(2);

      // Replay fails and creates no session
      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
          })
        ).status,
      ).toBe(404);
      expect(await sessionCountOf(alice.userId)).toBe(2);
    });

    it('9. refuses expired slots on /claim, /approve, /poll, and post-approval /redeem', async () => {
      const alice = await signUpWithVault('expiry@example.com');
      const dirA = CreateFromUnlockedPairingResponseSchema.parse(
        await (await request('/api/v1/vault/pairings', { headers: asSession(alice) })).json(),
      );
      const dirB = await createDirB();
      const dirBApproved = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirBApproved.pairingId,
            devicePublicKey: dirBApproved.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      // After 60s redeem window expires, approved slot cannot be polled or redeemed
      vi.setSystemTime(PINNED_NOW_MS + PAIRING_REDEEM_TTL_MS);
      expect(
        (
          await request('/api/v1/pairings/poll', {
            body: { pairingId: dirBApproved.pairingId, pollToken: dirBApproved.pollToken },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirBApproved.pairingId, pollToken: dirBApproved.pollToken },
          })
        ).status,
      ).toBe(404);

      // After 3m slot TTL expires, unapproved slots cannot be claimed, approved, or polled
      vi.setSystemTime(PINNED_NOW_MS + PAIRING_TTL_MS);
      const lateDevice = await generatePairingKeyPair();
      expect(
        (
          await request('/api/v1/pairings/claim', {
            body: { pairingId: dirA.pairingId, devicePublicKey: lateDevice.publicKey },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await request('/api/v1/pairings/poll', {
            body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
          })
        ).status,
      ).toBe(404);
    });

    it('10. refuses approving with a mismatched devicePublicKey', async () => {
      const alice = await signUpWithVault('mismatch-key@example.com');
      const dirB = await createDirB();
      const otherPair = await generatePairingKeyPair();

      const res = await approveSlot(alice, {
        direction: 'from-new-device',
        pairingId: dirB.pairingId,
        devicePublicKey: otherPair.publicKey,
      });
      expect(res.status).toBe(404);
    });

    it('11a. revocation race: approver session deleted between approve and redeem blocks redeem with zero orphan sessions', async () => {
      const alice = await signUpWithVault('race-signout@example.com');
      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      // Approver session disappears before redeem
      await env.DB.prepare('DELETE FROM session WHERE id = ?').bind(alice.sessionId).run();
      expect(await sessionCountOf(alice.userId)).toBe(0);

      const redeemRes = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
      });
      expect(redeemRes.status).toBe(404);
      expect(await sessionCountOf(alice.userId)).toBe(0);
    });

    it('11b. revocation race: atomic commit cleans up provisional session when approver session vanishes mid-redeem', async () => {
      const alice = await signUpWithVault('race-mid-redeem@example.com');
      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      // Proxy D1 so right before the atomic batch executes, the approver session is deleted
      let didDeleteApprover = false;
      const racingDb = new Proxy(env.DB, {
        get: (target, prop) => {
          if (prop === 'batch') {
            return async (statements: D1PreparedStatement[]) => {
              if (!didDeleteApprover) {
                didDeleteApprover = true;
                await target
                  .prepare('DELETE FROM session WHERE id = ?')
                  .bind(alice.sessionId)
                  .run();
              }
              return target.batch(statements);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const redeemRes = await settledRequest(
        'http://localhost/api/auth/device-pairing/redeem',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: ORIGIN,
            'cf-connecting-ip': uniqueIp(),
          },
          body: JSON.stringify({ pairingId: dirB.pairingId, pollToken: dirB.pollToken }),
        },
        { ...env, DB: racingDb },
      );
      expect(redeemRes.status).toBe(404);
      expect(didDeleteApprover).toBe(true);
      // Both the approver session (deleted) AND the provisional session (rolled back) are gone!
      expect(await sessionCountOf(alice.userId)).toBe(0);
    });

    it('11c. revocation race: password change between approve and redeem deletes pairing and blocks redeem', async () => {
      const alice = await signUpWithVault('race-pw@example.com', 'password');
      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      const changeRes = await request('/api/v1/vault/unlock/password', {
        method: 'PUT',
        headers: asSession(alice),
        body: {
          currentAuthValue: authValueOf(1),
          newAuthValue: authValueOf(2),
          wrappedDek: alice.wrappedDek,
        },
      });
      expect(changeRes.status).toBe(200);
      expect(
        await env.DB.prepare('SELECT id FROM device_pairing WHERE id = ?')
          .bind(dirB.pairingId)
          .first(),
      ).toBeNull();

      const redeemRes = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
      });
      expect(redeemRes.status).toBe(404);
      expect(await sessionCountOf(alice.userId)).toBe(1);
    });

    it('11d. revocation race: passkey removal between approve and redeem deletes pairing and blocks redeem', async () => {
      const alice = await signUpWithVault('race-pk@example.com', 'passkey');
      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      const removeRes = await request(`/api/v1/vault/unlock/passkey/cred-${alice.userId}-1`, {
        method: 'DELETE',
        headers: asSession(alice),
      });
      expect(removeRes.status).toBe(200);
      expect(
        await env.DB.prepare('SELECT id FROM device_pairing WHERE id = ?')
          .bind(dirB.pairingId)
          .first(),
      ).toBeNull();

      const redeemRes = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
      });
      expect(redeemRes.status).toBe(404);
      expect(await sessionCountOf(alice.userId)).toBe(1);
    });

    it('11e. revocation race: vault reset between approve and redeem deletes pairing and blocks redeem', async () => {
      const alice = await signUpWithVault('race-reset@example.com', 'passkey');
      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      const resetRes = await request('/api/v1/vault', {
        method: 'DELETE',
        headers: asSession(alice),
      });
      expect(resetRes.status).toBe(200);
      expect(
        await env.DB.prepare('SELECT id FROM device_pairing WHERE id = ?')
          .bind(dirB.pairingId)
          .first(),
      ).toBeNull();

      const redeemRes = await request('/api/auth/device-pairing/redeem', {
        body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
      });
      expect(redeemRes.status).toBe(404);
      expect(await sessionCountOf(alice.userId)).toBe(1);
    });

    it('11f. mode switches delete pending pairings, while adding another passkey in passkey mode keeps them', async () => {
      // Passkey -> password mode switch deletes pending pairings
      const pkUser = await signUpWithVault('switch-to-pw@example.com', 'passkey');
      const dirB1 = await createDirB();
      expect(
        (
          await approveSlot(pkUser, {
            direction: 'from-new-device',
            pairingId: dirB1.pairingId,
            devicePublicKey: dirB1.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await request('/api/v1/vault/unlock', {
            method: 'PUT',
            headers: asSession(pkUser),
            body: {
              mode: 'password',
              isNewVault: false,
              wrappedDek: pkUser.wrappedDek,
              authValue: authValueOf(3),
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirB1.pairingId, pollToken: dirB1.pollToken },
          })
        ).status,
      ).toBe(404);

      // Password -> passkey mode switch deletes pending pairings
      const pwUser = await signUpWithVault('switch-to-pk@example.com', 'password');
      await env.DB.prepare(
        `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
         VALUES ('pk-new', 'New', 'pub', ?, 'cred-new', 0, 'platform', 1, 1000)`,
      )
        .bind(pwUser.userId)
        .run();
      const dirB2 = await createDirB();
      expect(
        (
          await approveSlot(pwUser, {
            direction: 'from-new-device',
            pairingId: dirB2.pairingId,
            devicePublicKey: dirB2.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      expect(
        (
          await request('/api/v1/vault/unlock', {
            method: 'PUT',
            headers: asSession(pwUser),
            body: {
              mode: 'passkey',
              isNewVault: false,
              credentialId: 'cred-new',
              wrappedDek: pwUser.wrappedDek,
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirB2.pairingId, pollToken: dirB2.pollToken },
          })
        ).status,
      ).toBe(404);

      // Adding a passkey when already in passkey mode keeps pending pairings
      await env.DB.prepare(
        `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
         VALUES ('pk-extra', 'Extra', 'pub', ?, 'cred-extra', 0, 'platform', 1, 1000)`,
      )
        .bind(pwUser.userId)
        .run();
      const dirB3 = await createDirB();
      expect(
        (
          await approveSlot(
            { ...pwUser, mode: 'passkey', vaultUnlockVersion: pwUser.vaultUnlockVersion + 1 },
            {
              direction: 'from-new-device',
              pairingId: dirB3.pairingId,
              devicePublicKey: dirB3.devicePair.publicKey,
            },
          )
        ).status,
      ).toBe(200);

      expect(
        (
          await request('/api/v1/vault/unlock', {
            method: 'PUT',
            headers: asSession(pwUser),
            body: {
              mode: 'passkey',
              isNewVault: false,
              credentialId: 'cred-extra',
              wrappedDek: pwUser.wrappedDek,
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirB3.pairingId, pollToken: dirB3.pollToken },
          })
        ).status,
      ).toBe(200);
    });

    it('13. spends the right rate-limit binding with the right key at each of the five call sites, and refuses with 429 without creating a slot', async () => {
      const alice = await signUpWithVault('rate-limited@example.com', 'passkey');
      const device = await generatePairingKeyPair();
      const pairingKeys: string[] = [];
      const pollKeys: string[] = [];
      const recording = (keys: string[]): RateLimit => ({
        limit: async ({ key }) => {
          keys.push(key);
          return { success: true };
        },
      });
      const refusing: RateLimit = { limit: async () => ({ success: false }) };
      const recordingBindings = {
        ...env,
        PAIRING_RATE_LIMIT: recording(pairingKeys),
        PAIRING_POLL_RATE_LIMIT: recording(pollKeys),
      };

      const created = CreateFromUnlockedPairingResponseSchema.parse(
        await (
          await request('/api/v1/vault/pairings', {
            headers: asSession(alice),
            bindings: recordingBindings,
          })
        ).json(),
      );
      // Two interface IDs of one /64 must land in one bucket.
      for (const ip of ['2001:db8:abcd:1234::1', '2001:db8:abcd:1234::ffff']) {
        const res = await request('/api/v1/pairings', {
          body: { devicePublicKey: device.publicKey },
          ip,
          bindings: recordingBindings,
        });
        expect(res.status).toBe(200);
      }
      const claimed = ClaimPairingResponseSchema.parse(
        await (
          await request('/api/v1/pairings/claim', {
            body: { pairingId: created.pairingId, devicePublicKey: device.publicKey },
            ip: '198.51.100.10',
            bindings: recordingBindings,
          })
        ).json(),
      );
      const polled = await request('/api/v1/pairings/poll', {
        body: { pairingId: created.pairingId, pollToken: claimed.pollToken },
        ip: '198.51.100.11',
        bindings: recordingBindings,
      });
      expect(polled.status).toBe(200);
      // The slot is claimed, not approved, so the redeem is refused after it has spent its limit.
      await request('/api/auth/device-pairing/redeem', {
        body: { pairingId: created.pairingId, pollToken: claimed.pollToken },
        ip: '198.51.100.12',
        bindings: recordingBindings,
      });

      expect(pairingKeys).toEqual([
        `user:${alice.userId}`,
        'ip:2001:0db8:abcd:1234::/64',
        'ip:2001:0db8:abcd:1234::/64',
        'ip:198.51.100.10',
        'ip:198.51.100.12',
      ]);
      expect(pollKeys).toEqual(['poll:198.51.100.11']);

      const slotsBefore = await env.DB.prepare('SELECT COUNT(*) AS n FROM device_pairing').first();
      const refusingBindings = {
        ...env,
        PAIRING_RATE_LIMIT: refusing,
        PAIRING_POLL_RATE_LIMIT: refusing,
      };
      const slot = { pairingId: created.pairingId, pollToken: claimed.pollToken };
      for (const [path, init, expectedBody] of [
        [
          '/api/v1/vault/pairings',
          { headers: asSession(alice) },
          { error: { code: 'RATE_LIMITED' } },
        ],
        [
          '/api/v1/pairings',
          { body: { devicePublicKey: device.publicKey } },
          { error: { code: 'RATE_LIMITED' } },
        ],
        [
          '/api/v1/pairings/claim',
          { body: { pairingId: slot.pairingId, devicePublicKey: device.publicKey } },
          { error: { code: 'RATE_LIMITED' } },
        ],
        ['/api/v1/pairings/poll', { body: slot }, { error: { code: 'RATE_LIMITED' } }],
        ['/api/auth/device-pairing/redeem', { body: slot }, { code: 'RATE_LIMITED' }],
      ] as const) {
        const res = await request(path, { ...init, bindings: refusingBindings });
        expect(res.status, path).toBe(429);
        expect(await res.json(), path).toMatchObject(expectedBody);
      }
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM device_pairing').first()).toEqual(
        slotsBefore,
      );
    });

    it('14. GET /api/v1/vault/unlock keeps strict v1 shape and returns createdAt under ?v=2', async () => {
      const passkeyUser = await signUpWithVault('v2-pk@example.com', 'passkey');
      const passwordUser = await signUpWithVault('v2-pw@example.com', 'password');

      const v1Pk = await request('/api/v1/vault/unlock', {
        method: 'GET',
        headers: asSession(passkeyUser),
      });
      expect(v1Pk.status).toBe(200);
      const v1PkJson = await v1Pk.json();
      expect(UnlockStatusResponseSchema.parse(v1PkJson)).not.toHaveProperty('createdAt');

      const v2Pk = await request('/api/v1/vault/unlock?v=2', {
        method: 'GET',
        headers: asSession(passkeyUser),
      });
      expect(v2Pk.status).toBe(200);
      expect(UnlockStatusV2ResponseSchema.parse(await v2Pk.json())).toMatchObject({
        mode: 'passkey',
        createdAt: VAULT_CREATED_AT,
        unlockVersion: 1,
      });

      const v1Pw = await request('/api/v1/vault/unlock', {
        method: 'GET',
        headers: asSession(passwordUser),
      });
      expect(v1Pw.status).toBe(200);
      expect(UnlockStatusResponseSchema.parse(await v1Pw.json())).not.toHaveProperty('createdAt');

      const v2Pw = await request('/api/v1/vault/unlock?v=2', {
        method: 'GET',
        headers: asSession(passwordUser),
      });
      expect(v2Pw.status).toBe(200);
      expect(UnlockStatusV2ResponseSchema.parse(await v2Pw.json())).toMatchObject({
        mode: 'password',
        createdAt: VAULT_CREATED_AT,
        updatedAt: VAULT_CREATED_AT,
        unlockVersion: 1,
      });

      const badV = await request('/api/v1/vault/unlock?v=99', {
        method: 'GET',
        headers: asSession(passkeyUser),
      });
      expect(badV.status).toBe(400);
    });

    it('reject, cancel, and bounded expired cleanup behave as specified', async () => {
      const alice = await signUpWithVault('reject-cancel@example.com');

      // Cancel Direction A removes row
      const dirA = CreateFromUnlockedPairingResponseSchema.parse(
        await (await request('/api/v1/vault/pairings', { headers: asSession(alice) })).json(),
      );
      expect(
        (
          await request('/api/v1/vault/pairings/cancel', {
            headers: asSession(alice),
            body: { pairingId: dirA.pairingId },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request('/api/v1/vault/pairings/status', {
            headers: asSession(alice),
            body: { pairingId: dirA.pairingId },
          })
        ).status,
      ).toBe(404);

      // Reject Direction B notifies new device via poll and refuses redeem
      const dirB = await createDirB();
      expect(
        (
          await request('/api/v1/vault/pairings/reject', {
            headers: asSession(alice),
            body: { pairingId: dirB.pairingId },
          })
        ).status,
      ).toBe(200);
      expect(
        PollPairingResponseSchema.parse(
          await (
            await request('/api/v1/pairings/poll', {
              body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
            })
          ).json(),
        ),
      ).toEqual({ status: 'rejected' });
      expect(
        (
          await request('/api/auth/device-pairing/redeem', {
            body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
          })
        ).status,
      ).toBe(404);

      // Opportunistic bounded cleanup deletes expired rows via `cleanup_at` index (55 -> 50 deleted, 5 left)
      const expiredStatements = Array.from({ length: 55 }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO device_pairing (id, direction, status, device_public_key, poll_token_hash, created_at, expires_at, cleanup_at)
           VALUES (?, 'from-new-device', 'claimed', 'pub', 'hash', ?, ?, ?)`,
        ).bind(`expired-${i}`, PINNED_NOW_MS - 500_000, PINNED_NOW_MS - 1, PINNED_NOW_MS - 1),
      );
      await env.DB.batch(expiredStatements);
      await createDirB();
      const remainingExpired = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM device_pairing WHERE id LIKE 'expired-%'",
      ).first<{ n: number }>();
      expect(remainingExpired?.n).toBe(5);
    });

    it('15. unlock_version increments on removePasskey and mode switches, never on addPasskey', async () => {
      const alice = await signUpWithVault('uv@example.com', 'passkey');

      // Adding a 3rd passkey keeps unlock_version = 1
      await env.DB.prepare(
        `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
         VALUES ('pk-uv-3', 'Key 3', 'pub', ?, 'cred-uv-3', 0, 'platform', 1, 1000)`,
      )
        .bind(alice.userId)
        .run();
      const addRes = await request('/api/v1/vault/unlock', {
        method: 'PUT',
        headers: asSession(alice),
        body: {
          mode: 'passkey',
          isNewVault: false,
          intent: 'add',
          expectedVaultCreatedAt: alice.vaultCreatedAt,
          credentialId: 'cred-uv-3',
          wrappedDek: alice.wrappedDek,
        },
      });
      expect(addRes.status).toBe(200);
      expect(await addRes.json()).toMatchObject({ ok: true, unlockVersion: 1 });

      // Removing a passkey increments unlock_version to 2 and returns it to the caller
      const removeRes = await request(`/api/v1/vault/unlock/passkey/cred-${alice.userId}-1`, {
        method: 'DELETE',
        headers: asSession(alice),
      });
      expect(removeRes.status).toBe(200);
      expect(await removeRes.json()).toEqual({ ok: true, unlockVersion: 2 });

      // Switching passkey -> password increments unlock_version to 3
      const toPwRes = await request('/api/v1/vault/unlock', {
        method: 'PUT',
        headers: asSession(alice),
        body: {
          mode: 'password',
          isNewVault: false,
          wrappedDek: alice.wrappedDek,
          authValue: authValueOf(7),
        },
      });
      expect(toPwRes.status).toBe(200);
      expect(await toPwRes.json()).toMatchObject({ ok: true, unlockVersion: 3 });

      // Switching password -> passkey increments unlock_version to 4 (blocks passkey->pw->passkey revival)
      await env.DB.prepare(
        `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
         VALUES ('pk-uv-4', 'Key 4', 'pub', ?, 'cred-uv-4', 0, 'platform', 1, 1000)`,
      )
        .bind(alice.userId)
        .run();
      const toPkRes = await request('/api/v1/vault/unlock', {
        method: 'PUT',
        headers: asSession(alice),
        body: {
          mode: 'passkey',
          isNewVault: false,
          intent: 'switch-to-passkey',
          expectedVaultCreatedAt: alice.vaultCreatedAt,
          credentialId: 'cred-uv-4',
          wrappedDek: alice.wrappedDek,
        },
      });
      expect(toPkRes.status).toBe(200);
      expect(await toPkRes.json()).toMatchObject({ ok: true, unlockVersion: 4 });
    });

    it('16. finalizePasskeyUnlock intent:add rejects reset/re-enrolled vault and password-mode vault (409)', async () => {
      // Case A: vault was reset and re-enrolled with a new created_at
      const alice = await signUpWithVault('intent-reset@example.com', 'passkey');
      const oldCreatedAt = alice.vaultCreatedAt;
      await env.DB.prepare('UPDATE vault_account SET created_at = ? WHERE user_id = ?')
        .bind(oldCreatedAt + 9999, alice.userId)
        .run();
      await env.DB.prepare(
        `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
         VALUES ('pk-stale-gen', 'Stale', 'pub', ?, 'cred-stale-gen', 0, 'platform', 1, 1000)`,
      )
        .bind(alice.userId)
        .run();
      const staleGenRes = await request('/api/v1/vault/unlock', {
        method: 'PUT',
        headers: asSession(alice),
        body: {
          mode: 'passkey',
          isNewVault: false,
          intent: 'add',
          expectedVaultCreatedAt: oldCreatedAt,
          credentialId: 'cred-stale-gen',
          wrappedDek: alice.wrappedDek,
        },
      });
      expect(staleGenRes.status).toBe(409);
      expect(
        await env.DB.prepare('SELECT passkey_id FROM vault_passkey_wrap WHERE passkey_id = ?')
          .bind('pk-stale-gen')
          .first(),
      ).toBeNull();
      // Provisional passkey row is also discarded on 409 so no orphan stays behind.
      expect(
        await env.DB.prepare('SELECT id FROM passkey WHERE id = ?').bind('pk-stale-gen').first(),
      ).toBeNull();

      // Case B: vault was switched to password mode before Save passkey ran
      const bob = await signUpWithVault('intent-mode@example.com', 'password');
      await env.DB.prepare(
        `INSERT INTO passkey (id, name, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt)
         VALUES ('pk-wrong-mode', 'Wrong', 'pub', ?, 'cred-wrong-mode', 0, 'platform', 1, 1000)`,
      )
        .bind(bob.userId)
        .run();
      const wrongModeRes = await request('/api/v1/vault/unlock', {
        method: 'PUT',
        headers: asSession(bob),
        body: {
          mode: 'passkey',
          isNewVault: false,
          intent: 'add',
          expectedVaultCreatedAt: bob.vaultCreatedAt,
          credentialId: 'cred-wrong-mode',
          wrappedDek: bob.wrappedDek,
        },
      });
      expect(wrongModeRes.status).toBe(409);
      expect(
        await env.DB.prepare('SELECT id FROM passkey WHERE id = ?').bind('pk-wrong-mode').first(),
      ).toBeNull();
      // Password mode and credential row remain completely untouched!
      const bobVault = await env.DB.prepare(
        'SELECT unlock_mode FROM vault_account WHERE user_id = ?',
      )
        .bind(bob.userId)
        .first<{ unlock_mode: string }>();
      expect(bobVault?.unlock_mode).toBe('password');
      expect(
        await env.DB.prepare(
          "SELECT id FROM account WHERE userId = ? AND providerId = 'credential'",
        )
          .bind(bob.userId)
          .first(),
      ).not.toBeNull();
    });

    it('17. cleans up provisional session if commitPairingRedemption throws a D1 error', async () => {
      const alice = await signUpWithVault('throw-cleanup@example.com', 'passkey');
      const dirB = await createDirB();
      expect(
        (
          await approveSlot(alice, {
            direction: 'from-new-device',
            pairingId: dirB.pairingId,
            devicePublicKey: dirB.devicePair.publicKey,
          })
        ).status,
      ).toBe(200);

      let threw = false;
      vi.spyOn(env.DB, 'batch').mockImplementationOnce(async () => {
        threw = true;
        throw new Error('simulated transient D1 error');
      });
      try {
        const res = await request('/api/auth/device-pairing/redeem', {
          body: { pairingId: dirB.pairingId, pollToken: dirB.pollToken },
        });
        expect(res.status).toBe(500);
        expect(threw).toBe(true);
        // Only the original approver session remains; provisional session was deleted in catch!
        expect(await sessionCountOf(alice.userId)).toBe(1);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});
