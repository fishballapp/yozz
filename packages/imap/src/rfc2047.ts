import { concatByteArrays, EQUALS, SPACE, UNDERSCORE } from './bytes.ts';

/** One `=?charset?encoding?payload?=` of a header, at `header.slice(start, end)`. */
type EncodedWord = {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly charset: string;
  readonly isBase64: boolean;
  readonly payload: string;
};

const ENCODED_WORD = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;
const ONLY_WHITE_SPACE = /^[ \t\r\n]+$/;
const MAX_CACHED_HEADERS = 512;

const decoders = new Map<string, TextDecoder | null>();
const decodedHeaders = new Map<string, string>();
const utf8 = new TextDecoder('utf-8');

/** Indexed by character: the value of a hexadecimal digit, or -1. */
const HEX_VALUES = new Int8Array(128).fill(-1);
for (const [value, digit] of [...'0123456789abcdef'].entries()) {
  HEX_VALUES[digit.charCodeAt(0)] = value;
  HEX_VALUES[digit.toUpperCase().charCodeAt(0)] = value;
}

const hexValueAt = (text: string, index: number): number =>
  HEX_VALUES[text.charCodeAt(index)] ?? -1;

/** Null for a charset this runtime does not know. */
const decoderFor = (charset: string): TextDecoder | null => {
  if (charset === 'utf-8' || charset === 'utf8') return utf8;
  const cached = decoders.get(charset);
  if (cached !== undefined) return cached;
  const decoder = (() => {
    try {
      return new TextDecoder(charset);
    } catch {
      return null;
    }
  })();
  decoders.set(charset, decoder);
  return decoder;
};

const decodeBase64 = (payload: string): Uint8Array | null => {
  try {
    return Uint8Array.fromBase64(payload.trim());
  } catch {
    return null;
  }
};

/** RFC 2047 §4.2: quoted-printable, except that `_` is a space. A stray `=` stands for itself. */
const decodeQ = (payload: string): Uint8Array => {
  const bytes = new Uint8Array(payload.length);
  let length = 0;
  for (let i = 0; i < payload.length; i++) {
    const char = payload.charCodeAt(i);
    if (char === EQUALS) {
      const high = hexValueAt(payload, i + 1);
      const low = hexValueAt(payload, i + 2);
      if (high !== -1 && low !== -1) {
        bytes[length++] = (high << 4) | low;
        i += 2;
        continue;
      }
    }
    bytes[length++] = char === UNDERSCORE ? SPACE : char;
  }
  return bytes.subarray(0, length);
};

const findEncodedWords = (header: string): readonly EncodedWord[] => {
  const words: EncodedWord[] = [];
  for (const match of header.matchAll(ENCODED_WORD)) {
    const [raw, charset = '', encoding = '', payload = ''] = match;
    words.push({
      start: match.index,
      end: match.index + raw.length,
      raw,
      charset: charset.toLowerCase(),
      isBase64: encoding.toUpperCase() === 'B',
      payload,
    });
  }
  return words;
};

/**
 * Decodes adjacent words of one charset together, as a character's bytes may be split between two
 * of them. All of them stay as sent when any one cannot be decoded.
 */
const decodeRun = (run: readonly EncodedWord[]): string => {
  const [first] = run;
  if (first === undefined) return '';
  const asSent = () => run.map(({ raw }) => raw).join('');
  const payloads: Uint8Array[] = [];
  for (const { isBase64, payload } of run) {
    const bytes = isBase64 ? decodeBase64(payload) : decodeQ(payload);
    if (bytes === null) return asSent();
    payloads.push(bytes);
  }
  return decoderFor(first.charset)?.decode(concatByteArrays(payloads)) ?? asSent();
};

const decodeEncodedWords = (header: string, words: readonly EncodedWord[]): string => {
  let decoded = '';
  let run: EncodedWord[] = [];
  let position = 0;
  for (const word of words) {
    const gap = header.slice(position, word.start);
    // RFC 2047 §6.2: white space between two encoded words is not part of the text.
    const isAdjacent = run.length > 0 && ONLY_WHITE_SPACE.test(gap);
    if (!isAdjacent || run[0]?.charset !== word.charset) {
      decoded += decodeRun(run);
      if (!isAdjacent) decoded += gap;
      run = [];
    }
    run.push(word);
    position = word.end;
  }
  return decoded + decodeRun(run) + header.slice(position);
};

export const decodeRfc2047 = (header: string): string => {
  if (!header.includes('=?')) return header;
  const cached = decodedHeaders.get(header);
  if (cached !== undefined) return cached;

  const words = findEncodedWords(header);
  if (words.length === 0) return header;
  const decoded = decodeEncodedWords(header, words);
  if (decodedHeaders.size >= MAX_CACHED_HEADERS) decodedHeaders.clear();
  decodedHeaders.set(header, decoded);
  return decoded;
};
