import type { PutPrecondition } from '@yozz.app/vault-contract/records';
import { VaultApiError } from '../vault/api.ts';
import type { RecordStore } from '../vault/record-store.ts';

export type WriteOutcome = 'ok' | 'conflict' | 'offline';

const isConflict = (error: unknown) => error instanceof VaultApiError && error.code === 'CONFLICT';

/** A row that is absent, or that this build cannot parse, reads as null. */
export const readRecord = async <T>(
  store: RecordStore,
  type: string,
  naturalKey: string,
  parse: (plaintext: string) => T | null,
): Promise<{ readonly value: T; readonly revision: number } | null> => {
  const row = await store.get(type, naturalKey);
  const value = row ? parse(row.plaintext) : null;
  return row && value ? { value, revision: row.revision } : null;
};

/** Any failure other than a refused precondition is the network, so the caller may try again. */
export const writeRecord = async (
  store: RecordStore,
  {
    type,
    naturalKey,
    value,
    precondition,
  }: {
    readonly type: string;
    readonly naturalKey: string;
    readonly value: unknown;
    /** What the row must still be for the write to land: absent, or at the revision just read. */
    readonly precondition?: PutPrecondition;
  },
): Promise<WriteOutcome> => {
  try {
    await store.put({
      type,
      naturalKey,
      plaintext: JSON.stringify(value),
      ...(precondition && { precondition }),
    });
    return 'ok';
  } catch (error) {
    return isConflict(error) ? 'conflict' : 'offline';
  }
};
