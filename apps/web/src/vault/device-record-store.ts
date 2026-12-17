import { SEND_LEASE_RECORD_TYPE } from '@yozz.app/mail/compose/draft-record';
import type { VaultRecordApi } from '@yozz.app/mail/vault/api';
import { createRecordStore, type RecordStore } from '@yozz.app/mail/vault/record-store';
import type { Vault } from '@yozz.app/vault';
import { createIndexedDbRevisionMarks } from './revision-marks';

const UNVERSIONED_RECORD_TYPES: ReadonlySet<string> = new Set([SEND_LEASE_RECORD_TYPE]);

export type DeviceRecordStore = RecordStore & { readonly close: () => void };

type OpenDeviceRecordStoreOptions = {
  readonly userId: string;
  readonly vault: Vault;
  readonly api: VaultRecordApi;
  readonly idbFactory?: IDBFactory;
};

export const openDeviceRecordStore = async ({
  userId,
  vault,
  api,
  idbFactory,
}: OpenDeviceRecordStoreOptions): Promise<DeviceRecordStore> => {
  const marks = createIndexedDbRevisionMarks(userId, idbFactory);
  await marks.open();
  return {
    ...createRecordStore({ vault, api, marks, unversionedTypes: UNVERSIONED_RECORD_TYPES }),
    close: marks.close,
  };
};
