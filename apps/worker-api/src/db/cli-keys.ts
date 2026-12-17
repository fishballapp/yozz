import { sessionExists } from './session.ts';
import type { QueryDb } from './sql.ts';

type NewCliKey = Record<
  | 'userId'
  | 'sessionId'
  | 'keyId'
  | 'name'
  | 'publicKey'
  | 'ephemeralPublicKey'
  | 'wrappedDek'
  | 'tokenHash',
  string
> & { now: number };

/**
 * Mints a key only for a session that is still there and a vault that exists, both read by the
 * insert itself, so a session signed out in flight plants nothing. `false` when nothing was minted.
 */
export const createCliKey = async (
  database: QueryDb,
  {
    userId,
    sessionId,
    keyId,
    name,
    publicKey,
    ephemeralPublicKey,
    wrappedDek,
    tokenHash,
    now,
  }: NewCliKey,
): Promise<boolean> => {
  const insertedCount = await database.run`
    INSERT INTO vault_cli_key
      (id, user_id, name, public_key, ephemeral_public_key, wrapped_dek, token_hash, created_at,
        last_used_at)
    SELECT ${keyId}, ${userId}, ${name}, ${publicKey}, ${ephemeralPublicKey}, ${wrappedDek},
      ${tokenHash}, ${now}, NULL
    WHERE ${sessionExists({ sessionId, userId })}
      AND EXISTS (SELECT 1 FROM vault_account WHERE user_id = ${userId})`;
  return insertedCount === 1;
};
