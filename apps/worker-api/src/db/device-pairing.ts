import type {
  ApproverPairingStatusResponse,
  PairingDirection,
  UnlockMode,
} from '@yozz.app/vault-contract';

const CLEANUP_BATCH_LIMIT = 50;

/** Uses the `device_pairing_cleanup_at` index (`cleanup_at` = `expires_at`, updated to `redeem_expires_at` on approve). */
const cleanupExpiredStatement = (db: D1Database, now: number): D1PreparedStatement =>
  db
    .prepare(
      `DELETE FROM device_pairing
       WHERE id IN (
         SELECT id FROM device_pairing
         WHERE cleanup_at <= ?
         LIMIT ${CLEANUP_BATCH_LIMIT}
       )`,
    )
    .bind(now);

export const activeSessionExists = async (
  db: D1Database,
  {
    sessionId,
    userId,
    nowIso,
  }: { readonly sessionId: string; readonly userId: string; readonly nowIso: string },
): Promise<boolean> =>
  (await db
    .prepare('SELECT 1 AS found FROM session WHERE id = ? AND userId = ? AND expiresAt > ?')
    .bind(sessionId, userId, nowIso)
    .first()) !== null;

/** Direction A slot creation, guarded by an active session and existing vault, with bounded expired cleanup. */
export const createFromUnlockedPairing = async (
  db: D1Database,
  {
    id,
    userId,
    sessionId,
    now,
    nowIso,
    expiresAt,
  }: {
    readonly id: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly now: number;
    readonly nowIso: string;
    readonly expiresAt: number;
  },
): Promise<boolean> => {
  const results = await db.batch([
    cleanupExpiredStatement(db, now),
    db
      .prepare(
        `INSERT INTO device_pairing (
           id, direction, status, user_id, approver_session_id, created_at, expires_at, cleanup_at
         )
         SELECT ?, 'from-unlocked', 'awaiting_peer', ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM session WHERE id = ? AND userId = ? AND expiresAt > ?)
           AND EXISTS (SELECT 1 FROM vault_account WHERE user_id = ?)`,
      )
      .bind(id, userId, sessionId, now, expiresAt, expiresAt, sessionId, userId, nowIso, userId),
  ]);
  return results[1]?.meta.changes === 1;
};

/** Direction B anonymous slot creation with bounded expired cleanup. */
export const createFromNewDevicePairing = async (
  db: D1Database,
  {
    id,
    devicePublicKey,
    pollTokenHash,
    now,
    expiresAt,
  }: {
    readonly id: string;
    readonly devicePublicKey: string;
    readonly pollTokenHash: string;
    readonly now: number;
    readonly expiresAt: number;
  },
): Promise<void> => {
  await db.batch([
    cleanupExpiredStatement(db, now),
    db
      .prepare(
        `INSERT INTO device_pairing (
           id, direction, status, device_public_key, poll_token_hash, created_at, expires_at, cleanup_at
         )
         VALUES (?, 'from-new-device', 'claimed', ?, ?, ?, ?, ?)`,
      )
      .bind(id, devicePublicKey, pollTokenHash, now, expiresAt, expiresAt),
  ]);
};

/** Atomic single-winner claim of an active Direction A slot. */
export const claimFromUnlockedPairing = async (
  db: D1Database,
  {
    id,
    devicePublicKey,
    pollTokenHash,
    now,
  }: {
    readonly id: string;
    readonly devicePublicKey: string;
    readonly pollTokenHash: string;
    readonly now: number;
  },
): Promise<{ readonly expiresAt: number } | null> => {
  const row = await db
    .prepare(
      `UPDATE device_pairing
       SET status = 'claimed',
           device_public_key = ?,
           poll_token_hash = ?
       WHERE id = ?
         AND direction = 'from-unlocked'
         AND status = 'awaiting_peer'
         AND expires_at > ?
       RETURNING expires_at`,
    )
    .bind(devicePublicKey, pollTokenHash, id, now)
    .first<{ expires_at: number }>();
  return row === null ? null : { expiresAt: row.expires_at };
};

type PairingStatusRow = {
  readonly direction: PairingDirection;
  readonly status: 'awaiting_peer' | 'claimed' | 'approved' | 'rejected';
  readonly user_id: string | null;
  readonly approver_session_id: string | null;
  readonly device_public_key: string | null;
  readonly expires_at: number;
  readonly redeem_expires_at: number | null;
};

