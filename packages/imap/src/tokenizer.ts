import {
  asciiToString,
  BACKSLASH,
  CR,
  isDigit,
  LBRACE,
  LBRACKET,
  LF,
  LPAREN,
  PLUS,
  QUOTE,
  RBRACE,
  RBRACKET,
  RPAREN,
  rawBytesToString,
  SPACE,
  TAB,
  ZERO,
} from './bytes.ts';
import { type ImapFailure, type ImapResult, protocolFailure } from './result.ts';

export const DEFAULT_MAX_LITERAL_BYTES = 64 * 1024 * 1024;
const MAX_UINT32 = 4_294_967_295;

export type ImapToken =
  | { readonly kind: 'atom' | 'quoted'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'literal'; readonly value: Uint8Array }
  | { readonly kind: 'lparen' | 'rparen' | 'lbracket' | 'rbracket' | 'plus' | 'nil' };
export type LogicalLineSegment = { readonly kind: 'text' | 'literal'; readonly bytes: Uint8Array };
export type LogicalLine = {
  readonly segments: readonly LogicalLineSegment[];
  readonly rawText: string;
};
/** Where to take up a line whose end was not buffered yet. */
export type ReadLineResume = {
  readonly resumeAt: number;
  readonly needBytes: number;
  readonly segments?: readonly LogicalLineSegment[];
  readonly textStart?: number;
  readonly pendingLiteral?: { readonly start: number; readonly end: number };
};
type ReadLineResult =
  | { readonly status: 'complete'; readonly line: LogicalLine; readonly consumedBytes: number }
  | ({ readonly status: 'incomplete' } & ReadLineResume)
  | { readonly status: 'failure'; readonly failure: ImapFailure };

const PUNCTUATION: Record<number, ImapToken> = {
  [LPAREN]: { kind: 'lparen' },
  [RPAREN]: { kind: 'rparen' },
  [LBRACKET]: { kind: 'lbracket' },
  [RBRACKET]: { kind: 'rbracket' },
};
const PLUS_TOKEN: ImapToken = { kind: 'plus' };
const NIL_TOKEN: ImapToken = { kind: 'nil' };

/** Indexed by byte: 1 for each that ends an atom. */
const ENDS_ATOM = new Uint8Array(256);
for (const byte of [SPACE, TAB, CR, LF, LPAREN, RPAREN, LBRACKET, RBRACKET, QUOTE]) {
  ENDS_ATOM[byte] = 1;
}

const parseLiteralHeader = (buf: Uint8Array, textStart: number, crlf: number, maxBytes: number) => {
  if (crlf === 0 || buf[crlf - 1] !== RBRACE) return { kind: 'none' as const };
  let braceIndex = crlf - 2;
  if (braceIndex >= textStart && buf[braceIndex] === PLUS) braceIndex--;
  const digitsEnd = braceIndex + 1;
  while (braceIndex >= textStart && isDigit(buf[braceIndex] ?? 0)) braceIndex--;
  if (braceIndex < textStart || buf[braceIndex] !== LBRACE) {
    return buf.subarray(textStart, crlf - 1).includes(LBRACE)
      ? { kind: 'invalid' as const, detail: 'Invalid literal header syntax' }
      : { kind: 'none' as const };
  }
  const digitsStart = braceIndex + 1;
  if (digitsStart >= digitsEnd) {
    return { kind: 'invalid' as const, detail: 'Empty literal length in literal header' };
  }
  let length = 0;
  for (let i = digitsStart; i < digitsEnd; i++) length = length * 10 + ((buf[i] ?? 0) - ZERO);
  if (length > MAX_UINT32) {
    return {
      kind: 'invalid' as const,
      detail: `Literal length ${asciiToString(buf.subarray(digitsStart, digitsEnd))} is not a valid 32-bit unsigned integer`,
    };
  }
  if (length > maxBytes) {
    return {
      kind: 'invalid' as const,
      detail: `Literal of ${length} bytes exceeds maxLiteralBytes (${maxBytes})`,
    };
  }
  return { kind: 'valid' as const, length, braceIndex };
};

