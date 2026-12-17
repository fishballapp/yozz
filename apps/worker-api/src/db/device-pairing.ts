import { isoUtc, type QueryDb, sql } from './sql.ts';

export const PAIRING_GONE_MESSAGE = 'Pairing not found or expired';

type SessionAt = { sessionId: string; userId: string; now: number };

/**
 * A SQL guard that the session is there and has not expired, for a write to carry: a pairing hands
 * out the vault's key, so it stops with the session that approves it.
 */
export const activeSessionExists = ({ sessionId, userId, now }: SessionAt) =>
  sql`EXISTS (
    SELECT 1 FROM session
    WHERE id = ${sessionId} AND userId = ${userId} AND expiresAt > ${isoUtc(now)}
  )`;

export const hasActiveSession = async (
  database: QueryDb,
  { sessionId, userId, now }: SessionAt,
): Promise<boolean> =>
  database.has`
    SELECT 1 FROM session
    WHERE id = ${sessionId} AND userId = ${userId} AND expiresAt > ${isoUtc(now)}`;
