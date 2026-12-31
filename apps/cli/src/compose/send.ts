import { type AddressRecord, isInbound } from '@yozz.app/mail/addresses/record';
import { addressList } from '@yozz.app/mail/compose/draft';
import { expungeMirror } from '@yozz.app/mail/compose/draft-mirror';
import { type DraftRecord, draftIdOf, heldSend } from '@yozz.app/mail/compose/draft-record';
import {
  claimSend,
  type DraftHandle,
  readMirror,
  readSendLease,
  reclaimSend,
} from '@yozz.app/mail/compose/draft-vault';
import { envelopeRecipients, storeSentCopy } from '@yozz.app/mail/compose/send';
import { driveSend, type SendEffects } from '@yozz.app/mail/compose/send-machine';
import { sentRecordFrom, storeSentRecord } from '@yozz.app/mail/compose/sent-vault';
import { errFail, type MailConnectionFailure } from '@yozz.app/mail/connection';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { recipientStringsOf } from '@yozz.app/mail/diagnostics';
import { messageIdOf } from '@yozz.app/mail/threads/thread';
import type { FileStore } from '@yozz.app/mail/vault/file-store';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import { reportFailure, SendRefused, SendUnconfirmed, usage } from '../errors.ts';
import { Mailbox, MailboxLayer } from '../mail/mailbox.ts';
import { printJson } from '../output.ts';
import { mailReportUrl, reportsAs } from '../report-url.ts';
import { Settings } from '../settings.ts';
import { Vault } from '../vault/vault.ts';
import { claimFor, goneDraft, readDraft, refusedSave } from './drafts.ts';

/** Where each step of a send talks to, for its `reportUrl`. */
const SEND_STEPS = {
  'smtp.submit': { server: 'smtp' },
  'imap.append': { server: 'imap', folderRole: 'sent' },
  'vault.sent-copy': {},
} as const;

const UNCONFIRMED =
  "nobody saw whether the mail server took it. Check Sent, and settle it in mail.yozz.app: it won't be sent again from here";

const recipientsOf = ({ to, cc, bcc }: Pick<DraftRecord, 'to' | 'cc' | 'bcc'>) =>
  envelopeRecipients({ to: addressList(to), cc: addressList(cc), bcc: addressList(bcc) });

/** A send-only address: it has no mailbox, so its Sent copy is kept in the vault. */
const isSendOnly = (identity: AddressRecord | undefined) =>
  identity !== undefined && !isInbound(identity);