/** Approver view of a slot: Direction A is strictly bound to its creator's user & session; Direction B is visible while claimed for liveness check. */
export const getPairingForApprover = async (
  db: D1Database,
  {
    id,
    userId,
    sessionId,
    now,
  }: {
    readonly id: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly now: number;
  },
): Promise<ApproverPairingStatusResponse | null> => {
  const row = await db
    .prepare(
      `SELECT direction, status, user_id, approver_session_id, device_public_key, expires_at, redeem_expires_at
       FROM device_pairing
       WHERE id = ?`,
    )
    .bind(id)
    .first<PairingStatusRow>();
  if (row === null) return null;

  const isExpired =
    row.status === 'approved'
      ? row.redeem_expires_at === null || row.redeem_expires_at <= now
      : row.expires_at <= now;
  if (isExpired) return null;

  const expiresInMs = Math.max(
    0,
    (row.status === 'approved' ? (row.redeem_expires_at ?? row.expires_at) : row.expires_at) - now,
  );

  if (row.direction === 'from-unlocked') {
    if (row.user_id !== userId || row.approver_session_id !== sessionId) return null;
    if (row.status === 'awaiting_peer') {
      return {
        status: 'awaiting_peer',
        direction: 'from-unlocked',
        expiresAt: row.expires_at,
        expiresInMs,
      };
    }
    if (row.status === 'claimed') {
      if (row.device_public_key === null) return null;
      return {
        status: 'claimed',
        direction: 'from-unlocked',
        devicePublicKey: row.device_public_key,
        expiresAt: row.expires_at,
        expiresInMs,
      };
    }
    return {
      status: row.status,
      direction: 'from-unlocked',
      expiresAt: row.expires_at,
      expiresInMs,
    };
  }

  // Direction B: live unclaimed-by-user slot is visible to any authenticated approver checking liveness.
  if (row.status === 'claimed') {
    if (row.user_id !== null || row.device_public_key === null) return null;
    return {
      status: 'claimed',
      direction: 'from-new-device',
      devicePublicKey: row.device_public_key,
      expiresAt: row.expires_at,
      expiresInMs,
    };
  }
  if (
    row.status === 'approved' &&
    row.user_id === userId &&
    row.approver_session_id === sessionId
  ) {
    return {
      status: 'approved',
      direction: 'from-new-device',
      expiresAt: row.expires_at,
      expiresInMs,
    };
  }
  return null;
};

export type ApprovePairingOutcome = 'approved' | 'session_gone' | 'vault_changed' | 'not_found';

/**
 * Atomically approves a claimed pairing slot while asserting the approver's session is live and
 * the vault still matches the exact `(unlock_mode, created_at, unlock_version)` generation the
 * approver unlocked. Captures `updated_at` in the same statement so redemption guards and returns
 * the exact stamp inputs with no follow-up query.
 */
