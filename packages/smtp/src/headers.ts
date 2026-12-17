export type MessageHeaderFields = {
  readonly from: { readonly address: string; readonly name?: string };
  readonly to: readonly string[];
  /** Named in a `Cc` header. Blind copies are the envelope's business, never a header. */
  readonly cc?: readonly string[];
  readonly subject: string;
  /** Written as this wall-clock time and offset; the zone is the caller's choice. */
  readonly date: Temporal.ZonedDateTime;
  /** `<local@domain>`; the caller mints it so it can keep the id for its own Sent copy. */
  readonly messageId: string;
  readonly inReplyTo?: string;
  /** The parent's `References` then its Message-ID, oldest first (RFC 5322 §3.6.4). Defaults to `[inReplyTo]`. */
  readonly references?: readonly string[];
  /** Appended after the standard block. */
  readonly extraHeaders?: readonly (readonly [string, string])[];
};

const encoder = new TextEncoder();

/** RFC 2047 §2: an encoded-word is at most 75 characters; minus `=?utf-8?B?` and `?=` that is 63 of base64, 45 bytes. */
const ENCODED_WORD_BYTES = 45;
const FOLDED_LINE_LENGTH = 76;
/** In `dayOfWeek` order: ISO 8601 starts the week on Monday. */
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const isPrintableAscii = (value: string): boolean => !/[^\x20-\x7e]/.test(value);

/** A quoted-string (RFC 5322 §3.2.4). */
export const quoteHeaderValue = (value: string): string => `"${value.replace(/["\\]/g, '\\$&')}"`;

/** A line break in a value would let it start a header of its own, such as a `Bcc`. */
export const assertNoLineBreak = (field: string, value: string): void => {
  if (/[\r\n]/.test(value)) throw new Error(`${field} contains a line break`);
};

/** Split between characters, never inside one: each encoded-word must decode by itself (RFC 2047 §5). */
const encodedWords = (value: string): string => {
  const words: string[] = [];
  let word = '';
  let wordBytes = 0;
  for (const character of value) {
    const characterBytes = encoder.encode(character).length;
    if (wordBytes + characterBytes > ENCODED_WORD_BYTES) {
      words.push(word);
      word = '';
      wordBytes = 0;
    }
    word += character;
    wordBytes += characterBytes;
  }
  return [...words, word]
    .map(text => `=?utf-8?B?${encoder.encode(text).toBase64()}?=`)
    .join('\r\n ');
};

/** RFC 5322 §2.2.3: a header line may be broken before any space. */
const foldAtSpaces = (value: string): string => {
  const lines: string[] = [];
  let line = '';
  for (const word of value.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > FOLDED_LINE_LENGTH) {
      lines.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  return [...lines, line].join('\r\n ');
};

export const encodeHeaderText = (value: string): string =>
  isPrintableAscii(value) ? foldAtSpaces(value) : encodedWords(value);

export const formatMailbox = ({ address, name }: MessageHeaderFields['from']): string => {
  if (name === undefined || name.trim() === '') return address;
  if (!isPrintableAscii(name)) return `${encodedWords(name)} <${address}>`;
  const needsQuotes = /[()<>[\]:;@\\,."]/.test(name);
  return `${needsQuotes ? quoteHeaderValue(name) : name} <${address}>`;
};

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** `+hhmm` in whole minutes: an offset with seconds (a zone's local mean time before 1900) would break the grammar. */
const formatOffset = ({ offsetNanoseconds }: Temporal.ZonedDateTime): string => {
  const offsetMinutes = Math.trunc(offsetNanoseconds / 60_000_000_000);
  const absoluteMinutes = Math.abs(offsetMinutes);
  return `${offsetMinutes < 0 ? '-' : '+'}${twoDigits(Math.floor(absoluteMinutes / 60))}${twoDigits(absoluteMinutes % 60)}`;
};

/** RFC 5322 §3.3, in the date's own zone and always in the ISO calendar, whatever the caller's. */
export const formatDate = (zoned: Temporal.ZonedDateTime): string => {
  const date = zoned.withCalendar('iso8601');
  return `${DAYS[date.dayOfWeek - 1]}, ${date.day} ${MONTHS[date.month - 1]} ${date.year} ${twoDigits(date.hour)}:${twoDigits(date.minute)}:${twoDigits(date.second)} ${formatOffset(date)}`;
};

/** The message's own headers, with no break after the last. The body's part adds its `Content-*` ones. */
export const formatHeaders = ({
  from,
  to,
  cc = [],
  subject,
  date,
  messageId,
  inReplyTo,
  references = inReplyTo === undefined ? [] : [inReplyTo],
  extraHeaders = [],
}: MessageHeaderFields): string => {
  // The subject needs no check: `encodeHeaderText` writes a line break as part of an encoded-word.
  for (const recipient of to) assertNoLineBreak('To', recipient);
  for (const recipient of cc) assertNoLineBreak('Cc', recipient);
  assertNoLineBreak('From', from.address);
  assertNoLineBreak('From', from.name ?? '');
  assertNoLineBreak('Message-ID', messageId);
  assertNoLineBreak('In-Reply-To', inReplyTo ?? '');
  for (const id of references) assertNoLineBreak('References', id);
  for (const [name, value] of extraHeaders) assertNoLineBreak(name, value);

  const headers: readonly (readonly [string, string])[] = [
    ['From', formatMailbox(from)],
    // An empty `To:` is not a valid address list, so a Cc-only message omits the header.
    ...(to.length > 0 ? ([['To', to.join(', ')]] as const) : []),
    ...(cc.length > 0 ? ([['Cc', cc.join(', ')]] as const) : []),
    ['Subject', encodeHeaderText(subject)],
    ['Date', formatDate(date)],
    ['Message-ID', messageId],
    ['MIME-Version', '1.0'],
    ...(inReplyTo !== undefined ? ([['In-Reply-To', inReplyTo]] as const) : []),
    // Folded one id per line: a long thread's ids would pass the 998-octet line cap (RFC 5322 §2.1.1).
    ...(references.length > 0 ? ([['References', references.join('\r\n ')]] as const) : []),
    ...extraHeaders,
  ];
  return headers.map(([name, value]) => `${name}: ${value}`).join('\r\n');
};
