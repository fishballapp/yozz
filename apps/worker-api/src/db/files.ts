import { MAX_STORED_BYTES_PER_USER } from '@yozz.app/vault-contract/constants';
import type { QueryDb } from './sql.ts';

type FileKey = { userId: string; fileId: string };

/** The trailing slash is what keeps one user's listing out of another's. */
const objectPrefix = (userId: string): string => `${userId}/`;

export const fileObjectKey = (userId: string, fileId: string): string =>
  `${objectPrefix(userId)}${fileId}`;

/**
 * The row before the bytes, in one statement: no other upload can come between the sum and the
 * insert, so two uploads cannot both take the room there is for one.
 */
export const reserveFile = async (
  database: QueryDb,
  { userId, fileId, size, now }: FileKey & { size: number; now: number },
): Promise<'reserved' | 'exists' | 'full'> => {
  const reservedCount = await database.run`
    INSERT INTO vault_file (user_id, file_id, size, created_at)
    SELECT ${userId}, ${fileId}, ${size}, ${now}
    WHERE (SELECT COALESCE(SUM(size), 0) FROM vault_file WHERE user_id = ${userId}) + ${size}
      <= ${MAX_STORED_BYTES_PER_USER}
    ON CONFLICT (user_id, file_id) DO NOTHING`;
  if (reservedCount === 1) return 'reserved';

  const isTaken = await database.has`
    SELECT 1 FROM vault_file WHERE user_id = ${userId} AND file_id = ${fileId}`;
  return isTaken ? 'exists' : 'full';
};

/**
 * Throws unless the object is exactly what its row counts and the row still stands; the caller's
 * `removeFile` clears up after any throw.
 */
export const storeFileObject = async (
  bucket: R2Bucket,
  database: QueryDb,
  { userId, fileId, size, body }: FileKey & { size: number; body: ReadableStream },
): Promise<void> => {
  const object = await bucket.put(fileObjectKey(userId, fileId), body);
  if (object?.size !== size) {
    throw new Error(`Stored ${object?.size} bytes where ${size} were reserved`);
  }
  // Size too: a delete and a new upload under this id can leave another row in this one's place.
  const reservedSize = await database.value<number>`
    SELECT size FROM vault_file WHERE user_id = ${userId} AND file_id = ${fileId}`;
  if (reservedSize !== size) throw new Error('The reservation went while the file was uploading');
};

export const removeFile = async (
  bucket: R2Bucket,
  database: QueryDb,
  { userId, fileId }: FileKey,
): Promise<void> => {
  const objectKey = fileObjectKey(userId, fileId);
  // Object first: a failure here leaves the row, so a retry still finds the file.
  await bucket.delete(objectKey);
  await database.run`DELETE FROM vault_file WHERE user_id = ${userId} AND file_id = ${fileId}`;
  // An upload whose `put` landed before the row went has passed its row check: only this catches it.
  await bucket.delete(objectKey);
};

/**
 * Deletes every object under the user, found in the bucket rather than through the rows, so one
 * whose row is gone goes too. R2 can answer a short or empty page with more to come, so `truncated`
 * is what ends the walk.
 */
export const deleteAllFileObjects = async (bucket: R2Bucket, userId: string): Promise<void> => {
  let cursor: string | undefined;
  do {
    const page = await bucket.list({
      prefix: objectPrefix(userId),
      ...(cursor !== undefined && { cursor }),
    });
    if (page.objects.length > 0) await bucket.delete(page.objects.map(({ key }) => key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
};
