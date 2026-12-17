import { renderHtml } from '@tanstack/markdown/html';
import * as Smtp from '@yozz.app/smtp';
import { estimateSealedRecordBytes } from '@yozz.app/vault';
import { MAX_CIPHERTEXT_BYTES } from '@yozz.app/vault-contract/constants';
import { resolveFolders } from '../addresses/folder-names.ts';
import { type AddressRecord, isInbound } from '../addresses/record.ts';
import type { MailConnectionFailure } from '../connection.ts';
import * as Connection from '../connection.ts';
import { addressList } from '../message/address-list.ts';
import { savedName } from '../message/file-name.ts';
import type { FileReference } from '../message/file-reference.ts';
import { MAX_ATTACHMENT_BYTES } from './draft.ts';
import type { DraftRecord, FrozenMessage } from './draft-record.ts';
import { MAIL_MARKDOWN } from './markdown.ts';

const UTF8_ENCODER = new TextEncoder();
const DEFAULT_MIME_TYPE = 'application/octet-stream';

export type OutgoingMail = Readonly<
  Record<'to' | 'cc' | 'bcc', readonly string[]> &
    Record<'subject' | 'text' | 'messageId', string> & {
      inReplyTo?: string;
      references?: readonly string[];
      attachments: readonly FileReference[];
    }
>;
export type SentCopyFailure = MailConnectionFailure | { readonly kind: 'no-sent-folder' };
/** The message with its files left out; with none, `head` is the whole message. */
export type OutgoingMessage = Readonly<{
  head: Uint8Array<ArrayBuffer>;
  splices: FrozenMessage['splices'];
}>;
/** `null` or a throw means the file cannot be read. */
export type ReadFile = (fileId: string) => Promise<Uint8Array | null>;

/** Each once, as some servers reject a repeat. `RCPT TO` is the only place SMTP carries Bcc. */
export const envelopeRecipients = (
  mail: Pick<OutgoingMail, 'to' | 'cc' | 'bcc'>,
): readonly string[] => {
  const seen = new Set<string>();
  return [...mail.to, ...mail.cc, ...mail.bcc].filter(address => {
    const addressKey = address.toLowerCase();
    if (seen.has(addressKey)) return false;
    seen.add(addressKey);
    return true;
  });
};

/** RFC 5322 comments nest, and a backslash inside one escapes the character after it. */
const withoutComments = (headerValue: string): string => {
  let commentDepth = 0;
  let uncommented = '';
  for (let index = 0; index < headerValue.length; index += 1) {
    const character = headerValue.charAt(index);
    if (commentDepth > 0 && character === '\\') {
      index += 1;
    } else if (character === '(') {
      commentDepth += 1;
    } else if (character === ')' && commentDepth > 0) {
      commentDepth -= 1;
    } else if (commentDepth === 0) {
      uncommented += character;
    }
  }
  return uncommented;
};

const mimeEssenceOf = (mimeType: string): string =>
  (withoutComments(mimeType).split(';', 1)[0] ?? '')
    .trim()
    .replace(/\s*\/\s*/gu, '/')
    .toLowerCase();

/** RFC 2046 §5.2.1 forbids base64 on `message/rfc822`, and `@yozz.app/smtp` base64-encodes every part. */
const outgoingMimeTypeOf = (name: string, declared = DEFAULT_MIME_TYPE): string =>
  mimeEssenceOf(declared) === 'message/rfc822' || savedName(name).toLowerCase().endsWith('.eml')
    ? DEFAULT_MIME_TYPE
    : declared;

