import { MAX_ATTACHMENT_BYTES, ownerMailboxFor } from '@yozz.app/mail/compose/draft';
import {
  type DraftRecord,
  draftIdOf,
  type FileReference,
} from '@yozz.app/mail/compose/draft-record';
import { createDraft, replaceDraft } from '@yozz.app/mail/compose/draft-vault';
import { type SeedRequest, seedFor } from '@yozz.app/mail/compose/seed';
import { attachmentKindOf } from '@yozz.app/mail/threads/attachments';
import { withBodies } from '@yozz.app/mail/threads/body-state';
import { type Attachment, isServerCopy } from '@yozz.app/mail/threads/thread';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import * as Option from 'effect/Option';
import * as Path from 'effect/Path';
import * as Stdio from 'effect/Stdio';
import * as Stream from 'effect/Stream';
import { draftSending, notFound, reportFailure, usage } from '../errors.ts';
import { locate } from '../mail/locate.ts';
import { Mailbox, MailboxLayer, mailServerError } from '../mail/mailbox.ts';
import { failedOf } from '../mail/rows.ts';
import { printJson } from '../output.ts';
import { reportsAs } from '../report-url.ts';
import { Settings } from '../settings.ts';
import { Vault } from '../vault/vault.ts';
import {
  claimFor,
  conflictOf,
  draftJson,
  goneDraft,
  identityOf,
  readDraft,
  refusedSave,
  splitQuote,
} from './drafts.ts';

// RFC 5322 §3.6.4 msg-id: `<dot-atom-text@(dot-atom-text|no-fold-literal)>`.
// `no-fold-literal` excludes `<`, `>`, `@`, `[`, `\` and `]` from printable ASCII (0x21..0x7e).
const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]";
const DOT_ATOM_TEXT = `${ATEXT}+(?:\\.${ATEXT}+)*`;
const NO_FOLD_LITERAL = '\\[[\\x21-\\x3b\\x3d\\x3f\\x41-\\x5a\\x5e-\\x7e]+\\]';
const MESSAGE_ID_PATTERN = new RegExp(
  `^<${DOT_ATOM_TEXT}@(?:${DOT_ATOM_TEXT}|${NO_FOLD_LITERAL})>$`,
  'u',
);
// RFC 5322 §2.1.1 998-octet line limit minus `'In-Reply-To: '.length` (13); `formatHeaders` does not fold it.
const MAX_MESSAGE_ID_LENGTH = 985;

const isValidMessageId = (value: string): boolean =>
  value.length <= MAX_MESSAGE_ID_LENGTH && MESSAGE_ID_PATTERN.test(value);

/** The types a picked file is sent as, by extension; anything else goes as octet-stream, as in the composer. */
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.ics': 'text/calendar',
  '.json': 'application/json',
  '.zip': 'application/zip',
};

/** `--text`: markdown as given, `@file` read from a file, `-` read from stdin. */
const readText = Effect.fnUntraced(function* (text: string) {
  if (text === '-') {
    const { stdin } = yield* Stdio.Stdio;
    return yield* Stream.mkString(Stream.decodeText(stdin)).pipe(
      Effect.mapError(({ message }) => usage(`--text - could not read stdin: ${message}`)),
    );
  }
  if (!text.startsWith('@')) return text;
  const file = text.slice(1);
  return yield* (yield* FileSystem.FileSystem)
    .readFileString(file)
    .pipe(Effect.mapError(({ message }) => usage(`--text could not read ${file}: ${message}`)));
});

const readAttachment = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = yield* fs
    .readFile(file)
    .pipe(Effect.mapError(({ message }) => usage(`--attach could not read ${file}: ${message}`)));
  const mimeType = MIME_TYPES[path.extname(file).toLowerCase()];
  return {
    name: path.basename(file),
    size: content.length,
    kind: attachmentKindOf(mimeType ?? 'application/octet-stream'),
    ...(mimeType !== undefined && { mimeType }),
    content: new Uint8Array(content),
  } satisfies Attachment;
});

