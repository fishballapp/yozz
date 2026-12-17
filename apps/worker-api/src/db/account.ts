import { type QueryDb, raw, sql } from './sql.ts';

/** The vault's own tables, keyed by `user_id`. A reset empties them, and so does deleting the account. */
export const VAULT_TABLES = [
  'vault_record',
  'vault_file',
  'device_pairing',
  'vault_passkey_wrap',
  'vault_cli_key',
  'vault_account',
] as const;

/** Better Auth's tables with a row per account, keyed by `userId`. */
const AUTH_TABLES = ['passkey', 'account', 'session'] as const;

/**
 * Deletes every row of one account in one transaction, the `user` row last. The tables' foreign
 * keys to `user` refuse a write that passed its session check and lands after it.
 *
 * `verification` has no user column: a row is the account's by its identifier (a token, or the
 * address itself), its `$.email` (a pending magic link) or its `$.userData.id` (a passkey
 * challenge). One that merely mentions the address is someone else's, and stays.
 */
export const deleteAccount = async (
  database: QueryDb,
  { userId, email }: Record<'userId' | 'email', string>,
): Promise<void> => {
  await database.batch([
    ...VAULT_TABLES.map(table => sql`DELETE FROM ${raw(table)} WHERE user_id = ${userId}`),
    ...AUTH_TABLES.map(table => sql`DELETE FROM ${raw(table)} WHERE userId = ${userId}`),
    sql`
      DELETE FROM verification
      WHERE identifier = ${userId}
        OR lower(identifier) = lower(${email})
        OR (
          json_valid(value)
          AND (
            json_extract(value, '$.userData.id') = ${userId}
            OR lower(json_extract(value, '$.email')) = lower(${email})
          )
        )`,
    sql`DELETE FROM user WHERE id = ${userId}`,
  ]);
};
