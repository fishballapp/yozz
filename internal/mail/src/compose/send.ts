import { renderHtml } from '@tanstack/markdown/html';
import {
  buildMessageParts,
  encodeAttachmentBody,
  encodeHeaderText,
  spliceMessage,
} from '@yozz.app/smtp';
import { MAX_CIPHERTEXT_BYTES } from '@yozz.app/vault-contract';
import { resolveFolders } from '../addresses/folder-names.ts';
import { type AddressRecord, isInbound } from '../addresses/record.ts';
import type { MailConnectionFailure, Result, RunTask } from '../connection.ts';
import { savedName } from '../threads/attachment-content.ts';
import { addressList, MAX_ATTACHMENT_BYTES } from './draft.ts';
import type { DraftRecord, FileReference, FrozenMessage } from './draft-record.ts';
import { MAIL_MARKDOWN } from './markdown.ts';

export type OutgoingMail = {
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  readonly subject: string;
  /** The markdown source, sent as the text part beside its rendered HTML. */
  readonly text: string;
  readonly messageId: string;
  readonly inReplyTo?: string;
  readonly references?: readonly string[];
  readonly attachments: readonly FileReference[];
};

/** To, Cc, Bcc, each once (case-insensitively; some servers reject a repeat). `RCPT TO` is where Bcc exists. */
export const envelopeRecipients = (
  mail: Pick<OutgoingMail, 'to' | 'cc' | 'bcc'>,
): readonly string[] => {
  const seen = new Set<string>();
  return [...mail.to, ...mail.cc, ...mail.bcc].filter(address => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export type SentCopyFailure = MailConnectionFailure | { readonly kind: 'no-sent-folder' };

/** The message with its files left out; with none, `head` is the whole message. */
export type OutgoingMessage = {
  readonly head: Uint8Array<ArrayBuffer>;
  readonly splices: FrozenMessage['splices'];
};

/** Strips RFC 2045 parenthesized comments linearly (respecting `\` escapes inside comments). */
const withoutMimeComments = (value: string): string => {
  let depth = 0;
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const character = value.charAt(index);
    if (depth > 0 && character === '\\') {
      index += 1;
      continue;
    }
    if (character === '(') {
      depth += 1;
      continue;
    }
    if (character === ')' && depth > 0) {
      depth -= 1;
      continue;
    }
    if (depth === 0) result += character;
  }
  return result;
};

/**
 * RFC 2046 §5.2.1 forbids base64 on `message/rfc822`, and `@yozz.app/smtp` base64-encodes every
 * attachment part. Sending `.eml` files and `message/rfc822` claims as `application/octet-stream`
 * preserves exact wire bytes without violating MIME or changing frozen send claims.
 */
const outgoingMimeTypeOf = (name: string, declared: string | undefined): string => {
  const mimeType = declared ?? 'application/octet-stream';
  const beforeParams = withoutMimeComments(mimeType).split(';', 1)[0] ?? '';
  const bareType = beforeParams
    .trim()
    .replace(/\s*\/\s*/gu, '/')
    .toLowerCase();
  if (bareType === 'message/rfc822' || savedName(name).toLowerCase().endsWith('.eml')) {
    return 'application/octet-stream';
  }
  return mimeType;
};

/** Built once and stored: a rebuild would mint a fresh Date header and boundary, and the recipient would see two messages. */
export const buildOutgoing = (
  record: AddressRecord,
  mail: OutgoingMail,
): Result<OutgoingMessage, MailConnectionFailure> => {
  const attachmentBytes = mail.attachments.reduce((sum, { size }) => sum + size, 0);
  if (attachmentBytes > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: { kind: 'error', detail: 'Attachments must total under 25 MiB.' } };
  }
  const { head, splices } = buildMessageParts({
    from: { address: record.address, name: record.senderName },
    to: mail.to,
    cc: mail.cc,
    subject: mail.subject,
    date: Temporal.Now.zonedDateTimeISO(),
    messageId: mail.messageId,
    text: mail.text,
    // A whole document: a bare fragment is what filters see from templating tools
    // (docs/knowledge/email-deliverability.md).
    // A named face too: with none, desktop Outlook sets the message in Times New Roman.
    html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><div style="font-family:Arial,Helvetica,sans-serif">${renderHtml(mail.text, MAIL_MARKDOWN)}</div></body></html>`,
    inReplyTo: mail.inReplyTo,
    references: mail.references,
    attachments: mail.attachments.map(({ name, mimeType }) => ({
      filename: name,
      mimeType: outgoingMimeTypeOf(name, mimeType),
    })),
  });
  return {
    ok: true,
    value: {
      head,
      splices: splices.map((at, index) => {
        const file = mail.attachments[index];
        if (file === undefined) throw new Error(`No file for attachment ${index}`);
        return { at, fileId: file.id };
      }),
    },
  };
};

/** `@yozz.app/vault`'s record: base64 of iv ‖ AES-GCM(tag) over the JSON of revision, key, plaintext. */
const fitsVaultRecord = (naturalKey: string, plaintext: string): boolean => {
  const sealedBytes =
    12 +
    16 +
    new TextEncoder().encode(
      JSON.stringify([String(Number.MAX_SAFE_INTEGER), naturalKey, plaintext]),
    ).length;
  return Math.ceil(sealedBytes / 3) * 4 <= MAX_CIPHERTEXT_BYTES;
};

type DraftFields = Pick<
  DraftRecord,
  'from' | 'to' | 'cc' | 'bcc' | 'subject' | 'body' | 'inReplyTo' | 'references' | 'attachments'
>;

/**
 * The claim that freezes a draft: the message built once, and where its Sent copy goes. A claim keeps
 * the message but for its files in the draft's vault record, so text too long for one record is said
 * here, before anything is written, rather than as a failed claim.
 */
export const claimOf = (
  identity: AddressRecord,
  draftKey: string,
  record: DraftFields,
  now: number,
): Result<NonNullable<DraftRecord['send']>, MailConnectionFailure> => {
  const messageId = `<${crypto.randomUUID()}@${record.from.slice(record.from.indexOf('@') + 1)}>`;
  const bcc = addressList(record.bcc);
  const built = buildOutgoing(identity, {
    to: addressList(record.to),
    cc: addressList(record.cc),
    bcc,
    subject: record.subject,
    text: record.body,
    messageId,
    ...(record.inReplyTo === undefined ? {} : { inReplyTo: record.inReplyTo }),
    ...(record.references === undefined ? {} : { references: record.references }),
    attachments: record.attachments ?? [],
  });
  if (!built.ok) return built;
  const send = {
    messageId,
    opId: crypto.randomUUID(),
    state: 'submitting',
    claimedAt: now,
    message: {
      head: built.value.head.toBase64(),
      splices: built.value.splices,
      ...(bcc.length === 0 ? {} : { bcc: [...bcc] }),
    },
    // The logical folder; the name is resolved against LIST at copy time.
    target: isInbound(identity) ? { account: identity.address, folder: 'sent' } : 'vault',
  } satisfies NonNullable<DraftRecord['send']>;
  // The record at its largest, as phase (2) leaves it: if that fits, every write before it does.
  const claimed = {
    ...record,
    contentVersion: Number.MAX_SAFE_INTEGER,
    updatedAt: now,
    send: {
      ...send,
      locator: {
        account: record.from,
        folder: 'sent',
        uidValidity: 2 ** 32,
        uid: 2 ** 32,
      },
    },
  };
  if (!fitsVaultRecord(draftKey, JSON.stringify(claimed))) {
    return {
      ok: false,
      error: {
        kind: 'error',
        detail: 'This message’s text is too long to send. Shorten it or trim the quoted thread.',
      },
    };
  }
  return { ok: true, value: send };
};

/** Each file's bytes when a step needs them, by id; `null` or a throw means it cannot be read. */
export type ReadFile = (fileId: string) => Promise<Uint8Array | null>;

/** The bytes a frozen message always was: the head with each file's body at its splice. */
export const assembleMessage = async (
  message: FrozenMessage,
  readFile: ReadFile,
  nameOf: (fileId: string) => string,
): Promise<Result<Uint8Array, MailConnectionFailure>> => {
  const unreadable = (fileId: string) =>
    ({
      ok: false,
      error: { kind: 'error', detail: `Couldn’t download ${nameOf(fileId)}` },
    }) as const;
  const bodies: Uint8Array[] = [];
  for (const { fileId } of message.splices) {
    const file = await readFile(fileId).catch(() => null);
    if (file === null) return unreadable(fileId);
    bodies.push(encodeAttachmentBody(file));
  }
  return {
    ok: true,
    value: spliceMessage(
      {
        head: Uint8Array.fromBase64(message.head),
        splices: message.splices.map(({ at }) => at),
      },
      bodies,
    ),
  };
};

/**
 * The Sent copy of `bytes`: the same message with a `Bcc` line in front, so the copy records who was
 * blind-copied. Never for SMTP, which would tell every recipient. In front of the assembled bytes, so
 * no file's splice offset moves.
 */
export const withBccLine = (bytes: Uint8Array, bcc: readonly string[] | undefined): Uint8Array => {
  if (bcc === undefined || bcc.length === 0) return bytes;
  const list = bcc.join(', ');
  // 7-bit either way: an address that is not ASCII (SMTPUTF8) goes as encoded words, not as raw bytes.
  const line = /^[\x20-\x7e]*$/.test(list)
    ? encodeHeaderText(`Bcc: ${list}`)
    : `Bcc: ${encodeHeaderText(list)}`;
  const head = new TextEncoder().encode(`${line}\r\n`);
  const copy = new Uint8Array(head.length + bytes.length);
  copy.set(head);
  copy.set(bytes, head.length);
  return copy;
};

/**
 * The submission's end was written and its answer never read: the server may have taken the
 * message, so it is neither sent nor refused. Every other failure happened before the end of
 * `DATA`, when nothing can have gone out.
 */
export const isUnconfirmedSubmission = (failure: MailConnectionFailure): boolean =>
  failure.kind === 'smtp' && failure.reason.kind === 'unconfirmed';

type SentCopyLookup =
  | { readonly kind: 'no-sent-folder' }
  | { readonly kind: 'absent'; readonly sent: string }
  | { readonly kind: 'stored'; readonly locator: { uidValidity: number; uid: number } | null };

/**
 * Searches the folder for its own Message-ID before appending, so a later run finds a copy that
 * landed. Message-ID, not `X-Yozz-Draft`: Forward Email indexes only the headers IMAP names.
 */
export const storeSentCopy = async (
  run: RunTask,
  bytes: Uint8Array,
  messageId: string,
): Promise<Result<{ uidValidity: number; uid: number } | null, SentCopyFailure>> => {
  const lookup = await run<SentCopyLookup>({
    priority: 'user',
    effect: 'read',
    retry: true,
    run: async client => {
      const folders = await resolveFolders(client);
      if (!folders.ok) return folders;
      const sent = folders.value.sent;
      if (sent === undefined) return { ok: true, value: { kind: 'no-sent-folder' } };
      const selected = await client.select(sent);
      if (!selected.ok) return { ok: false, error: { kind: 'imap', reason: selected.reason } };
      const found = await client.uidSearch({
        key: 'HEADER',
        header: 'Message-ID',
        value: messageId,
      });
      // A server that refuses the search gets the copy anyway; a lost connection gets a new search.
      if (!found.ok && found.reason.kind !== 'no' && found.reason.kind !== 'bad') {
        return { ok: false, error: { kind: 'imap', reason: found.reason } };
      }
      const already = found.ok ? found.value.at(-1) : undefined;
      if (already === undefined) return { ok: true, value: { kind: 'absent', sent } };
      const uidValidity = selected.value.uidValidity;
      return {
        ok: true,
        value: {
          kind: 'stored',
          locator: uidValidity === null ? null : { uidValidity, uid: already },
        },
      };
    },
  });
  if (!lookup.ok) return lookup;
  if (lookup.value.kind === 'no-sent-folder') {
    return { ok: false, error: { kind: 'no-sent-folder' } };
  }
  if (lookup.value.kind === 'stored') return { ok: true, value: lookup.value.locator };
  const { sent } = lookup.value;
  return run({
    priority: 'user',
    effect: 'write',
    // A server can go on storing an upload after its connection is lost, so a search on a new one
    // would miss the copy and upload a second.
    retry: false,
    run: async client => {
      const appended = await client.append(sent, bytes, ['\\Seen']);
      if (!appended.ok) return { ok: false, error: { kind: 'imap', reason: appended.reason } };
      return { ok: true, value: appended.value };
    },
  });
};
