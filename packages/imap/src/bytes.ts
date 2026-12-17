export const TAB = 0x09;
export const LF = 0x0a;
export const CR = 0x0d;
export const SPACE = 0x20;
export const QUOTE = 0x22;
export const PERCENT = 0x25;
export const LPAREN = 0x28;
export const RPAREN = 0x29;
export const ASTERISK = 0x2a;
export const PLUS = 0x2b;
export const ZERO = 0x30;
export const NINE = 0x39;
export const LANGLE = 0x3c;
export const EQUALS = 0x3d;
export const RANGLE = 0x3e;
export const LBRACKET = 0x5b;
export const BACKSLASH = 0x5c;
export const RBRACKET = 0x5d;
export const UNDERSCORE = 0x5f;
export const LBRACE = 0x7b;
export const RBRACE = 0x7d;

const asciiDecoder = new TextDecoder('ascii');
const textEncoder = new TextEncoder();

export const asciiToString = (bytes: Uint8Array): string => asciiDecoder.decode(bytes);
export const stringToBytes = (str: string): Uint8Array => textEncoder.encode(str);
export const isDigit = (byte: number): boolean => byte >= ZERO && byte <= NINE;

export const rawBytesToString = (bytes: Uint8Array): string => {
  for (let i = 0; i < bytes.length; i++) {
    if ((bytes[i] ?? 0) >= 0x80) {
      let out = '';
      for (let j = 0; j < bytes.length; j += 0x8000) {
        out += String.fromCharCode(...bytes.subarray(j, j + 0x8000));
      }
      return out;
    }
  }
  return asciiDecoder.decode(bytes);
};

export const concatByteArrays = (arrays: readonly Uint8Array[]): Uint8Array => {
  if (arrays.length === 1 && arrays[0] !== undefined) return arrays[0];
  let total = 0;
  for (const arr of arrays) total += arr.length;
  const result = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
};
