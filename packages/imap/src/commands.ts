import { stringToBytes } from './bytes.ts';
import { encodeModifiedUtf7 } from './utf7.ts';

export type OutgoingCommandLine = { readonly text: Uint8Array; readonly literal?: Uint8Array };
export type OutgoingCommand = { readonly lines: readonly OutgoingCommandLine[] };
/** One `UID SEARCH` key. */
export type UidSearchCriterion =
  /** `TEXT` is the body alone on some servers, and `OR` answers less than its operands on some. */
  | { readonly key: 'SUBJECT' | 'FROM' | 'TO' | 'CC' | 'BCC' | 'TEXT'; readonly value: string }
  /** A server need only index the headers IMAP names; on a private `X-` header it may answer the empty list. */
  | { readonly key: 'HEADER'; readonly header: 'Message-ID' | 'Reply-To'; readonly value: string }
  | { readonly key: 'UNSEEN' | 'FLAGGED' }
  /** By INTERNALDATE's day: `SINCE` is on or after it, `BEFORE` strictly before it. */
  | { readonly key: 'BEFORE' | 'SINCE'; readonly date: Temporal.PlainDate };
/** One key, or several that a message must all meet. */
export type UidSearchCriteria = UidSearchCriterion | readonly UidSearchCriterion[];

/** Command text, which stops at its literal when it has one. */
type CommandPiece = { readonly text: string; readonly literal?: Uint8Array };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** The data item `UID STORE` names for each way of changing flags. */
export const STORE_ITEMS = { add: '+FLAGS', remove: '-FLAGS', set: 'FLAGS' } as const;

/** A command that fits on one line: no literal, so no wait for the server's `+`. */
export const buildCommand = (line: string): OutgoingCommand => ({
  lines: [{ text: stringToBytes(`${line}\r\n`) }],
});

export const quoteString = (value: string): string => `"${value.replace(/[\\"]/g, '\\$&')}"`;
export const isSafeQuotedString = (value: string): boolean => !/[^\x20-\x7e]/.test(value);
export const quoteMailbox = (name: string): string => quoteString(encodeModifiedUtf7(name));

export const buildSaslPlainBytes = (username: string, password: string): Uint8Array =>
  stringToBytes(`\0${username}\0${password}`);

/** Each literal ends a line, because the server may have to ask for its bytes first (RFC 9051 §4.3). */
const buildCommandOfPieces = (prefix: string, pieces: readonly CommandPiece[]): OutgoingCommand => {
  const lines: OutgoingCommandLine[] = [];
  let pendingText = prefix;
  for (const { text, literal } of pieces) {
    pendingText += text;
    if (literal !== undefined) {
      lines.push({ text: stringToBytes(pendingText), literal });
      pendingText = '';
    }
  }
  lines.push({ text: stringToBytes(`${pendingText}\r\n`) });
  return { lines };
};

/** A quoted string where `value` may be one, else a literal, which every server must accept. */
const stringPieceOf = (prefix: string, value: string): CommandPiece =>
  isSafeQuotedString(value)
    ? { text: `${prefix}${quoteString(value)}` }
    : { text: prefix, literal: stringToBytes(value) };

export const buildLoginCommand = (
  tag: string,
  username: string,
  password: string,
): OutgoingCommand =>
  buildCommandOfPieces(`${tag} LOGIN`, [
    stringPieceOf(' ', username),
    stringPieceOf(' ', password),
  ]);

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** `+hhmm` in whole minutes: an offset with seconds (a zone's local mean time before 1900) would break the grammar. */
const formatOffset = ({ offsetNanoseconds }: Temporal.ZonedDateTime): string => {
  const offsetMinutes = Math.trunc(offsetNanoseconds / 60_000_000_000);
  const absoluteMinutes = Math.abs(offsetMinutes);
  return `${offsetMinutes < 0 ? '-' : '+'}${twoDigits(Math.floor(absoluteMinutes / 60))}${twoDigits(absoluteMinutes % 60)}`;
};

/**
 * RFC 9051 date-time, in the date's own zone and always in the ISO calendar, whatever the caller's.
 * The day is space-padded, which the grammar requires and several servers enforce.
 */
export const formatImapDateTime = (zoned: Temporal.ZonedDateTime): string => {
  const date = zoned.withCalendar('iso8601');
  return `"${String(date.day).padStart(2, ' ')}-${MONTHS[date.month - 1]}-${date.year} ${twoDigits(date.hour)}:${twoDigits(date.minute)}:${twoDigits(date.second)} ${formatOffset(date)}"`;
};

export const buildAppendCommand = (
  tag: string,
  mailbox: string,
  flags: readonly string[],
  message: Uint8Array,
  internalDate?: Temporal.ZonedDateTime,
): OutgoingCommand =>
  buildCommandOfPieces(`${tag} APPEND ${quoteMailbox(mailbox)} (${flags.join(' ')}) `, [
    {
      text: internalDate === undefined ? '' : `${formatImapDateTime(internalDate)} `,
      literal: message,
    },
  ]);

/** RFC 4315. */
export const buildUidExpungeCommand = (tag: string, uidSet: string): OutgoingCommand =>
  buildCommand(`${tag} UID EXPUNGE ${uidSet}`);

const searchPieceOf = (criterion: UidSearchCriterion): CommandPiece => {
  switch (criterion.key) {
    case 'UNSEEN':
    case 'FLAGGED':
      return { text: ` ${criterion.key}` };
    case 'BEFORE':
    case 'SINCE': {
      const { year, month, day } = criterion.date.withCalendar('iso8601');
      return {
        text: ` ${criterion.key} ${day}-${MONTHS[month - 1]}-${String(year).padStart(4, '0')}`,
      };
    }
    case 'HEADER':
      return stringPieceOf(` HEADER ${quoteString(criterion.header)} `, criterion.value);
    default:
      return stringPieceOf(` ${criterion.key} `, criterion.value);
  }
};

/**
 * A message must meet every key (RFC 9051 §6.4.4), and no keys at all is `ALL`. `CHARSET UTF-8` is
 * said only when a value needs it, that is when one goes as a literal.
 */
export const buildUidSearchCommand = (
  tag: string,
  criteria: UidSearchCriteria,
): OutgoingCommand => {
  const pieces = [criteria].flat().map(searchPieceOf);
  const charset = pieces.some(({ literal }) => literal !== undefined) ? ' CHARSET UTF-8' : '';
  const matchAll = pieces.length === 0 ? ' ALL' : '';
  return buildCommandOfPieces(`${tag} UID SEARCH${charset}${matchAll}`, pieces);
};
