import { type QueryDb, sql } from './sql.ts';

export class RecordConflictError extends Error {}
export class RecordStaleError extends Error {}

/** `'create'`: no row yet. `{ ifRevision: null }`: the row predates the column. Absent: last write wins. */
export type PutPrecondition = 'create' | { readonly ifRevision: number | null };

type RecordWrite = {
  userId: string;
  type: string;
  id: string;
  ciphertext: string;
  revision: number;
  now: number;
  precondition?: PutPrecondition;
};

/** One statement per case: the condition is part of the write, since a read before it could go stale. */
export const putRecord = async (
  database: QueryDb,
  { userId, type, id, ciphertext, revision, now, precondition }: RecordWrite,
): Promise<void> => {
  const insertRecord = sql`
    INSERT INTO vault_record (user_id, id, type, ciphertext, updated_at, revision)
    VALUES (${userId}, ${id}, ${type}, ${ciphertext}, ${now}, ${revision})`;

  if (precondition === undefined) {
    const writtenCount = await database.run`
      ${insertRecord}
      ON CONFLICT(user_id, id) DO UPDATE SET
        ciphertext = excluded.ciphertext,
        updated_at = excluded.updated_at,
        revision = excluded.revision
      WHERE vault_record.type = excluded.type`;
    if (writtenCount === 0) {
      // Names no id or type: an error body is a channel.
      throw new RecordConflictError('Record already exists under a different type');
    }
    return;
  }

  if (precondition === 'create') {
    const createdCount = await database.run`
      ${insertRecord}
      ON CONFLICT(user_id, id) DO NOTHING`;
    if (createdCount === 0) throw new RecordStaleError();
    return;
  }

  // `IS`, so that a `null` revision matches; `= NULL` matches nothing.
  const updatedCount = await database.run`
    UPDATE vault_record
    SET ciphertext = ${ciphertext}, updated_at = ${now}, revision = ${revision}
    WHERE user_id = ${userId} AND id = ${id} AND type = ${type}
      AND revision IS ${precondition.ifRevision}`;
  if (updatedCount === 0) throw new RecordStaleError();
};
