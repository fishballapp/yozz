/**
 * A raw message split the way DKIM reads it, and canonicalised exactly per RFC 6376 §3.4. The
 * header block must survive byte for byte, so it is held as a byte string (one char per byte, never
 * decoded); the body can be megabytes, so it stays bytes and is walked once. A bare LF ends a line
 * as CRLF does, since a store that rewrote line ends did not change the mail.
 */

export type Canonicalization = 'simple' | 'relaxed';

/** One header field as it arrived, folds included and line ends made CRLF, without its final CRLF. */
export type HeaderField = {
  /** Lowercased, without the whitespace an obsolete header puts before its colon. */
  readonly name: string;
  /** A byte string. */
  readonly raw: string;
};

export type SplitMessage = {
  /** In document order. */
  readonly headers: readonly HeaderField[];
  readonly body: Uint8Array;
};

const CR = 0x0d;
const LF = 0x0a;
const SPACE = 0x20;
const TAB = 0x09;

/** Spread in chunks: a big header block in one call would overflow the argument limit. */
const SPREAD_BYTES = 8192;

export const byteString = (bytes: Uint8Array): string => {
  if (bytes.length <= SPREAD_BYTES) return String.fromCharCode(...bytes);
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length; start += SPREAD_BYTES) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + SPREAD_BYTES)));
  }
  return chunks.join('');
};

export const bytesOf = (text: string): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) bytes[index] = text.charCodeAt(index);
  return bytes;
};

/** An RFC 5322 field name, then the optional whitespace of obsolete syntax (§3.4.5's example has it), then the colon. */
const FIELD_NAME = /^([\x21-\x39\x3b-\x7e]+)[ \t]*:/;

/** Just past the first empty line, or the end of a message that has none. */
const bodyStartOf = (raw: Uint8Array): number => {
  let lineStart = 0;
  while (lineStart < raw.length) {
    const lineFeed = raw.indexOf(LF, lineStart);
    if (lineFeed === -1) break;
    const isEmptyLine =
      lineFeed === lineStart || (lineFeed === lineStart + 1 && raw[lineStart] === CR);
    if (isEmptyLine) return lineFeed + 1;
    lineStart = lineFeed + 1;
  }
  return raw.length;
};

/**
 * Null when the header block is not clean: a CR outside CRLF, or a line that is neither a field nor
 * a fold. Another parser (postal-mime, the IMAP server) may read such a block as other headers, so
 * what it shows would not be what was verified. A CR CR LF line ends postal-mime's headers, for one.
 */
export const splitMessage = (raw: Uint8Array): SplitMessage | null => {
  const bodyStart = bodyStartOf(raw);
  const headerBlock = byteString(raw.subarray(0, bodyStart));
  if (/\r(?!\n)/.test(headerBlock)) return null;
  const headers: HeaderField[] = [];
  for (const field of headerBlock.replace(/\r?\n/g, '\r\n').split(/\r\n(?![ \t])/)) {
    // The empty line and the final line end split off as empty strings; nothing else can be empty.
    if (!field) continue;
    const name = FIELD_NAME.exec(field)?.[1];
    if (!name) return null;
    headers.push({ name: name.toLowerCase(), raw: field });
  }
  return { headers, body: raw.subarray(bodyStart) };
};

/** One field, CRLF-terminated. Every CRLF inside a field is a fold. */
export const canonicalHeader = (field: HeaderField, canonicalization: Canonicalization): string => {
  if (canonicalization === 'simple') return `${field.raw}\r\n`;
  const value = field.raw
    .slice(field.raw.indexOf(':') + 1)
    .replaceAll('\r\n', '')
    .replace(/[ \t]+/g, ' ')
    // Not `trim()`: it would also eat 0x85 and 0xA0, which are bytes of the value here.
    .replace(/^ | $/g, '');
  return `${field.name}:${value}\r\n`;
};

type LineWriter = (
  body: Uint8Array,
  line: { readonly start: number; readonly end: number },
  output: Uint8Array,
  at: number,
) => number;

/** Each writes one line's content at `at` and returns where it stopped. */
const WRITE_LINE: Readonly<Record<Canonicalization, LineWriter>> = {
  simple: (body, { start, end }, output, at) => {
    output.set(body.subarray(start, end), at);
    return at + end - start;
  },
  /** Each run of whitespace becomes one space, at a line's start too; only the run at its end goes. */
  relaxed: (body, { start, end }, output, at) => {
    let cursor = at;
    let isAfterWhitespace = false;
    for (let index = start; index < end; index += 1) {
      const byte = body[index] ?? 0;
      if (byte === SPACE || byte === TAB) {
        isAfterWhitespace = true;
        continue;
      }
      if (isAfterWhitespace) output[cursor++] = SPACE;
      isAfterWhitespace = false;
      output[cursor++] = byte;
    }
    return cursor;
  },
};

const countLineFeeds = (bytes: Uint8Array): number => {
  let count = 0;
  for (let at = bytes.indexOf(LF); at !== -1; at = bytes.indexOf(LF, at + 1)) count += 1;
  return count;
};

const lineEndOf = (body: Uint8Array, lineStart: number, lineFeed: number): number => {
  if (lineFeed === -1) return body.length;
  return lineFeed > lineStart && body[lineFeed - 1] === CR ? lineFeed - 1 : lineFeed;
};

/** The canonical body, each line CRLF-terminated, trailing empty lines removed. */
export const canonicalBody = (
  body: Uint8Array,
  canonicalization: Canonicalization,
): Uint8Array<ArrayBuffer> => {
  const writeLine = WRITE_LINE[canonicalization];
  // Room for a CR before every bare LF and a CRLF after an unterminated last line.
  const output = new Uint8Array(body.length + countLineFeeds(body) + 2);
  const writeLineEnd = (at: number) => {
    output[at] = CR;
    output[at + 1] = LF;
  };
  // `length` ends after the last non-empty line; empty ones are written once another line follows.
  let length = 0;
  let pendingEmptyLines = 0;
  for (let lineStart = 0; lineStart < body.length; ) {
    const lineFeed = body.indexOf(LF, lineStart);
    const line = { start: lineStart, end: lineEndOf(body, lineStart, lineFeed) };
    const contentStart = length + pendingEmptyLines * 2;
    const contentEnd = writeLine(body, line, output, contentStart);
    lineStart = lineFeed === -1 ? body.length : lineFeed + 1;
    if (contentEnd === contentStart) {
      pendingEmptyLines += 1;
      continue;
    }
    for (let at = length; at < contentStart; at += 2) writeLineEnd(at);
    writeLineEnd(contentEnd);
    length = contentEnd + 2;
    pendingEmptyLines = 0;
  }
  // Simple keeps one CRLF for an empty body; relaxed leaves it empty (RFC 6376 §3.4.3, §3.4.4).
  return canonicalization === 'simple' && length === 0
    ? Uint8Array.of(CR, LF)
    : output.subarray(0, length);
};
