import type { ImapMessageSummary } from '@yozz.app/imap';
import type { FetchedBody } from '@yozz.app/mail/threads/bodies';
import type {
  FolderCache,
  FolderPreview,
  FolderSync,
  MailboxSnapshot,
  MailCache,
} from '@yozz.app/mail/threads/cache';
import type { Folder } from '@yozz.app/mail/threads/thread';
import {
  type DeviceStoreName,
  STORES,
  withDeviceStore,
  withDeviceStores,
} from '../vault/device-db';
import {
  decodePreviews,
  decodeSummaries,
  normalizeSummary,
  normalizeSync,
  PACKED_UID,
  type PackedRowPayload,
  packPreviews,
  packSummaries,
} from './cache-codec';

type Scope = { readonly userId: string; readonly account: string; readonly folder: Folder };
type SyncRow = Scope & FolderSync;
type PackedRow = Scope & PackedRowPayload;

const MAIL_STORES = [
  STORES.mailSync.name,
  STORES.mailSummaries.name,
  STORES.mailBodies.name,
  STORES.mailPreviews.name,
  STORES.mailSnapshot.name,
] as const;

const READ_STORES = [
  STORES.mailSync.name,
  STORES.mailSummaries.name,
  STORES.mailPreviews.name,
] as const;

const folderRange = ({ userId, account, folder }: Scope) =>
  IDBKeyRange.bound(
    [userId, account, folder, PACKED_UID],
    [userId, account, folder, Number.MAX_SAFE_INTEGER],
  );

const mailboxRange = (userId: string, mailbox: string) =>
  IDBKeyRange.bound([userId, mailbox], [userId, mailbox, []]);

const groupRowsByFolder = (rows: readonly PackedRow[]): Map<Folder, PackedRow[]> => {
  const byFolder = new Map<Folder, PackedRow[]>();
  for (const row of rows) {
    const folderRows = byFolder.get(row.folder);
    if (folderRows === undefined) {
      byFolder.set(row.folder, [row]);
    } else {
      folderRows.push(row);
    }
  }
  return byFolder;
};