/** A file about to upload, under an id of its own: a retried `yozz draft` takes a new one. */
type StagedFile = FileReference & Readonly<{ content: Uint8Array<ArrayBuffer> }>;

/** The file ready to upload; none for an attachment that came without its bytes. */
const staged = ({ name, size, kind, mimeType, content }: Attachment): readonly StagedFile[] =>
  content === undefined
    ? []
    : [{ id: crypto.randomUUID(), name, size, kind, ...(mimeType && { mimeType }), content }];

/** Files kept, then files added; a name added again replaces the one kept, as the composer's picker does. */
const withAdded = (kept: readonly FileReference[], added: readonly StagedFile[]) => {
  const attachments = [
    ...kept.filter(({ name }) => !added.some(file => file.name === name)),
    ...added.map(({ content: _content, ...reference }): FileReference => reference),
  ];
  const totalBytes = attachments.reduce((total, { size }) => total + size, 0);
  return totalBytes > MAX_ATTACHMENT_BYTES
    ? Effect.fail(usage('Attachments must total under 25 MiB'))
    : Effect.succeed(attachments);
};

/**
 * The threads, with `messageId`'s body read in (from the cache, else the server), so the quote holds
 * its text and a forward its attachments' bytes, and the mailboxes whose server failed, whose cache
 * the seed was read from. An id the cache doesn't hold is found on the server, as `read` finds it.
 */
const threadsWithBody = Effect.fnUntraced(function* (messageId: string) {
  const mail = yield* Mailbox;
  const { threads, failed, everyFailed } = yield* locate({ ids: [messageId], force: false });
  const message = threads
    .flatMap(({ messages }) => messages)
    .find(candidate => candidate.id === messageId && !candidate.isDraft);
  if (message === undefined) {
    if (everyFailed !== null) return yield* everyFailed;
    return yield* notFound(
      `No message ${messageId} can be answered; only recent mail is cached, so search with yozz list --query`,
    );
  }
  const copy = (message.locations ?? []).find(isServerCopy);
  const mailbox = mail.mailboxes.find(({ address }) => address === copy?.mailbox);
  // Sent mail the vault holds: its text is already here, and it has no attachments.
  if (copy === undefined || mailbox === undefined) return { threads, failed };
  const fetched = yield* mail.fetchBody(mailbox, copy, message.rawSize);
  if (!fetched.ok) {
    return yield* yield* mailServerError(mailbox, fetched.error, {
      operation: 'imap.fetch',
      folderRole: copy.folder,
    });
  }
  const { paragraphs, html, hasTextPart, inlineImagesTruncated, attachments } = fetched.value;
  return {
    threads: withBodies(threads, {
      [message.id]: {
        status: 'loaded',
        body: paragraphs,
        html,
        hasTextPart,
        inlineImagesTruncated,
        attachments,
      },
    }),
    failed,
  };
});

/** What the flags say of the draft, `--text` read and `--attach` staged. */
type GivenFields = Readonly<{
  from: Option.Option<string>;
  to: Option.Option<string>;
  cc: Option.Option<string>;
  bcc: Option.Option<string>;
  subject: Option.Option<string>;
  text: Option.Option<string>;
  added: readonly StagedFile[];
}>;