export const approvePairing = async (
  db: D1Database,
  {
    id,
    userId,
    sessionId,
    approverSessionCreatedAt,
    devicePublicKey,
    ephemeralPublicKey,
    wrappedDek,
    vaultMode,
    vaultCreatedAt,
    vaultUnlockVersion,
    now,
    nowIso,
    redeemExpiresAt,
  }: {
    readonly id: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly approverSessionCreatedAt: string;
    readonly devicePublicKey: string;
    readonly ephemeralPublicKey: string;
    readonly wrappedDek: string;
    readonly vaultMode: UnlockMode;
    readonly vaultCreatedAt: number;
    readonly vaultUnlockVersion: number;
    readonly now: number;
    readonly nowIso: string;
    readonly redeemExpiresAt: number;
  },
): Promise<ApprovePairingOutcome> => {
  const result = await db
    .prepare(
      `UPDATE device_pairing
       SET user_id = ?,
           approver_session_id = ?,
           approver_session_created_at = ?,
           expected_vault_mode = ?,
           expected_vault_created_at = ?,
           expected_vault_updated_at = (
             SELECT updated_at FROM vault_account
             WHERE user_id = ? AND unlock_mode = ? AND created_at = ? AND unlock_version = ?
           ),
           expected_vault_unlock_version = ?,
           ephemeral_public_key = ?,
           wrapped_dek = ?,
           status = 'approved',
           redeem_expires_at = ?,
           cleanup_at = ?
       WHERE id = ?
         AND status = 'claimed'
         AND device_public_key = ?
         AND expires_at > ?
         AND (
           (direction = 'from-new-device' AND user_id IS NULL)
           OR (direction = 'from-unlocked' AND user_id = ? AND approver_session_id = ?)
         )
         AND EXISTS (SELECT 1 FROM session WHERE id = ? AND userId = ? AND expiresAt > ?)
         AND EXISTS (
           SELECT 1 FROM vault_account
           WHERE user_id = ? AND unlock_mode = ? AND created_at = ? AND unlock_version = ?
         )`,
    )
    .bind(
      userId,
      sessionId,
      approverSessionCreatedAt,
      vaultMode,
      vaultCreatedAt,
      userId,
      vaultMode,
      vaultCreatedAt,
      vaultUnlockVersion,
      vaultUnlockVersion,
      ephemeralPublicKey,
      wrappedDek,
      redeemExpiresAt,
      redeemExpiresAt,
      id,
      devicePublicKey,
      now,
      userId,
      sessionId,
      sessionId,
      userId,
      nowIso,
      userId,
      vaultMode,
      vaultCreatedAt,
      vaultUnlockVersion,
    )
    .run();
  if (result.meta.changes === 1) return 'approved';

  if (!(await activeSessionExists(db, { sessionId, userId, nowIso }))) {
    return 'session_gone';
  }
  const vault = await db
    .prepare(
      `SELECT 1 AS found FROM vault_account
       WHERE user_id = ? AND unlock_mode = ? AND created_at = ? AND unlock_version = ?`,
    )
    .bind(userId, vaultMode, vaultCreatedAt, vaultUnlockVersion)
    .first();
  if (vault === null) return 'vault_changed';
  return 'not_found';
};

export const rejectPairing = async (
  db: D1Database,
  {
    id,
    userId,
    sessionId,
    now,
  }: {
    readonly id: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly now: number;
  },
): Promise<boolean> => {
  const result = await db
    .prepare(
      `UPDATE device_pairing
       SET status = 'rejected'
       WHERE id = ?
         AND status = 'claimed'
         AND expires_at > ?
         AND (
           (direction = 'from-new-device' AND user_id IS NULL)
           OR (direction = 'from-unlocked' AND user_id = ? AND approver_session_id = ?)
         )`,
    )
    .bind(id, now, userId, sessionId)
    .run();
  return result.meta.changes === 1;
};

export const cancelPairing = async (
  db: D1Database,
  {
    id,
    userId,
    sessionId,
  }: { readonly id: string; readonly userId: string; readonly sessionId: string },
): Promise<boolean> => {
  const result = await db
    .prepare(
      `DELETE FROM device_pairing
       WHERE id = ?
         AND direction = 'from-unlocked'
         AND user_id = ?
         AND approver_session_id = ?
         AND status IN ('awaiting_peer', 'claimed')`,
    )
    .bind(id, userId, sessionId)
    .run();
  return result.meta.changes === 1;
};

export type PairingPollRow = {
  readonly status: 'awaiting_peer' | 'claimed' | 'approved' | 'rejected';
  readonly poll_token_hash: string | null;
  readonly expires_at: number;
  readonly redeem_expires_at: number | null;
};

export const findPairingForPoll = (db: D1Database, id: string): Promise<PairingPollRow | null> =>
  db
    .prepare(
      'SELECT status, poll_token_hash, expires_at, redeem_expires_at FROM device_pairing WHERE id = ?',
    )
    .bind(id)
    .first<PairingPollRow>();

export type ApprovedPairingRow = {
  readonly direction: PairingDirection;
  readonly status: 'awaiting_peer' | 'claimed' | 'approved' | 'rejected';
  readonly user_id: string | null;
  readonly approver_session_id: string | null;
  readonly approver_session_created_at: string | null;
  readonly expected_vault_mode: UnlockMode | null;
  readonly expected_vault_created_at: number | null;
  readonly expected_vault_updated_at: number | null;
  readonly expected_vault_unlock_version: number | null;
  readonly poll_token_hash: string | null;
  readonly ephemeral_public_key: string | null;
  readonly wrapped_dek: string | null;
  readonly redeem_expires_at: number | null;
};

