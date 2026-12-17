export class DeviceDbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceDbError';
  }
}

const DB_NAME = 'yozz-device-state';
/**
 * 14 changed no store: it closes the connection of a tab still on 13, which cannot read the packed
 * summaries and previews and would show an empty list beside a good sync mark. The rows 13 wrote stay.
 */
const DB_VERSION = 14;

type StoreSpec = { readonly name: string; readonly keyPath: string | string[] };

export const STORES = {
  marks: { name: 'revision-marks', keyPath: ['userId', 'recordId'] },
  unlockKeys: { name: 'unlock-keys', keyPath: 'userId' },
  tlsSessions: { name: 'tls-sessions', keyPath: 'peer' },
  mailSync: { name: 'mail-sync', keyPath: ['userId', 'account', 'folder'] },
  mailSummaries: { name: 'mail-summaries', keyPath: ['userId', 'account', 'folder', 'uid'] },
  mailBodies: { name: 'mail-bodies', keyPath: ['userId', 'account', 'folder', 'uid'] },
  mailPreviews: { name: 'mail-previews', keyPath: ['userId', 'account', 'folder', 'uid'] },
  mailSnapshot: { name: 'mail-snapshot', keyPath: ['userId', 'account'] },
} as const satisfies Record<string, StoreSpec>;

const REKEYED: readonly { readonly since: number; readonly names: readonly string[] }[] = [
  { since: 5, names: [STORES.mailSync.name, STORES.mailSummaries.name, STORES.mailBodies.name] },
  { since: 13, names: [STORES.mailBodies.name] },
];

export type DeviceStoreName = (typeof STORES)[keyof typeof STORES]['name'];

const sharedConnections = new WeakMap<IDBFactory, Promise<IDBDatabase>>();

export const getIdbFactory = (customFactory?: IDBFactory): IDBFactory => {
  const factory = customFactory ?? globalThis.indexedDB;
  if (!factory) throw new DeviceDbError('IndexedDB is not available in this environment');
  return factory;
};

export const openDeviceDb = (factory: IDBFactory): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(DB_NAME, DB_VERSION);
    } catch (error) {
      throw new DeviceDbError(`Failed to open IndexedDB: ${String(error)}`);
    }
    request.onupgradeneeded = event => {
      const db = request.result;
      const named = new Set<string>(Object.values<StoreSpec>(STORES).map(({ name }) => name));
      for (const name of Array.from(db.objectStoreNames)) {
        if (!named.has(name)) db.deleteObjectStore(name);
      }
      for (const { since, names } of REKEYED) {
        if (event.oldVersion >= since) continue;
        for (const name of names) {
          if (db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
        }
      }
      for (const { name, keyPath } of Object.values<StoreSpec>(STORES)) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () =>
      reject(new DeviceDbError(`IndexedDB open failed: ${String(request.error)}`));
    request.onblocked = () =>
      reject(new DeviceDbError('IndexedDB open blocked by existing connection'));
  });

/**
 * Returns the single pooled `IDBDatabase` handle for `customFactory` (or `globalThis.indexedDB`),
 * forgetting the cached handle on version change, close, or open failure so callers transparently
 * reopen after schema upgrades or database deletion.
 */
export const getSharedDeviceDb = (customFactory?: IDBFactory): Promise<IDBDatabase> => {
  const factory = getIdbFactory(customFactory);
  const existing = sharedConnections.get(factory);
  if (existing !== undefined) return existing;
  const forget = () => {
    if (sharedConnections.get(factory) === opening) sharedConnections.delete(factory);
  };
  const opening = (async () => {
    try {
      const db = await openDeviceDb(factory);
      db.addEventListener('versionchange', forget);
      db.addEventListener('close', forget);
      return db;
    } catch (error) {
      forget();
      throw error;
    }
  })();
  sharedConnections.set(factory, opening);
  return opening;
};

export const runStoresTransaction = <T = void>(
  db: IDBDatabase,
  storeNames: readonly DeviceStoreName[],
  body: (tx: IDBTransaction, done: (value: T) => void) => void,
  mode: IDBTransactionMode = 'readwrite',
): Promise<T> =>
  new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeNames as string[], mode);
    } catch (error) {
      throw new DeviceDbError(`Transaction start failed: ${String(error)}`);
    }
    let result: T | undefined;
    body(tx, value => {
      result = value;
    });
    tx.oncomplete = () => resolve(result as T);
    tx.onerror = () => reject(new DeviceDbError(`Transaction failed: ${String(tx.error)}`));
    tx.onabort = () => reject(new DeviceDbError(`Transaction aborted: ${String(tx.error)}`));
  });

export const runTransaction = <T>(
  db: IDBDatabase,
  storeName: DeviceStoreName,
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore, done: (value: T) => void) => void,
): Promise<T> =>
  runStoresTransaction<T>(
    db,
    [storeName],
    (tx, done) => body(tx.objectStore(storeName), done),
    mode,
  );

export const withDeviceStores = async <T = void>(
  storeNames: readonly DeviceStoreName[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction, done: (value: T) => void) => void,
  customFactory?: IDBFactory,
): Promise<T> =>
  runStoresTransaction<T>(await getSharedDeviceDb(customFactory), storeNames, body, mode);

export const withDeviceStore = async <T>(
  storeName: DeviceStoreName,
  mode: IDBTransactionMode,
  body: (store: IDBObjectStore, done: (value: T) => void) => void,
  customFactory?: IDBFactory,
): Promise<T> => runTransaction<T>(await getSharedDeviceDb(customFactory), storeName, mode, body);
