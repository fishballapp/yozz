import { type SenderCheck, senderKeyOf } from '@yozz.app/mail/threads/thread';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import { z } from 'zod';

export type ImageConsent = { readonly messageId: string; readonly sender: string };
export const IMAGE_CONSENTS_RECORD_TYPE = 'image-consents';
export const IMAGE_SENDER_RECORD_TYPE = 'image-sender';
export const MAX_REMEMBERED_CONSENTS = 1000;
export const MAX_REMEMBERED_ID_LENGTH = 300;

const consentsSchema = z.object({
  consents: z.array(z.object({ messageId: z.string(), sender: z.string() })),
});
const senderSchema = z.object({ address: z.string(), addedAt: z.number() });
export type TrustedSender = z.infer<typeof senderSchema>;

const parseJson = <T>(plaintext: string, schema: z.ZodType<T>): T | null => {
  try {
    const parsed = schema.safeParse(JSON.parse(plaintext));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

export const consentKeyOf = ({ messageId, sender }: ImageConsent) =>
  `${senderKeyOf(sender)} ${messageId}`;
export const withoutConsent = (consents: readonly ImageConsent[], consent: ImageConsent) =>
  consents.filter(existing => consentKeyOf(existing) !== consentKeyOf(consent));
export const withConsent = (consents: readonly ImageConsent[], consent: ImageConsent) =>
  [...withoutConsent(consents, consent), consent].slice(-MAX_REMEMBERED_CONSENTS);
export const hasConsent = (consents: readonly ImageConsent[], consent: ImageConsent) =>
  consents.some(existing => consentKeyOf(existing) === consentKeyOf(consent));

export const readConsents = async (store: RecordStore) => {
  const opened = await store.get(IMAGE_CONSENTS_RECORD_TYPE, 'consents');
  return opened === null
    ? { consents: [] as readonly ImageConsent[], revision: null }
    : {
        consents: parseJson(opened.plaintext, consentsSchema)?.consents ?? [],
        revision: opened.revision,
      };
};

const changeConsents = async (
  store: RecordStore,
  change: (consents: readonly ImageConsent[]) => readonly ImageConsent[],
) => {
  for (let attempt = 1; ; attempt++) {
    const { consents: existing, revision } = await readConsents(store);
    const consents = change(existing);
    try {
      await store.put({
        type: IMAGE_CONSENTS_RECORD_TYPE,
        naturalKey: 'consents',
        plaintext: JSON.stringify({ consents }),
        precondition: revision === null ? { expect: 'absent' } : { expect: 'revision', revision },
      });
      return consents;
    } catch (error) {
      if (!(error instanceof VaultApiError && error.code === 'CONFLICT') || attempt === 3) {
        throw error;
      }
    }
  }
};

export const rememberConsent = (store: RecordStore, consent: ImageConsent) =>
  changeConsents(store, consents => withConsent(consents, consent));
export const forgetConsent = (store: RecordStore, consent: ImageConsent) =>
  changeConsents(store, consents => withoutConsent(consents, consent));
export const isLoadedByTrust = (
  sender: TrustedSender | undefined,
  check: SenderCheck | undefined,
) => sender !== undefined && check?.status === 'verified';
export const listTrustedSenders = async (store: RecordStore) =>
  (await store.list(IMAGE_SENDER_RECORD_TYPE))
    .flatMap(row => {
      const sender = parseJson(row.plaintext, senderSchema);
      return sender === null ? [] : [sender];
    })
    .toSorted((left, right) => left.addedAt - right.addedAt);
export const trustSender = (store: RecordStore, sender: TrustedSender) =>
  store.put({
    type: IMAGE_SENDER_RECORD_TYPE,
    naturalKey: senderKeyOf(sender.address),
    plaintext: JSON.stringify(sender),
  });
export const forgetSender = (store: RecordStore, address: string) =>
  store.remove(IMAGE_SENDER_RECORD_TYPE, senderKeyOf(address));