export const findApprovedPairingForRedeem = (
  db: D1Database,
  id: string,
): Promise<ApprovedPairingRow | null> =>
  db
    .prepare(
      `SELECT direction, status, user_id, approver_session_id, approver_session_created_at,
              expected_vault_mode, expected_vault_created_at, expected_vault_updated_at,
              expected_vault_unlock_version, poll_token_hash, ephemeral_public_key, wrapped_dek,
              redeem_expires_at
       FROM device_pairing
       WHERE id = ?`,
    )
    .bind(id)
    .first<ApprovedPairingRow>();

export type CommittedPairingRedemption = {
  readonly direction: PairingDirection;
  readonly ephemeralPublicKey: string;
  readonly wrappedDek: string;
  readonly mode: UnlockMode;
  readonly vaultCreatedAt: number;
  readonly vaultUpdatedAt: number;
  readonly unlockVersion: number;
};

/**
 * Atomically pins the provisional session's `createdAt` to the approver's `createdAt` and consumes
 * the approved pairing row — only while the approver session, provisional session, and exact vault
 * generation (`unlock_mode`, `created_at`, `updated_at`, `unlock_version`) all still match.
 */
export const commitPairingRedemption = async (
  db: D1Database,
  {
    id,
    pollTokenHash,
    now,
    nowIso,
    approverSessionId,
    approverSessionCreatedAt,
    provisionalSessionId,
    userId,
    expectedVaultMode,
    expectedVaultCreatedAt,
    expectedVaultUpdatedAt,
    expectedVaultUnlockVersion,
  }: {
    readonly id: string;
    readonly pollTokenHash: string;
    readonly now: number;
    readonly nowIso: string;
    readonly approverSessionId: string;
    readonly approverSessionCreatedAt: string;
    readonly provisionalSessionId: string;
    readonly userId: string;
    readonly expectedVaultMode: UnlockMode;
    readonly expectedVaultCreatedAt: number;
    readonly expectedVaultUpdatedAt: number;
    readonly expectedVaultUnlockVersion: number;
  },
): Promise<CommittedPairingRedemption | null> => {
  const results = await db.batch([
    db
      .prepare('UPDATE session SET createdAt = ? WHERE id = ? AND userId = ?')
      .bind(approverSessionCreatedAt, provisionalSessionId, userId),
    db
      .prepare(
        `DELETE FROM device_pairing
         WHERE id = ?
           AND status = 'approved'
           AND poll_token_hash = ?
           AND redeem_expires_at > ?
           AND EXISTS (SELECT 1 FROM session WHERE id = ? AND userId = ? AND expiresAt > ?)
           AND EXISTS (SELECT 1 FROM session WHERE id = ? AND userId = ?)
           AND EXISTS (
             SELECT 1 FROM vault_account
             WHERE user_id = ?
               AND unlock_mode = ?
               AND created_at = ?
               AND updated_at = ?
               AND unlock_version = ?
           )
         RETURNING direction, ephemeral_public_key, wrapped_dek, expected_vault_mode,
                   expected_vault_created_at, expected_vault_updated_at, expected_vault_unlock_version`,
      )
      .bind(
        id,
        pollTokenHash,
        now,
        approverSessionId,
        userId,
        nowIso,
        provisionalSessionId,
        userId,
        userId,
        expectedVaultMode,
        expectedVaultCreatedAt,
        expectedVaultUpdatedAt,
        expectedVaultUnlockVersion,
      ),
  ]);
  const deleted = results[1]?.results[0] as
    | {
        readonly direction: PairingDirection;
        readonly ephemeral_public_key: string;
        readonly wrapped_dek: string;
        readonly expected_vault_mode: UnlockMode;
        readonly expected_vault_created_at: number;
        readonly expected_vault_updated_at: number;
        readonly expected_vault_unlock_version: number;
      }
    | undefined;
  if (deleted === undefined) return null;
  return {
    direction: deleted.direction,
    ephemeralPublicKey: deleted.ephemeral_public_key,
    wrappedDek: deleted.wrapped_dek,
    mode: deleted.expected_vault_mode,
    vaultCreatedAt: deleted.expected_vault_created_at,
    vaultUpdatedAt: deleted.expected_vault_updated_at,
    unlockVersion: deleted.expected_vault_unlock_version,
  };
};
