import type { RevisionMarks } from '@yozz.app/vault';
import {
  DeviceDbError,
  getIdbFactory,
  getSharedDeviceDb,
  STORES,
  withDeviceStore,
} from './device-db';

type StoredMark = { readonly userId: string; readonly recordId: string; readonly revision: number };

export type PersistentRevisionMarks = RevisionMarks & {
  readonly open: () => Promise<void>;
  readonly close: () => void;
};

export const forgetRevisionMarks = (userId: string, idbFactory?: IDBFactory) =>
  withDeviceStore<void>(
    STORES.marks.name,
    'readwrite',
    store => {
      store.delete(IDBKeyRange.bound([userId], [userId, []]));
    },
    idbFactory,
  );

export const createIndexedDbRevisionMarks = (
  userId: string,
  idbFactory?: IDBFactory,
): PersistentRevisionMarks => {
  const factory = getIdbFactory(idbFactory);
  let isClosed = false;

  const ensureOpen = () => {
    if (isClosed) throw new DeviceDbError('Revision marks database handle is closed');
  };

  type OnRead<T> = (
    revision: number | undefined,
    store: IDBObjectStore,
    done: (value: T) => void,
  ) => void;

  const read = async <T>(mode: IDBTransactionMode, recordId: string, onRead: OnRead<T>) => {
    ensureOpen();
    return withDeviceStore<T>(
      STORES.marks.name,
      mode,
      (store, done) => {
        const request = store.get([userId, recordId]);
        request.onsuccess = () =>
          onRead((request.result as StoredMark | undefined)?.revision, store, done);
      },
      factory,
    );
  };

  return {
    open: async () => {
      ensureOpen();
      await getSharedDeviceDb(factory);
    },
    highWaterMark: recordId =>
      read<number | undefined>('readonly', recordId, (revision, _store, done) => done(revision)),
    raiseTo: (recordId, revision) =>
      read<void>('readwrite', recordId, (currentRevision, store) => {
        if (currentRevision === undefined || revision > currentRevision) {
          store.put({ userId, recordId, revision });
        }
      }),
    close: () => {
      isClosed = true;
    },
  };
};