/** The draft `draftId` names, with only the fields given changed. */
const editedDraft = Effect.fnUntraced(function* (
  draftId: string,
  { from, to, cc, bcc, subject, text, added }: GivenFields,
) {
  const { identities } = yield* Mailbox;
  const { key, version, record } = yield* readDraft(draftId);
  if (record.deletedAt !== undefined) return yield* goneDraft(draftId, record);
  // Whatever its age: a claim left behind may have reached SMTP, and an edit would clear it.
  if (record.send !== undefined || record.unconfirmedSend !== undefined) {
    return yield* draftSending(
      `The draft ${draftId} holds a send that is in flight or unsettled; settle it in mail.yozz.app before editing`,
    );
  }
  if (version !== record.contentVersion) {
    return yield* conflictOf(draftId, draftIdOf(key, record.contentVersion));
  }
  if ([from, to, cc, bcc, subject, text].every(Option.isNone) && added.length === 0) {
    return yield* usage('Give at least one field to change');
  }
  if (Option.isNone(from) && record.from === '') {
    return yield* usage(
      'The draft has no From address yet; pass --from, one of your addresses (yozz whoami lists them)',
    );
  }
  const identity = yield* identityOf(
    identities,
    Option.getOrElse(from, () => record.from),
  );
  const {
    contentVersion: _version,
    send: _send,
    unconfirmedSend: _unconfirmed,
    sentMessageId: _sent,
    deletedAt: _deleted,
    ...kept
  } = record;
  const content: Omit<DraftRecord, 'contentVersion'> = {
    ...kept,
    from: identity.address,
    to: Option.getOrElse(to, () => record.to),
    cc: Option.getOrElse(cc, () => record.cc),
    bcc: Option.getOrElse(bcc, () => record.bcc),
    subject: Option.getOrElse(subject, () => record.subject),
    // The quote stays: `--text` is what you wrote above it.
    body: Option.match(text, {
      onNone: () => record.body,
      onSome: written => `${written}${splitQuote(record.body).quote}`,
    }),
    attachments: yield* withAdded(record.attachments ?? [], added),
  };
  return { identity, key, content, toUpload: added, readFrom: {} };
});

/** A reply, reply-all or forward seeded as the web app's buttons seed it, or a new message. */
const startedDraft = Effect.fnUntraced(function* (
  request: SeedRequest | null,
  externalInReplyTo: string | undefined,
  { from, to, cc, bcc, subject, text, added }: GivenFields,
) {
  const mail = yield* Mailbox;
  const { identities } = mail;
  const read = request === null ? null : yield* threadsWithBody(request.messageId);
  const threads = read?.threads ?? [];
  const seed =
    request === null
      ? {}
      : seedFor(
          request,
          threads,
          identities,
          identities.map(({ address }) => address),
        );
  const address = Option.getOrUndefined(from) ?? seed.identityId;
  if (address === undefined) {
    return yield* usage(
      request === null
        ? 'A new message needs --from, one of your addresses; yozz whoami lists them'
        : 'That message was not delivered to one of your addresses, so --from is needed, one of your addresses; yozz whoami lists them',
    );
  }
  const identity = yield* identityOf(identities, address);

  const forwarded = seed.attachments ?? [];
  const missing = forwarded.find(({ content, fileId }) => !content && !fileId);
  if (missing !== undefined) {
    return yield* usage(
      `The attachment ${missing.name} came without its bytes, so it can't be forwarded`,
    );
  }
  // A file already in R2 (a forward of a send-only Sent message) is named again, not copied.
  const alreadyStored = forwarded.flatMap(({ fileId, name, size, kind, mimeType }) =>
    fileId ? [{ id: fileId, name, size, kind, ...(mimeType && { mimeType }) }] : [],
  );
  const toUpload = [...forwarded.flatMap(staged), ...added];

  const isReply = request !== null && request.kind !== 'forward';
  const threadId = isReply
    ? threads.find(({ messages }) => messages.some(({ id }) => id === request.messageId))?.id
    : undefined;
  const ownerAccount = ownerMailboxFor(threads, seed.inReplyTo, identity.address);
  const inReplyTo = externalInReplyTo ?? seed.inReplyTo;
  const references = externalInReplyTo !== undefined ? [externalInReplyTo] : seed.references;
  const content: Omit<DraftRecord, 'contentVersion'> = {
    from: identity.address,
    to: Option.getOrUndefined(to) ?? seed.to ?? '',
    cc: Option.getOrUndefined(cc) ?? seed.cc ?? '',
    bcc: Option.getOrUndefined(bcc) ?? '',
    subject: Option.getOrUndefined(subject) ?? seed.subject ?? '',
    // You write above the quote.
    body: `${Option.getOrElse(text, () => '')}${seed.body ?? ''}`,
    ...(inReplyTo !== undefined && { inReplyTo }),
    ...(references !== undefined && { references: [...references] }),
    ...(threadId !== undefined && { threadId }),
    // Fixed at creation: the sending address may have no mailbox of its own.
    ...(ownerAccount !== undefined && { ownerAccount }),
    attachments: yield* withAdded(alreadyStored, toUpload),
  };
  return {
    identity,
    // Only for the claim checked before saving: `createDraft` gives the draft its own.
    key: crypto.randomUUID(),
    content,
    toUpload,
    /** What the seed was read from, as `read` says it: how old each mailbox's cache is, and which failed. */
    readFrom:
      read === null
        ? {}
        : { syncedAt: yield* mail.syncedAt(mail.mailboxes), ...failedOf(read.failed) },
  };
});