/**
 * Reads one line and its literals from the start of `buffer`. With `copyLiterals`, what outlives the
 * call shares no memory with `buffer`, which the caller is then free to reuse.
 */
export const readLogicalLine = (
  buffer: Uint8Array,
  maxLiteralBytes = DEFAULT_MAX_LITERAL_BYTES,
  resume?: ReadLineResume,
  { copyLiterals = false }: { readonly copyLiterals?: boolean } = {},
): ReadLineResult => {
  const segments: LogicalLineSegment[] = resume?.segments ? [...resume.segments] : [];
  let scan = resume?.resumeAt ?? 0;
  let textStart = resume?.textStart ?? scan;
  const literalBytes = (start: number, end: number) =>
    copyLiterals ? buffer.slice(start, end) : buffer.subarray(start, end);
  const incomplete = (
    resumeAt: number,
    needBytes: number,
    nextStart: number,
    pendingLiteral?: { readonly start: number; readonly end: number },
  ): ReadLineResult => ({
    status: 'incomplete',
    resumeAt,
    needBytes,
    segments: copyLiterals
      ? segments.map(({ kind, bytes }) => ({ kind, bytes: bytes.slice() }))
      : segments,
    textStart: nextStart,
    ...(pendingLiteral !== undefined && { pendingLiteral }),
  });

  if (resume?.pendingLiteral !== undefined) {
    const { start, end } = resume.pendingLiteral;
    if (buffer.length < end) return incomplete(scan, end, textStart, resume.pendingLiteral);
    segments.push({ kind: 'literal', bytes: literalBytes(start, end) });
    scan = end;
    textStart = end;
  }

  while (scan < buffer.length) {
    const lf = buffer.indexOf(LF, scan);
    if (lf === -1) break;
    if (lf === 0 || buffer[lf - 1] !== CR) {
      return { status: 'failure', failure: { kind: 'protocol', detail: `Bare LF at index ${lf}` } };
    }
    const crlf = lf - 1;
    const header = parseLiteralHeader(buffer, textStart, crlf, maxLiteralBytes);
    if (header.kind === 'invalid') {
      return { status: 'failure', failure: { kind: 'protocol', detail: header.detail } };
    }
    if (header.kind === 'none') {
      if (crlf >= textStart) {
        segments.push({ kind: 'text', bytes: buffer.subarray(textStart, crlf) });
      }
      return {
        status: 'complete',
        consumedBytes: lf + 1,
        line: {
          segments,
          get rawText() {
            return segments
              .map(({ kind, bytes }) =>
                kind === 'text' ? asciiToString(bytes) : `<literal:${bytes.length}B>`,
              )
              .join('');
          },
        },
      };
    }
    if (header.braceIndex > textStart) {
      segments.push({ kind: 'text', bytes: buffer.subarray(textStart, header.braceIndex) });
    }
    const start = lf + 1;
    const end = start + header.length;
    if (buffer.length < end) return incomplete(crlf, end, end, { start, end });
    segments.push({ kind: 'literal', bytes: literalBytes(start, end) });
    scan = end;
    textStart = end;
  }
  return incomplete(Math.max(textStart, buffer.length - 1), buffer.length + 1, textStart);
};

/** Reads a quoted string from just after its opening quote, taking each `\` escape out. */
const unescapeQuoted = (
  text: string,
  contentStart: number,
): ImapResult<{ readonly value: string; readonly end: number }> => {
  let value = '';
  for (let position = contentStart; position < text.length; position++) {
    const char = text.charCodeAt(position);
    if (char === QUOTE) return { ok: true, value: { value, end: position + 1 } };
    if (char === LF && text.charCodeAt(position - 1) !== CR) {
      return protocolFailure('Bare LF in quoted string');
    }
    if (char === BACKSLASH && ++position >= text.length) {
      return protocolFailure('Unterminated escape in quoted string');
    }
    value += text[position];
  }
  return protocolFailure('Unterminated quoted string');
};