export const runSend = Effect.fn('compose.send')(
  function* ({ draftId }: Readonly<{ draftId: string }>) {
    const vault = yield* Vault;
    const mail = yield* Mailbox;
    const { webUrl } = yield* Settings;
    const clock = yield* Clock.Clock;
    const now = () => clock.currentTimeMillisUnsafe();
    const { key, version, record } = yield* readDraft(draftId);
    const currentDraftId = draftIdOf(key, record.contentVersion);
    const identity = mail.identities.find(({ address }) => address === record.from);
    /** What SMTP last answered a submission with, should the send end unconfirmed. */
    let submitFailure: MailConnectionFailure | undefined;

    /** A failure of this send as `{ reportUrl }`, or `{}` when there is none to report. */
    const reportUrlOf = Effect.fnUntraced(function* (
      step: keyof typeof SEND_STEPS,
      failure: MailConnectionFailure | undefined,
    ) {
      // Only a failure that happened: none survived is nothing to report.
      if (identity === undefined || failure === undefined) return {};
      const reportUrl = yield* mailReportUrl({
        failure,
        record: identity,
        ...SEND_STEPS[step],
        operation: step,
        redact: recipientStringsOf(record),
      });
      return reportUrl ? { reportUrl } : {};
    });

    /** What a send that went out prints. */
    const printSent = ({
      messageId,
      isReplayed,
      sentCopy,
      pending,
    }: Readonly<{
      messageId: string;
      isReplayed: boolean;
      sentCopy: 'stored' | 'pending' | 'none';
      /** Why the copy is still pending, and its feedback link when that is worth a report. */
      pending?: Readonly<{ sentCopyError: string; reportUrl?: string }>;
    }>) => {
      // `record.threadId` names the conversation when the draft was created against one; otherwise
      // the sent message's own id names its conversation once stored, whether standalone or joined
      // to a local thread with matching base subject.
      const threadId = record.threadId ?? messageIdOf(messageId);
      return printJson({
        sent: true,
        replayed: isReplayed,
        messageId: messageIdOf(messageId),
        threadId,
        sentCopy,
        ...pending,
        url: `${webUrl}/m/sent/t/${encodeURIComponent(threadId)}`,
      });
    };

    // Sent already: a repeated send reports it, and never submits again.
    if (record.deletedAt !== undefined) {
      if (record.sentMessageId === undefined) return yield* goneDraft(draftId, record);
      return yield* printSent({
        messageId: record.sentMessageId,
        isReplayed: true,
        sentCopy: record.isSentWithoutCopy ? 'none' : 'stored',
      });
    }
    // Another device or run is at it now, which is not the question below.
    const leaseRenewedAt = yield* vault.use(records => readSendLease(records, record));
    if (heldSend(record, leaseRenewedAt, now()) !== undefined) {
      return yield* refusedSave(draftId, { ok: false, reason: 'sending' });
    }
    const unsettled = record.unconfirmedSend ?? record.send;
    if (unsettled?.state === 'submitting' || unsettled?.state === 'unconfirmed') {
      return yield* new SendUnconfirmed({
        message: `The draft ${draftId} was sent before, and ${UNCONFIRMED}`,
      });
    }

    /** One implementation of each phase, for a fresh send and a resumed one, as the web app's. */
    const effectsOf = (store: RecordStore, files: FileStore): SendEffects => ({
      store,
      readFile: files.get,
      now,
      submit: async (bytes, { record: claimedRecord }) => {
        // Only a resumed send can lack it, and a resumed one never submits.
        if (identity === undefined) return errFail('That address was removed');
        const submitted = await mail.submit(identity, bytes, recipientsOf(claimedRecord));
        if (!submitted.ok) submitFailure = submitted.error;
        return submitted;
      },
      copyToSent: async (target, { message, assembleCopy }, handle) => {
        const messageId = handle.record.send?.messageId ?? '';
        if (target === 'vault' || isSendOnly(identity)) {
          try {
            await storeSentRecord(store, sentRecordFrom(handle.record, messageId, message, now()));
          } catch (error) {
            // The copy's failure alone: the message went out.
            return errFail(String(error));
          }
          return { ok: true, value: null };
        }
        // The address's mailbox was removed since the claim: the send finishes without a copy in it.
        const mailbox = mail.mailboxes.find(({ address }) => address === handle.record.from);
        if (mailbox === undefined) return { ok: true, value: null };
        const assembled = await assembleCopy();
        if (!assembled.ok) return assembled;
        const copied = await storeSentCopy(mail.runOn(mailbox), assembled.value, messageId);
        if (!copied.ok) return copied;
        return { ok: true, value: copied.value === null ? null : { ...target, ...copied.value } };
      },
      // Best effort: only a copy mail.yozz.app mirrored has a locator to erase.
      expungeMirror: async ({ draftKey }) => {
        const mirror = await readMirror(store, draftKey).catch(() => null);
        const mailbox = mail.mailboxes.find(
          ({ address }) => address === mirror?.mirror.locator?.account,
        );
        if (mailbox === undefined) return;
        await expungeMirror(mail.runOn(mailbox), store, draftKey).catch(() => undefined);
      },
    });

    const isReplayed = record.send !== undefined;
    const claimed: DraftHandle = yield* Effect.gen(function* () {
      // Claimed by an earlier run that got as far as SMTP's yes: finish the copy and the tombstone.
      if (isReplayed) {
        const reclaimed = yield* vault.use(records => reclaimSend(records, currentDraftId, now()));
        if (reclaimed === null) {
          return yield* refusedSave(draftId, { ok: false, reason: 'sending' });
        }
        return reclaimed;
      }
      if (version !== record.contentVersion) {
        return yield* refusedSave(draftId, { ok: false, reason: 'conflict', currentDraftId });
      }
      if (record.from === '') {
        return yield* usage(
          `The draft ${draftId} has no From address; set one with yozz draft --edit '${draftId}' --from <address>`,
        );
      }
      if (identity === undefined) {
        return yield* usage(
          `${record.from} is no longer one of your addresses; yozz whoami lists them`,
        );
      }
      if (recipientsOf(record).length === 0) {
        return yield* usage(`The draft ${draftId} has no recipients`);
      }
      const sendClaim = yield* claimFor({ identity, key, record, now: now() });
      // The message goes into the record, under compare-and-swap on the version named, before SMTP
      // sees it, so no other run or device can send it too.
      const claim = yield* vault.use(records => claimSend(records, draftId, sendClaim));
      if (!claim.ok) return yield* refusedSave(draftId, claim);
      return claim.handle;
    });
    const { send } = claimed.record;
    if (send === undefined) throw new Error('A claimed draft carries its send');

    const progress = yield* vault
      .use((records, files) => driveSend(effectsOf(records, files), claimed))
      .pipe(
        // Past the claim, so perhaps past SMTP: nothing can say it did not go out.
        Effect.catch(() =>
          Effect.flatMap(reportUrlOf('smtp.submit', submitFailure), report =>
            Effect.fail(
              new SendUnconfirmed({
                message: `The send of ${draftId} did not finish: ${UNCONFIRMED}`,
                ...report,
              }),
            ),
          ),
        ),
      );
    if (!progress.done && progress.reason === 'refused') {
      // The release moved the draft on, so sending it again names the version it is now.
      const released = yield* readDraft(draftId);
      const releasedDraftId = draftIdOf(key, released.record.contentVersion);
      return yield* new SendRefused({
        address: record.from,
        currentDraftId: releasedDraftId,
        message: `${record.from}: ${describeMailFailure(progress.error, identity?.smtp.host ?? record.from)}. Nothing went out; the draft is back as ${releasedDraftId}`,
        // A file this machine could not read is no server's fault.
        ...(progress.isFileUnreadable ? {} : yield* reportUrlOf('smtp.submit', progress.error)),
      });
    }
    if (!progress.done && progress.reason !== 'copy-pending') {
      return yield* new SendUnconfirmed({
        message: `The draft ${draftId} was sent, but ${UNCONFIRMED}`,
        ...(yield* reportUrlOf('smtp.submit', submitFailure)),
      });
    }

    // The next list syncs the address first, and finds the Sent copy.
    const mailbox = mail.mailboxes.find(({ address }) => address === record.from);
    if (mailbox !== undefined) yield* mail.markStale(mailbox);
    const { messageId } = send;
    if (!progress.done) {
      const step =
        send.target === 'vault' || isSendOnly(identity) ? 'vault.sent-copy' : 'imap.append';
      return yield* printSent({
        messageId,
        isReplayed,
        sentCopy: 'pending',
        pending: {
          sentCopyError: describeMailFailure(progress.error, identity?.imap?.host ?? record.from),
          ...(yield* reportUrlOf(step, progress.error)),
        },
      });
    }
    yield* printSent({
      messageId,
      isReplayed,
      sentCopy: progress.sentCopy.ok ? 'stored' : 'none',
    });
  },
  Effect.provide(MailboxLayer),
  reportFailure,
  reportsAs('send'),
);
