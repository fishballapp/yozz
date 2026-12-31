import type { AddressRecord } from '@yozz.app/mail/addresses/record';
import { BODY_CHARS, clip } from '@yozz.app/mail/agent-budgets';
import { addressList } from '@yozz.app/mail/compose/draft';
import {
  DRAFT_RECORD_TYPE,
  type DraftRecord,
  draftIdOf,
  parseDraftId,
  parseDraftRecord,
} from '@yozz.app/mail/compose/draft-record';
import type { SaveOutcome } from '@yozz.app/mail/compose/draft-vault';
import { claimOf } from '@yozz.app/mail/compose/send';
import { describeMailFailure } from '@yozz.app/mail/describe-failure';
import { mimeTypeOf } from '@yozz.app/mail/threads/attachments';
import { draftMessageIdOf, messageIdOf } from '@yozz.app/mail/threads/thread';
import * as Effect from 'effect/Effect';
import {
  Conflict,
  draftSending,
  networkError,
  notFound,
  usage,
  vaultUnreadable,
} from '../errors.ts';
import { field, LINE_CHARS, NOTICE, untrusted } from '../mail/rows.ts';
import { Vault } from '../vault/vault.ts';

// What `draft` and `send` share: reading a draft by its versioned id, printing it, and building the
// message it sends. `discard` takes the errors a draft id can meet.

export const notADraftId = (text: string) =>
  usage(`${text} is not a draftId: it is <key>@<version>, as yozz draft prints it`);

/** The draft a versioned id names, at whatever version it is now; `NotFound` when there is none. */
export const readDraft = Effect.fn('compose.readDraft')(function* (draftId: string) {
  const parsed = parseDraftId(draftId);
  if (parsed === null) return yield* notADraftId(draftId);
  const opened = yield* (yield* Vault).use(records => records.get(DRAFT_RECORD_TYPE, parsed.key));
  if (opened === null) return yield* notFound(`There is no draft ${draftId}`);
  const record = parseDraftRecord(opened.plaintext);
  if (record === null) {
    return yield* vaultUnreadable(
      `The draft ${draftId} is in a shape this version of yozz can't read`,
    );
  }
  return { key: parsed.key, version: parsed.version, record };
});

/** Why a tombstoned draft can't be used: it went out, or it was thrown away. */
export const goneDraft = (draftId: string, { sentMessageId }: DraftRecord) =>
  notFound(
    `The draft ${draftId} was ${sentMessageId === undefined ? 'discarded' : 'sent already'}`,
  );

/** A draft that moved on since `draftId`, naming its newest version and how to read it. */
export const conflictOf = (draftId: string, currentDraftId: string) =>
  new Conflict({
    message: `The draft changed since ${draftId}: its newest version is ${currentDraftId}. Read it with yozz read '${currentDraftId}' before sending`,
    currentDraftId,
  });

/** A refused draft write, as the error the CLI prints. */
export const refusedSave = (
  draftId: string,
  outcome: Exclude<SaveOutcome, { readonly ok: true }>,
) => {
  if (outcome.reason === 'sending') {
    return draftSending(
      `The draft ${draftId} is being sent, or waits for you to settle a send in mail.yozz.app`,
    );
  }
  if (outcome.reason === 'offline') {
    return networkError('The draft could not be saved: YOZZ could not be reached');
  }
  return outcome.currentDraftId === null
    ? notFound(`There is no draft ${draftId}`)
    : conflictOf(draftId, outcome.currentDraftId);
};

/** Where `seedFor`'s quote begins: the line `quoteForReply` opens it with. */
const QUOTE_START = /\n\nOn [^\n]* wrote:\n/u;

/** The body as written above the quote, and the quote of the mail answered or passed on. */
export const splitQuote = (body: string) => {
  const quoteAt = body.search(QUOTE_START);
  return quoteAt === -1
    ? { text: body, quote: '' }
    : { text: body.slice(0, quoteAt), quote: body.slice(quoteAt) };
};

/** The address to send as, when it is one of the account's. */
export const identityOf = (identities: readonly AddressRecord[], address: string) => {
  const identity = identities.find(candidate => candidate.address === address);
  return identity === undefined
    ? Effect.fail(
        usage(`${JSON.stringify(address)} is not one of your addresses; yozz whoami lists them`),
      )
    : Effect.succeed(identity);
};

/**
 * The claim `send` writes: the composer's own (`claimOf`). Text too long for the record is said here,
 * so `draft` can refuse before anything is saved.
 */
export const claimFor = ({
  identity,
  key,
  record,
  now,
}: Readonly<{
  identity: AddressRecord;
  key: string;
  record: Parameters<typeof claimOf>[2];
  now: number;
}>) => {
  const claim = claimOf(identity, key, record, now);
  return claim.ok
    ? Effect.succeed(claim.value)
    : Effect.fail(usage(describeMailFailure(claim.error, identity.address)));
};

/**
 * The draft whole, as `draft` prints it: exactly what `send` sends. What may have come from mail
 * (the subject a reply takes, the quote, a forward's attachment names) sits under `untrusted`.
 */
export const draftJson = ({
  webUrl,
  key,
  record,
}: Readonly<{ webUrl: string; key: string; record: DraftRecord }>) => {
  const { text, quote } = splitQuote(record.body);
  const addressesIn = (value: string) => addressList(value).map(untrusted);
  return {
    notice: NOTICE,
    draft: {
      id: draftMessageIdOf(key),
      draftId: draftIdOf(key, record.contentVersion),
      url: `${webUrl}/m/drafts?compose=${encodeURIComponent(`draft:${key}`)}`,
      from: record.from,
      to: addressesIn(record.to),
      cc: addressesIn(record.cc),
      bcc: addressesIn(record.bcc),
      text: untrusted(text),
      attachments: (record.attachments ?? []).map(({ mimeType, size, name }) => ({
        type: mimeTypeOf(mimeType),
        size,
        untrusted: { name: field(name, LINE_CHARS) },
      })),
      ...(record.threadId !== undefined && { threadId: record.threadId }),
      ...(record.inReplyTo !== undefined && { inReplyTo: messageIdOf(record.inReplyTo) }),
      untrusted: {
        subject: field(record.subject, LINE_CHARS),
        ...(quote !== '' && { quote: untrusted(clip(quote, BODY_CHARS)) }),
      },
    },
  };
};
