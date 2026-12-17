import type { SearchQuery, TermField } from './query.ts';
import type { Message, Recipient, ThreadState } from './thread.ts';

/** Both sides folded, so a server's case-insensitive SEARCH and this one agree. */
export const includesText = (text: string, soughtText: string) =>
  text.toLowerCase().includes(soughtText.toLowerCase());

/** Between joined fields, so no term matches across two of them. */
const FIELD_SEPARATOR = '\0';

const collectRecipients = (
  fields: string[],
  recipients: readonly Recipient[] | undefined,
): string[] => {
  for (const { name, address } of recipients ?? []) {
    if (name !== undefined) fields.push(name);
    fields.push(address);
  }
  return fields;
};

/** A draft has no `to` yet, only the line as typed; elsewhere `toAddress` is who holds a copy. */
const collectAddressees = (fields: string[], { to, cc, toAddress }: Message): string[] => {
  if (to !== undefined) return collectRecipients(collectRecipients(fields, to), cc);
  fields.push(toAddress);
  return fields;
};

/**
 * Everything of one message a bare word looks in, lowercased; the subject is the conversation's and
 * is asked apart. Searching inside attachments would plug in here.
 */
const collectSearchableText = (message: Message): string => {
  const { fromName, fromAddress, replyTo, bcc, attachmentNames, attachments, body } = message;
  const fields = collectAddressees([fromName, fromAddress], message);
  collectRecipients(fields, replyTo);
  collectRecipients(fields, bcc);
  if (attachmentNames) fields.push(...attachmentNames);
  for (const { name } of attachments ?? []) fields.push(name);
  fields.push(body.join(' '));
  return fields.join(FIELD_SEPARATOR).toLowerCase();
};

/** A derived text kept for as long as what it was read from, which is replaced rather than changed. */
const cachedText = <Source extends object>(derive: (source: Source) => string) => {
  const textBySource = new WeakMap<Source, string>();
  return (source: Source): string => {
    const cached = textBySource.get(source);
    if (cached !== undefined) return cached;
    const text = derive(source);
    textBySource.set(source, text);
    return text;
  };
};
const searchableTextOf = cachedText(collectSearchableText);
const subjectTextOf = cachedText(({ subject }: ThreadState) => subject.toLowerCase());

const anyRecipientIncludes = (recipients: readonly Recipient[] | undefined, text: string) =>
  recipients?.some(
    ({ name, address }) =>
      address.toLowerCase().includes(text) || name?.toLowerCase().includes(text),
  ) === true;

/** Whether a message holds a lowercased term, in what the term's operator names but the subject. */
const MESSAGE_HOLDS: Readonly<Record<TermField, (message: Message, text: string) => boolean>> = {
  any: (message, text) => searchableTextOf(message).includes(text),
  from: ({ fromName, fromAddress }, text) =>
    fromName.toLowerCase().includes(text) || fromAddress.toLowerCase().includes(text),
  to: ({ to, cc, toAddress }, text) =>
    to === undefined
      ? toAddress.toLowerCase().includes(text)
      : anyRecipientIncludes(to, text) || anyRecipientIncludes(cc, text),
  subject: () => false,
};
/** Whether the conversation's subject can answer a term, for every message in it at once. */
const IS_ANSWERED_BY_SUBJECT: Readonly<Record<TermField, boolean>> = {
  any: true,
  from: false,
  to: false,
  subject: true,
};

type MatchTerm = { readonly field: TermField; readonly text: string };
/** A query made ready once for every message it is asked of: terms lowercased, days as instants. */
type MatchSpec = {
  readonly terms: readonly MatchTerm[];
  readonly isUnread: boolean;
  readonly isStarred: boolean;
  readonly beforeInstants: readonly number[];
  readonly afterInstants: readonly number[];
};
const startOfDay = (day: Temporal.PlainDate) => day.toZonedDateTime('UTC').epochMilliseconds;
const matchSpecOf = ({ terms, isUnread, isStarred, before, after }: SearchQuery): MatchSpec => ({
  terms: terms.map(({ field, text }) => ({ field, text: text.toLowerCase() })),
  isUnread,
  isStarred,
  beforeInstants: before.map(startOfDay),
  afterInstants: after.map(startOfDay),
});

/** The terms a message must hold itself. Every message shares the subject, so it is asked once. */
const termsNotMetBySubject = (terms: readonly MatchTerm[], subject: string) =>
  terms.filter(({ field, text }) => !(IS_ANSWERED_BY_SUBJECT[field] && subject.includes(text)));

const messageMeets = (message: Message, spec: MatchSpec): boolean =>
  (!spec.isUnread || message.isUnread === true) &&
  (!spec.isStarred || message.isStarred === true) &&
  spec.beforeInstants.every(instant => message.at < instant) &&
  spec.afterInstants.every(instant => message.at >= instant) &&
  spec.terms.every(({ field, text }) => MESSAGE_HOLDS[field](message, text));

/** Every term and flag in this one message, and its time inside every date. */
export const messageMatches = (query: SearchQuery, message: Message, subject: string): boolean => {
  const spec = matchSpecOf(query);
  const terms = termsNotMetBySubject(spec.terms, subject.toLowerCase());
  return messageMeets(message, { ...spec, terms });
};

/**
 * One message holds it all. A write still pending shows on the conversation alone, so the
 * conversation's flag decides first, and a flag no message carries yet asks nothing of them.
 */
export const threadMatches = (query: SearchQuery) => {
  const spec = matchSpecOf(query);
  const { isUnread, isStarred, beforeInstants, afterInstants } = spec;
  const asksOnlyTerms =
    !isUnread && !isStarred && beforeInstants.length === 0 && afterInstants.length === 0;
  return (thread: ThreadState): boolean => {
    if ((isUnread && !thread.isUnread) || (isStarred && !thread.isStarred)) return false;
    const { messages } = thread;
    const terms = termsNotMetBySubject(spec.terms, subjectTextOf(thread));
    if (terms.length === 0 && asksOnlyTerms) return messages.length > 0;
    const askedOfMessages: MatchSpec = {
      terms,
      isUnread: isUnread && messages.some(message => message.isUnread),
      isStarred: isStarred && messages.some(message => message.isStarred),
      beforeInstants,
      afterInstants,
    };
    return messages.some(message => messageMeets(message, askedOfMessages));
  };
};
