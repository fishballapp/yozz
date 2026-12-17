import type { AddressRecord } from '../addresses/record.ts';
import { type Message, newestInbound, type Thread } from '../threads/thread.ts';
import { mailtoDraftOf } from '../threads/unsubscribe.ts';
import { fullTime } from '../time.ts';
import type { ComposeSeed } from './draft.ts';

export type SeedRequest = {
  readonly kind: 'reply' | 'reply-all' | 'forward' | 'unsubscribe';
  /** The message's id in the thread graph, not its Message-ID header. */
  readonly messageId: string;
};

/**
 * The message's Reply-To (RFC 5322 §3.6.2) minus your own addresses, else its sender: a list echoing
 * your post back with `Reply-To: you` is answered on the list, not to you.
 */
const replyAddressesOf = (
  { replyTo = [], fromAddress }: Message,
  ownedAddresses: readonly string[],
): readonly string[] => {
  const owned = new Set(ownedAddresses.map(address => address.toLowerCase()));
  const notOwned = replyTo
    .map(({ address }) => address)
    .filter(address => !owned.has(address.toLowerCase()));
  return notOwned.length > 0 ? notOwned : [fromAddress];
};

/** Who a reply-all adds. Empty is also "hide the button". */
export const replyAllCc = (
  message: Message,
  ownedAddresses: readonly string[],
): readonly string[] => {
  const alreadyReached = new Set(
    [...ownedAddresses, message.fromAddress, ...replyAddressesOf(message, ownedAddresses)].map(
      address => address.toLowerCase(),
    ),
  );
  // One address twice, differently cased, is one recipient.
  const addressees = new Set(
    [...(message.to ?? []), ...(message.cc ?? [])].map(({ address }) => address.toLowerCase()),
  );
  return [...addressees.difference(alreadyReached)];
};

/** Every line needs its `>`: the markdown parser does not lazy-continue a blockquote. */
const quotedLinesOf = (paragraph: string): readonly string[] =>
  paragraph.split(/\r\n?|\n/).map(line => (line.trim() === '' ? '>' : `> ${line}`));

/** `>` is both mail's quoting convention and markdown's blockquote, so it survives either reading. */
export const quoteForReply = (message: Message) =>
  [
    '',
    '',
    `On ${fullTime(message.at)}, ${message.fromName} <${message.fromAddress}> wrote:`,
    '',
    ...message.body.flatMap((paragraph, index) =>
      index === 0 ? quotedLinesOf(paragraph) : ['>', ...quotedLinesOf(paragraph)],
    ),
  ].join('\n');

/** The address a message was delivered to, when it is still yours; else From is left to the person. */
const identityOf = (message: Message, identities: readonly AddressRecord[]): string | undefined =>
  identities.find(({ address }) => address === message.toAddress)?.address;

/** Per message, not per thread: the subscription is to the address this message came to. */
const unsubscribeSeedOf = (message: Message, identities: readonly AddressRecord[]): ComposeSeed => {
  const mailto = message.unsubscribe?.mailto;
  const draft = mailto ? mailtoDraftOf(mailto) : null;
  if (!draft) return {};
  const { to, subject, body } = draft;
  return {
    identityId: identityOf(message, identities),
    to,
    ...(subject !== undefined && { subject }),
    ...(body !== undefined && { body }),
  };
};

const withPrefix = (prefix: 'Re: ' | 'Fwd: ', subject: string) =>
  subject.startsWith(prefix) ? subject : `${prefix}${subject}`;

/**
 * Rebuilt from the mail, since the request may arrive from a pasted URL or a command line. What is
 * quoted is the message's; who it goes to and from is the thread's, from its newest arrival.
 */
export const seedFor = (
  { kind, messageId }: SeedRequest,
  threads: readonly Thread[],
  identities: readonly AddressRecord[],
  ownedAddresses: readonly string[],
): ComposeSeed => {
  const thread = threads.find(({ messages }) => messages.some(({ id }) => id === messageId));
  const message = thread?.messages.find(({ id }) => id === messageId);
  if (!thread || !message) return {};
  if (kind === 'unsubscribe') return unsubscribeSeedOf(message, identities);
  const inbound = newestInbound(thread, ownedAddresses) ?? message;
  const identityId = identityOf(inbound, identities);
  const body = quoteForReply(message);
  if (kind === 'forward') {
    return {
      identityId,
      subject: withPrefix('Fwd: ', thread.subject),
      body,
      attachments: [...(message.attachments ?? [])],
    };
  }
  const cc = kind === 'reply-all' ? replyAllCc(inbound, ownedAddresses) : [];
  return {
    identityId,
    to: replyAddressesOf(inbound, ownedAddresses).join(', '),
    ...(cc.length > 0 && { cc: cc.join(', ') }),
    subject: withPrefix('Re: ', thread.subject),
    body,
    ...(message.messageId !== undefined && {
      inReplyTo: message.messageId,
      // RFC 5322 §3.6.4: the parent's chain, then the parent.
      references: [...new Set([...(message.references ?? []), message.messageId])],
    }),
  };
};