export const createMailCache = (
  userId: string,
  mailbox: string,
  idbFactory?: IDBFactory,
): MailCache => {
  let inFlightRead: { readonly token: object; readonly promise: Promise<MailboxSnapshot> } | null =
    null;
  const invalidateRead = () => {
    inFlightRead = null;
  };
  const clearInFlightRead = (token: object) => {
    if (inFlightRead?.token === token) inFlightRead = null;
  };

  const readOne = <T, R>(
    store: DeviceStoreName,
    key: IDBValidKey,
    map: (res: R | undefined) => T,
  ) =>
    withDeviceStore<T>(
      store,
      'readonly',
      (objectStore, done) => {
        const request = objectStore.get(key);
        request.onsuccess = () => done(map(request.result as R | undefined));
      },
      idbFactory,
    );

  const readAll = <T, R>(store: DeviceStoreName, range: IDBKeyRange, map: (res: R[]) => T) =>
    withDeviceStore<T>(
      store,
      'readonly',
      (objectStore, done) => {
        const request = objectStore.getAll(range);
        request.onsuccess = () => done(map(request.result as R[]));
      },
      idbFactory,
    );

  const putOne = (store: DeviceStoreName, row: object) =>
    withDeviceStore<void>(
      store,
      'readwrite',
      (objectStore, done) => {
        objectStore.put(row);
        done();
      },
      idbFactory,
    );

  const createFolderCache = (folder: Folder): FolderCache => {
    const scope: Scope = { userId, account: mailbox, folder };
    const range = folderRange(scope);

    const rewritePacked = (
      store: IDBObjectStore,
      nextPacked: (rows: PackedRow[]) => string,
      done?: () => void,
    ) => {
      const request = store.getAll(range);
      request.onsuccess = () => {
        const rows = request.result as PackedRow[];
        for (const row of rows) {
          if (row.uid !== PACKED_UID) store.delete([userId, mailbox, folder, row.uid]);
        }
        store.put({ ...scope, uid: PACKED_UID, packed: nextPacked(rows) } satisfies PackedRow);
        done?.();
      };
    };

    const mutateSummaries = (
      change: (current: ImapMessageSummary[]) => ImapMessageSummary[],
    ): Promise<void> => {
      invalidateRead();
      return withDeviceStore<void>(
        STORES.mailSummaries.name,
        'readwrite',
        (store, done) =>
          rewritePacked(store, rows => packSummaries(change(decodeSummaries(rows))), done),
        idbFactory,
      );
    };

    return {
      getSync: () =>
        readOne<FolderSync | null, SyncRow>(STORES.mailSync.name, [userId, mailbox, folder], row =>
          row === undefined ? null : normalizeSync(row),
        ),
      putSync: sync => {
        invalidateRead();
        return putOne(STORES.mailSync.name, { ...scope, ...sync });
      },
      listSummaries: () => readAll(STORES.mailSummaries.name, range, decodeSummaries),
      putSummaries: summaries =>
        mutateSummaries(current => {
          const byUid = new Map(current.map(summary => [summary.uid, summary]));
          for (const summary of summaries) byUid.set(summary.uid, normalizeSummary(summary));
          return [...byUid.values()];
        }),
      deleteSummaries: uids => {
        const removedUids = new Set(uids);
        return mutateSummaries(current => current.filter(({ uid }) => !removedUids.has(uid)));
      },
      updateSummaries: (uids, update) => {
        const targetUids = new Set(uids);
        return mutateSummaries(current =>
          current.map(summary =>
            targetUids.has(summary.uid) ? normalizeSummary(update(summary)) : summary,
          ),
        );
      },
      getBody: uid =>
        readOne<FetchedBody | null, { readonly body: FetchedBody }>(
          STORES.mailBodies.name,
          [userId, mailbox, folder, uid],
          row => row?.body ?? null,
        ),
      listBodyUids: () =>
        withDeviceStore<ReadonlySet<number>>(
          STORES.mailBodies.name,
          'readonly',
          (store, done) => {
            const request = store.getAllKeys(range);
            request.onsuccess = () =>
              done(
                new Set((request.result as [string, string, Folder, number][]).map(key => key[3])),
              );
          },
          idbFactory,
        ),
      listPreviews: () => readAll(STORES.mailPreviews.name, range, decodePreviews),
      putBody: async (uid, body) => {
        invalidateRead();
        await withDeviceStores(
          [STORES.mailBodies.name, STORES.mailPreviews.name],
          'readwrite',
          tx => {
            tx.objectStore(STORES.mailBodies.name).put({ ...scope, uid, body });
            rewritePacked(tx.objectStore(STORES.mailPreviews.name), rows =>
              packPreviews([
                ...decodePreviews(rows).filter(preview => preview.uid !== uid),
                { uid, paragraphs: body.paragraphs },
              ]),
            );
          },
          idbFactory,
        );
      },
    };
  };

  return {
    folder: createFolderCache,
    readMailbox: () => {
      if (inFlightRead !== null) return inFlightRead.promise;
      const token = {};
      const promise = (async () => {
        try {
          return await withDeviceStores<MailboxSnapshot>(
            READ_STORES,
            'readonly',
            (tx, done) => {
              const range = mailboxRange(userId, mailbox);
              const syncs: Partial<Record<Folder, FolderSync>> = {};
              const summaries: Partial<Record<Folder, ImapMessageSummary[]>> = {};
              const previews: Partial<Record<Folder, FolderPreview[]>> = {};
              const syncRequest = tx.objectStore(STORES.mailSync.name).getAll(range);
              const summariesRequest = tx.objectStore(STORES.mailSummaries.name).getAll(range);
              const previewsRequest = tx.objectStore(STORES.mailPreviews.name).getAll(range);
              syncRequest.onsuccess = () => {
                for (const row of syncRequest.result as SyncRow[]) {
                  syncs[row.folder] = normalizeSync(row);
                }
              };
              summariesRequest.onsuccess = () => {
                for (const [folder, rows] of groupRowsByFolder(
                  summariesRequest.result as PackedRow[],
                )) {
                  summaries[folder] = decodeSummaries(rows);
                }
              };
              previewsRequest.onsuccess = () => {
                for (const [folder, rows] of groupRowsByFolder(
                  previewsRequest.result as PackedRow[],
                )) {
                  previews[folder] = decodePreviews(rows);
                }
                done({ syncs, summaries, previews });
              };
            },
            idbFactory,
          );
        } finally {
          clearInFlightRead(token);
        }
      })();
      inFlightRead = { token, promise };
      return promise;
    },
    getSnapshotDigest: () =>
      readOne<string | null, { readonly digest: string }>(
        STORES.mailSnapshot.name,
        [userId, mailbox],
        row => row?.digest ?? null,
      ),
    putSnapshotDigest: digest =>
      putOne(STORES.mailSnapshot.name, { userId, account: mailbox, digest }),
    clear: async () => {
      invalidateRead();
      await withDeviceStores(
        MAIL_STORES,
        'readwrite',
        tx => {
          const range = mailboxRange(userId, mailbox);
          for (const name of MAIL_STORES) tx.objectStore(name).delete(range);
        },
        idbFactory,
      );
    },
  };
};

export const clearMailCache = async (userId: string, idbFactory?: IDBFactory): Promise<void> => {
  const range = IDBKeyRange.bound([userId], [userId, []]);
  await withDeviceStores(
    MAIL_STORES,
    'readwrite',
    tx => {
      for (const name of MAIL_STORES) tx.objectStore(name).delete(range);
    },
    idbFactory,
  );
};