/** Built once and stored: a rebuild would mint a fresh Date and boundary, so a resend would be a second message. */
export const buildOutgoing = (
  sender: AddressRecord,
  mail: OutgoingMail,
): Connection.Result<OutgoingMessage, MailConnectionFailure> => {
  if (
    mail.attachments.reduce((totalBytes, { size }) => totalBytes + size, 0) > MAX_ATTACHMENT_BYTES
  ) {
    return Connection.errFail('Attachments must total under 25 MiB.');
  }
  const { head, splices } = Smtp.buildMessageParts({
    from: { address: sender.address, name: sender.senderName },
    to: mail.to,
    cc: mail.cc,
    subject: mail.subject,
    date: Temporal.Now.zonedDateTimeISO(),
    messageId: mail.messageId,
    text: mail.text,
    // A whole document, as filters distrust a bare fragment (docs/knowledge/email-deliverability.md),
    // and a named face, without which desktop Outlook sets Times New Roman.
    html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><div style="font-family:Arial,Helvetica,sans-serif">${renderHtml(mail.text, MAIL_MARKDOWN)}</div></body></html>`,
    inReplyTo: mail.inReplyTo,
    references: mail.references,
    attachments: mail.attachments.map(({ name, mimeType }) => ({
      filename: name,
      mimeType: outgoingMimeTypeOf(name, mimeType),
    })),
  });
  return Connection.ok({
    head,
    splices: splices.map((at, index) => {
      const file = mail.attachments[index];
      if (!file) throw new Error(`No file for attachment ${index}`);
      return { at, fileId: file.id };
    }),
  });
};

type DraftFields = Pick<
  DraftRecord,
  'from' | 'to' | 'cc' | 'bcc' | 'subject' | 'body' | 'inReplyTo' | 'references' | 'attachments'
>;
/**
 * The claim that freezes a draft: the message built once, and where its Sent copy goes. Text too long
 * for one vault record is refused here, before anything is written.
 */
export const claimOf = (
  sender: AddressRecord,
  draftKey: string,
  draft: DraftFields,
  now: number,
): Connection.Result<NonNullable<DraftRecord['send']>, MailConnectionFailure> => {
  const messageId = `<${crypto.randomUUID()}@${draft.from.slice(draft.from.indexOf('@') + 1)}>`;
  const bcc = addressList(draft.bcc);
  const built = buildOutgoing(sender, {
    to: addressList(draft.to),
    cc: addressList(draft.cc),
    bcc,
    subject: draft.subject,
    text: draft.body,
    messageId,
    ...(draft.inReplyTo !== undefined && { inReplyTo: draft.inReplyTo }),
    ...(draft.references !== undefined && { references: draft.references }),
    attachments: draft.attachments ?? [],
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
      ...(bcc.length > 0 && { bcc: [...bcc] }),
    },
    target: isInbound(sender) ? { account: sender.address, folder: 'sent' } : 'vault',
  } satisfies NonNullable<DraftRecord['send']>;
  // The widest record this send can become, so that no later state outgrows the vault's cap.
  const claimed = {
    ...draft,
    contentVersion: Number.MAX_SAFE_INTEGER,
    updatedAt: now,
    send: {
      ...send,
      locator: { account: draft.from, folder: 'sent', uidValidity: 2 ** 32, uid: 2 ** 32 },
    },
  };
  const sealedBytes = estimateSealedRecordBytes({
    naturalKey: draftKey,
    plaintext: JSON.stringify(claimed),
  });
  if (sealedBytes > MAX_CIPHERTEXT_BYTES) {
    return Connection.errFail(
      'This message’s text is too long to send. Shorten it or trim the quoted thread.',
    );
  }
  return Connection.ok(send);
};

export const assembleMessage = async (
  message: FrozenMessage,
  readFile: ReadFile,
  nameOf: (fileId: string) => string,
): Promise<Connection.Result<Uint8Array, MailConnectionFailure>> => {
  const bodies: Uint8Array[] = [];
  for (const { fileId } of message.splices) {
    const file = await readFile(fileId).catch(() => null);
    if (!file) return Connection.errFail(`Couldn’t download ${nameOf(fileId)}`);
    bodies.push(Smtp.encodeAttachmentBody(file));
  }
  return Connection.ok(
    Smtp.spliceMessage(
      {
        head: Uint8Array.fromBase64(message.head),
        splices: message.splices.map(splice => splice.at),
      },
      bodies,
    ),
  );
};

/**
 * The Sent copy of `bytes`, which records who was blind-copied. Never for SMTP, which would tell
 * every recipient.
 */
export const withBccLine = (bytes: Uint8Array, bcc?: readonly string[]): Uint8Array => {
  if (!bcc?.length) return bytes;
  const recipients = bcc.join(', ');
  // 7-bit either way: an address that is not ASCII (SMTPUTF8) goes as encoded words, not raw bytes.
  const headerLine = /^[\x20-\x7e]*$/.test(recipients)
    ? Smtp.encodeHeaderText(`Bcc: ${recipients}`)
    : `Bcc: ${Smtp.encodeHeaderText(recipients)}`;
  const headerBytes = UTF8_ENCODER.encode(`${headerLine}\r\n`);
  const messageWithBcc = new Uint8Array(headerBytes.length + bytes.length);
  messageWithBcc.set(headerBytes);
  messageWithBcc.set(bytes, headerBytes.length);
  return messageWithBcc;
};

/**
 * The message's end was written and its answer never read: the server may have taken it, so it is
 * neither sent nor refused. After every other failure nothing can have gone out.
 */
export const isUnconfirmedSubmission = (failure: MailConnectionFailure) =>
  failure.kind === 'smtp' && failure.reason.kind === 'unconfirmed';

type Lookup =
  | { readonly kind: 'no-sent-folder' }
  | { readonly kind: 'absent'; readonly sent: string }
  | { readonly kind: 'stored'; readonly locator: { uidValidity: number; uid: number } | null };

/** Searches for its own Message-ID before appending, so a later run finds a copy that landed. */
export const storeSentCopy = async (
  run: Connection.RunTask,
  bytes: Uint8Array,
  messageId: string,
): Promise<Connection.Result<{ uidValidity: number; uid: number } | null, SentCopyFailure>> => {
  const lookup = await Connection.runSafe<Lookup>(
    run,
    { priority: 'user', effect: 'read', retry: true },
    async client => {
      const sent = Connection.unwrapRes(await resolveFolders(client)).sent;
      if (!sent) return { kind: 'no-sent-folder' };
      const selected = Connection.unwrap(await client.select(sent));
      const found = await client.uidSearch({
        key: 'HEADER',
        header: 'Message-ID',
        value: messageId,
      });
      // A server that refuses the search gets the copy anyway; a lost connection gets a new search.
      if (!found.ok && found.reason.kind !== 'no' && found.reason.kind !== 'bad') {
        Connection.bail({ kind: 'imap', reason: found.reason });
      }
      const uid = found.ok ? found.value.at(-1) : undefined;
      if (uid === undefined) return { kind: 'absent', sent };
      return {
        kind: 'stored',
        locator: selected.uidValidity === null ? null : { uidValidity: selected.uidValidity, uid },
      };
    },
  );
  if (!lookup.ok) return lookup;
  if (lookup.value.kind === 'no-sent-folder') return Connection.fail({ kind: 'no-sent-folder' });
  if (lookup.value.kind === 'stored') return Connection.ok(lookup.value.locator);
  const { sent } = lookup.value;
  return run({
    priority: 'user',
    effect: 'write',
    // A server can go on storing an upload after its connection is lost, so a retry's search would
    // miss that copy and upload a second.
    retry: false,
    run: async client => Connection.fromImap(await client.append(sent, bytes, ['\\Seen'])),
  });
};
