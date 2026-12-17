import {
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
  SPACE,
  TAB,
  ZERO,
} from './bytes.ts';

// Why a scan stopped. Both are thrown from any depth, and as constants so that a stop allocates
// nothing.
/** The input ends inside this response. */
export const NEED_MORE_INPUT = Symbol('need more input');
/** This response is not one the fast path reads, which says nothing about whether it is valid. */
export const FALL_BACK_TO_GENERAL_PARSER = Symbol('fall back to general parser');

const MAX_UINT32 = 4_294_967_295;

/** Indexed by character: 1 for each that ends an atom. The input is ASCII. */
const ENDS_ATOM = new Uint8Array(128);
for (const char of [SPACE, TAB, CR, LF, LPAREN, RPAREN, LBRACKET, RBRACKET, QUOTE, LBRACE]) {
  ENDS_ATOM[char] = 1;
}

export const fallBackUnless: (isFastPathInput: boolean) => asserts isFastPathInput =
  isFastPathInput => {
    if (!isFastPathInput) throw FALL_BACK_TO_GENERAL_PARSER;
  };

export const isSameName = (name: string, upperCaseName: string): boolean =>
  name === upperCaseName ||
  (name.length === upperCaseName.length && name.toUpperCase() === upperCaseName);

/**
 * Reads IMAP values off the front of one ASCII string. Reading allocates only what it returns, and
 * stops by throwing `NEED_MORE_INPUT` or `FALL_BACK_TO_GENERAL_PARSER`, with the cursor anywhere.
 */
export class FetchFastScanner {
  private readonly input: string;
  private readonly maxLiteralBytes: number;
  private cursor = 0;
  // The next `\` and LF at or after the last place asked about, or -1 for none, so that checking a
  // quoted string for either does not search the rest of the input again.
  private nextBackslash: number;
  private nextLineFeed: number;

  constructor(input: string, maxLiteralBytes: number) {
    this.input = input;
    this.maxLiteralBytes = maxLiteralBytes;
    this.nextBackslash = input.indexOf('\\');
    this.nextLineFeed = input.indexOf('\n');
  }

  get position(): number {
    return this.cursor;
  }

  get isAtEnd(): boolean {
    return this.cursor === this.input.length;
  }

  /** Goes back to a `position` read before, or forward to one. */
  seek(position: number): void {
    this.cursor = position;
  }

  private requireInput(length: number): void {
    if (this.cursor + length > this.input.length) throw NEED_MORE_INPUT;
  }

  /** Whether `char` is at the cursor itself, with no space before it. */
  isNext(char: number): boolean {
    return this.input.charCodeAt(this.cursor) === char;
  }

  /** Skips spaces and returns the character now at the cursor, without consuming it. */
  peekPastSpaces(): number {
    while (this.cursor < this.input.length) {
      const char = this.input.charCodeAt(this.cursor);
      if (char !== SPACE && char !== TAB) return char;
      this.cursor++;
    }
    throw NEED_MORE_INPUT;
  }

  expectChar(expected: number): void {
    fallBackUnless(this.peekPastSpaces() === expected);
    this.cursor++;
  }

  /** Reads `upperCaseText` at the cursor itself, in any case. */
  expectText(upperCaseText: string): void {
    this.requireInput(upperCaseText.length);
    const end = this.cursor + upperCaseText.length;
    fallBackUnless(isSameName(this.input.slice(this.cursor, end), upperCaseText));
    this.cursor = end;
  }

  /** Leaves the cursor on the delimiter that ended the atom: without one, the atom may go on. */
  private skipAtom(): void {
    const atomStart = this.cursor;
    while (this.cursor < this.input.length && ENDS_ATOM[this.input.charCodeAt(this.cursor)] === 0) {
      this.cursor++;
    }
    this.requireInput(1);
    fallBackUnless(this.cursor > atomStart);
  }

  readAtom(): string {
    const atomStart = this.cursor;
    this.skipAtom();
    return this.input.slice(atomStart, this.cursor);
  }

  /**
   * The index of `delimiter` at or after `from`. A line that ends before it is malformed, and more
   * input would not mend it, so that is the general parser's to report.
   */
  private findOnLine(delimiter: string, from: number): number {
    const found = this.input.indexOf(delimiter, from);
    if (this.nextLineFeed !== -1 && this.nextLineFeed < from) {
      this.nextLineFeed = this.input.indexOf('\n', from);
    }
    fallBackUnless(this.nextLineFeed === -1 || (found !== -1 && found < this.nextLineFeed));
    if (found === -1) throw NEED_MORE_INPUT;
    return found;
  }

