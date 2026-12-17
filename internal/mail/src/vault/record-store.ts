import { freshVault, type OpenedRecord, type RevisionMarks, type Vault } from '@yozz.app/vault';
import type { PutPrecondition, VaultRecordEnvelope } from '@yozz.app/vault-contract/records';
import type { VaultRecordApi } from './api.ts';

const UNVERSIONED_REVISION = 1;
const NO_UNVERSIONED_TYPES: ReadonlySet<string> = new Set();

export class VaultStoreDisagreementError extends Error {
  constructor(id: string) {
    super(`Vault record ${id} states a revision its ciphertext does not`);
    this.name = 'VaultStoreDisagreementError';
  }
}

export type RecordStore = {
  readonly get: (type: string, naturalKey: string) => Promise<OpenedRecord | null>;
  readonly list: (
    type: string,
  ) => Promise<readonly (OpenedRecord & { readonly naturalKey: string })[]>;
  readonly put: (input: {
    readonly type: string;
    readonly naturalKey: string;
    readonly plaintext: string;
    readonly precondition?: PutPrecondition;
  }) => Promise<void>;
  readonly remove: (type: string, naturalKey: string, ifRevision?: number) => Promise<void>;
};

export const createRecordStore = ({
  vault: rawVault,
  api,
  marks,
  unversionedTypes = NO_UNVERSIONED_TYPES,
}: {
  readonly vault: Vault;
  readonly api: VaultRecordApi;
  readonly marks: RevisionMarks;
  /** Record types written directly with a fixed revision rather than tracked by per-device revision marks. */
  readonly unversionedTypes?: ReadonlySet<string>;
}): RecordStore => {
  const versionedVault = freshVault(rawVault, marks);
  const vaultFor = (type: string) => (unversionedTypes.has(type) ? rawVault : versionedVault);
  const assertMatchingRevision = <T extends OpenedRecord>(
    envelope: VaultRecordEnvelope,
    opened: T,
  ): T => {
    if (envelope.revision !== null && envelope.revision !== opened.revision) {
      throw new VaultStoreDisagreementError(envelope.id);
    }
    return opened;
  };
  return {
    get: async (type, naturalKey) => {
      const envelope = await api.get(type, await rawVault.recordId(type, naturalKey));
      return envelope
        ? assertMatchingRevision(
            envelope,
            await vaultFor(type).decryptRecord({
              type,
              naturalKey,
              ciphertext: envelope.ciphertext,
            }),
          )
        : null;
    },
    list: async type =>
      Array.fromAsync(api.list(type), async envelope =>
        assertMatchingRevision(envelope, await vaultFor(type).decryptListedRecord(type, envelope)),
      ),
    put: async input => {
      if (unversionedTypes.has(input.type)) {
        await api.put(
          await rawVault.encryptRecord({ ...input, revision: UNVERSIONED_REVISION }),
          UNVERSIONED_REVISION,
          input.precondition,
        );
        return;
      }
      const id = await rawVault.recordId(input.type, input.naturalKey);
      const baseRevision =
        input.precondition?.expect === 'revision' && input.precondition.revision !== null
          ? input.precondition.revision
          : ((await marks.highWaterMark(id)) ?? 0);
      const revision = baseRevision + 1;
      await api.put(
        await versionedVault.encryptRecord({ ...input, revision }),
        revision,
        input.precondition,
      );
      await marks.raiseTo(id, revision);
    },
    remove: async (type, naturalKey, ifRevision) => {
      await api.remove(type, await rawVault.recordId(type, naturalKey), ifRevision);
    },
  };
};