type DraftArgs = Readonly<{
  reply: Option.Option<string>;
  replyAll: Option.Option<string>;
  forward: Option.Option<string>;
  inReplyTo: Option.Option<string>;
  edit: Option.Option<string>;
  from: Option.Option<string>;
  to: Option.Option<string>;
  cc: Option.Option<string>;
  bcc: Option.Option<string>;
  subject: Option.Option<string>;
  text: Option.Option<string>;
  attach: readonly string[];
}>;

export const runDraft = Effect.fn('compose.draft')(
  function* ({ reply, replyAll, forward, inReplyTo, edit, attach, ...fields }: DraftArgs) {
    const seedRequests = (
      [
        ['reply', reply],
        ['reply-all', replyAll],
        ['forward', forward],
      ] as const
    ).flatMap(([kind, messageId]): SeedRequest[] =>
      Option.isSome(messageId) ? [{ kind, messageId: messageId.value }] : [],
    );
    const modeCount =
      seedRequests.length + (Option.isSome(edit) ? 1 : 0) + (Option.isSome(inReplyTo) ? 1 : 0);
    if (modeCount > 1) {
      return yield* usage('Give one of --reply, --reply-all, --forward, --in-reply-to and --edit');
    }
    const externalInReplyTo = Option.getOrUndefined(inReplyTo);
    if (externalInReplyTo !== undefined && !isValidMessageId(externalInReplyTo)) {
      return yield* usage(
        `${JSON.stringify(externalInReplyTo)} is not a valid Message-ID: expected a single bare <id@domain> with no mid/ prefix`,
      );
    }
    // Validate before reading files or building MailboxLayer (which opens the vault and lists addresses).
    yield* Effect.gen(function* () {
      const vault = yield* Vault;
      const { webUrl } = yield* Settings;
      const now = yield* Clock.currentTimeMillis;
      const given: GivenFields = {
        ...fields,
        text: yield* Effect.transposeOption(Option.map(fields.text, readText)),
        added: (yield* Effect.forEach(attach, readAttachment)).flatMap(staged),
      };

      const { identity, key, content, toUpload, readFrom } = Option.isSome(edit)
        ? yield* editedDraft(edit.value, given)
        : yield* startedDraft(seedRequests[0] ?? null, externalInReplyTo, given);
      // Refused here rather than at send: what draft prints is what send can send.
      yield* claimFor({ identity, key, record: content, now });
      // Before the record that names them, so no record names a file R2 does not hold.
      yield* Effect.forEach(
        toUpload,
        file => vault.use((_records, files) => files.put(file.id, file.content)),
        { discard: true },
      );
      const saved = yield* vault.use(records =>
        Option.isSome(edit)
          ? replaceDraft(records, edit.value, content, now)
          : createDraft(records, content, now),
      );
      if (!saved.ok) {
        return yield* refusedSave(
          Option.getOrElse(edit, () => 'the new draft'),
          saved,
        );
      }
      const { draftKey, record } = saved.handle;
      yield* printJson({ ...draftJson({ webUrl, key: draftKey, record }), ...readFrom });
    }).pipe(Effect.provide(MailboxLayer));
  },
  reportFailure,
  reportsAs('draft'),
);