  /** Returns what is before `delimiter` on this line, and passes the delimiter itself. */
  readUntil(delimiter: string): string {
    const start = this.cursor;
    const end = this.findOnLine(delimiter, start);
    this.cursor = end + 1;
    return this.input.slice(start, end);
  }

  /** A string with an escape in it is the general parser's, so the contents are always a slice. */
  private findClosingQuote(contentStart: number): number {
    const closingQuote = this.findOnLine('"', contentStart);
    if (this.nextBackslash !== -1 && this.nextBackslash < contentStart) {
      this.nextBackslash = this.input.indexOf('\\', contentStart);
    }
    fallBackUnless(this.nextBackslash === -1 || this.nextBackslash > closingQuote);
    return closingQuote;
  }

  private readNumber(maxValue: number): number {
    const digitsStart = this.cursor;
    let value = 0;
    while (this.cursor < this.input.length) {
      const char = this.input.charCodeAt(this.cursor);
      if (!isDigit(char)) break;
      value = value * 10 + (char - ZERO);
      this.cursor++;
    }
    fallBackUnless(this.cursor > digitsStart && value <= maxValue);
    return value;
  }

  readUint32(): number {
    this.peekPastSpaces();
    return this.readNumber(MAX_UINT32);
  }

  /** The digits of a number that may be too large for one, such as Gmail's 64-bit ids. */
  readDigits(): string {
    this.peekPastSpaces();
    const digitsStart = this.cursor;
    while (isDigit(this.input.charCodeAt(this.cursor))) this.cursor++;
    fallBackUnless(this.cursor > digitsStart);
    return this.input.slice(digitsStart, this.cursor);
  }

  expectLineEnd(): void {
    this.requireInput(2);
    fallBackUnless(
      this.input.charCodeAt(this.cursor) === CR && this.input.charCodeAt(this.cursor + 1) === LF,
    );
    this.cursor += 2;
  }

  /** Passes `{123}` CRLF and the bytes it announces; returns their start, the cursor being their end. */
  private skipLiteral(): number {
    this.cursor++;
    this.requireInput(1);
    const byteLength = this.readNumber(this.maxLiteralBytes);
    this.requireInput(1);
    if (this.isNext(PLUS)) this.cursor++;
    this.requireInput(3);
    fallBackUnless(this.isNext(RBRACE));
    this.cursor++;
    this.expectLineEnd();
    const literalStart = this.cursor;
    this.requireInput(byteLength);
    this.cursor += byteLength;
    return literalStart;
  }

  /** RFC 9051 `nstring`: a quoted string, a literal, or `NIL` as null. */
  readNullableString(): string | null {
    const firstChar = this.peekPastSpaces();
    if (firstChar === QUOTE) {
      const contentStart = this.cursor + 1;
      const closingQuote = this.findClosingQuote(contentStart);
      this.cursor = closingQuote + 1;
      return this.input.slice(contentStart, closingQuote);
    }
    if (firstChar === LBRACE) {
      const literalStart = this.skipLiteral();
      return this.input.slice(literalStart, this.cursor);
    }
    fallBackUnless(isSameName(this.readAtom(), 'NIL'));
    return null;
  }

  private skipQuoted(): void {
    this.cursor = this.findClosingQuote(this.cursor + 1) + 1;
  }

  private skipParenthesized(): void {
    let depth = 0;
    do {
      this.requireInput(1);
      const char = this.input.charCodeAt(this.cursor);
      if (char === QUOTE) {
        this.skipQuoted();
      } else if (char === LBRACE) {
        this.skipLiteral();
      } else {
        fallBackUnless(char !== LF);
        if (char === LPAREN) depth++;
        if (char === RPAREN) depth--;
        this.cursor++;
      }
    } while (depth > 0);
  }

  /** Passes one value of any kind, a list whole. */
  skipValue(): void {
    const firstChar = this.peekPastSpaces();
    if (firstChar === QUOTE) {
      this.skipQuoted();
    } else if (firstChar === LBRACE) {
      this.skipLiteral();
    } else if (firstChar === LPAREN) {
      this.skipParenthesized();
    } else {
      this.skipAtom();
    }
  }
}
