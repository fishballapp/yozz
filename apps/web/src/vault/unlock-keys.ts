import { STORES, withDeviceStore } from './device-db';

export type UnlockKeys = {
  readonly userId: string;
  readonly mode: 'password' | 'passkey';
  readonly encKey: CryptoKey;
  readonly wrappedDek: string;
  readonly stamp: string;
};

export const saveUnlockKeys = (
  { userId, mode, encKey, wrappedDek, stamp }: UnlockKeys,
  idbFactory?: IDBFactory,
) =>
  withDeviceStore<void>(
    STORES.unlockKeys.name,
    'readwrite',
    store => {
      store.put({ userId, mode, encKey, wrappedDek, stamp });
    },
    idbFactory,
  );

export const loadUnlockKeys = (userId: string, idbFactory?: IDBFactory) =>
  withDeviceStore<UnlockKeys | null>(
    STORES.unlockKeys.name,
    'readonly',
    (store, done) => {
      const request = store.get(userId);
      request.onsuccess = () => done((request.result as UnlockKeys | undefined) ?? null);
    },
    idbFactory,
  );

export const forgetUnlockKeys = (userId: string, idbFactory?: IDBFactory) =>
  withDeviceStore<void>(
    STORES.unlockKeys.name,
    'readwrite',
    store => {
      store.delete(userId);
    },
    idbFactory,
  );