const findAtomEnd = (text: string, start: number): number => {
  let end = start;
  while (end < text.length && ENDS_ATOM[text.charCodeAt(end)] !== 1) end++;
  return end;
};

/** Null unless `text.slice(start, end)` is all digits and fits: Gmail's 64-bit ids stay atoms. */
const uint32Of = (text: string, start: number, end: number): number | null => {
  let value = 0;
  for (let i = start; i < end; i++) {
    const char = text.charCodeAt(i);
    if (!isDigit(char)) return null;
    value = value * 10 + (char - ZERO);
  }
  return value <= MAX_UINT32 ? value : null;
};

const atomTokenOf = (text: string, start: number, end: number): ImapToken => {
  const number = uint32Of(text, start, end);
  if (number !== null) return { kind: 'number', value: number };
  const value = text.slice(start, end);
  return value.length === 3 && value.toUpperCase() === 'NIL' ? NIL_TOKEN : { kind: 'atom', value };
};

/** A `+` by itself marks a continuation; `+FLAGS` is an atom. */
const isLonePlus = (text: string, position: number): boolean => {
  if (text.charCodeAt(position) !== PLUS) return false;
  const next = position + 1;
  return (
    next === text.length ||
    (text.charCodeAt(next) !== QUOTE && ENDS_ATOM[text.charCodeAt(next)] === 1)
  );
};

const tokenizeText = (bytes: Uint8Array, tokens: ImapToken[]): ImapResult<void> => {
  const text = rawBytesToString(bytes);
  // The next `\` and LF at or after the last quoted string, or -1 for none, so that checking each
  // string for either does not search the rest of the line again.
  let nextBackslash = text.indexOf('\\');
  let nextLineFeed = text.indexOf('\n');
  let position = 0;
  while (position < text.length) {
    const char = text.charCodeAt(position);
    if (char === SPACE || char === TAB || char === CR || char === LF) {
      position++;
      continue;
    }
    const punctuation = PUNCTUATION[char];
    if (punctuation !== undefined) {
      tokens.push(punctuation);
      position++;
      continue;
    }
    if (char === QUOTE) {
      const contentStart = position + 1;
      const closingQuote = text.indexOf('"', contentStart);
      if (nextBackslash !== -1 && nextBackslash < contentStart) {
        nextBackslash = text.indexOf('\\', contentStart);
      }
      if (nextLineFeed !== -1 && nextLineFeed < contentStart) {
        nextLineFeed = text.indexOf('\n', contentStart);
      }
      const isPlain =
        closingQuote !== -1 &&
        (nextBackslash === -1 || nextBackslash > closingQuote) &&
        (nextLineFeed === -1 || nextLineFeed > closingQuote);
      if (isPlain) {
        tokens.push({ kind: 'quoted', value: text.slice(contentStart, closingQuote) });
        position = closingQuote + 1;
        continue;
      }
      const unescaped = unescapeQuoted(text, contentStart);
      if (!unescaped.ok) return unescaped;
      tokens.push({ kind: 'quoted', value: unescaped.value.value });
      position = unescaped.value.end;
      continue;
    }
    if (isLonePlus(text, position)) {
      tokens.push(PLUS_TOKEN);
      position++;
      continue;
    }
    const atomEnd = findAtomEnd(text, position);
    tokens.push(atomTokenOf(text, position, atomEnd));
    position = atomEnd;
  }
  return { ok: true, value: undefined };
};

export const tokenizeLogicalLine = (line: LogicalLine): ImapResult<readonly ImapToken[]> => {
  const tokens: ImapToken[] = [];
  for (const { kind, bytes } of line.segments) {
    if (kind === 'literal') {
      tokens.push({ kind: 'literal', value: bytes });
      continue;
    }
    const tokenized = tokenizeText(bytes, tokens);
    if (!tokenized.ok) return tokenized;
  }
  return { ok: true, value: tokens };
};
