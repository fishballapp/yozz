import { readAttachmentNames } from './body-structure.ts';
import { asciiToString } from './bytes.ts';
import { type ImapResponseCode, type ImapResult, protocolFailure } from './result.ts';
import { decodeRfc2047 } from './rfc2047.ts';
import type { ImapToken } from './tokenizer.ts';
import { decodeModifiedUtf7 } from './utf7.ts';

export type ImapAddress = {
  readonly name: string | null;
  readonly mailbox: string | null;
  readonly host: string | null;
};
export type ImapEnvelope = {
  readonly date: string | null;
  readonly subject: string | null;
  readonly subjectRaw: string | null;
  readonly from: readonly ImapAddress[];
  readonly sender: readonly ImapAddress[];
  readonly replyTo: readonly ImapAddress[];
  readonly to: readonly ImapAddress[];
  readonly cc: readonly ImapAddress[];
  readonly bcc: readonly ImapAddress[];
  readonly inReplyTo: string | null;
  readonly messageId: string | null;
};
export type ImapFetchItem =
  | { readonly kind: 'flags'; readonly flags: readonly string[] }
  | { readonly kind: 'envelope'; readonly envelope: ImapEnvelope }
  | { readonly kind: 'internalDate'; readonly date: string }
  | { readonly kind: 'size'; readonly size: number }
  | { readonly kind: 'uid'; readonly uid: number }
  | {
      readonly kind: 'body';
      readonly section: string;
      readonly origin?: number;
      readonly bytes: Uint8Array | null;
    }
  | { readonly kind: 'bodyStructure'; readonly attachmentNames: readonly string[] }
  | { readonly kind: 'gmailThreadId'; readonly id: string }
  | { readonly kind: 'other'; readonly name: string };
export type ImapMailbox = {
  readonly name: string;
  readonly delimiter: string | null;
  readonly attributes: readonly string[];
};
export type ImapUntagged =
  | {
      readonly kind: 'status';
      readonly status: 'OK' | 'NO' | 'BAD' | 'BYE' | 'PREAUTH';
      readonly code: ImapResponseCode | null;
      readonly text: string;
    }
  | { readonly kind: 'capability'; readonly capabilities: readonly string[] }
  | { readonly kind: 'list'; readonly mailbox: ImapMailbox }
  | { readonly kind: 'flags'; readonly flags: readonly string[] }
  | { readonly kind: 'exists' | 'recent'; readonly count: number }
  | { readonly kind: 'expunge'; readonly seq: number }
  | { readonly kind: 'fetch'; readonly seq: number; readonly items: readonly ImapFetchItem[] }
  | { readonly kind: 'search'; readonly uids: readonly number[] }
  | { readonly kind: 'unknown'; readonly name: string; readonly rest: readonly string[] };
export type ImapTagged = {
  readonly kind: 'tagged';
  readonly tag: string;
  readonly status: 'OK' | 'NO' | 'BAD';
  readonly code: ImapResponseCode | null;
  readonly text: string;
};
export type ImapContinuation = { readonly kind: 'continuation'; readonly text: string };
export type ImapResponse =
  | ImapTagged
  | { readonly kind: 'untagged'; readonly untagged: ImapUntagged }
  | ImapContinuation;

const NO_ADDRESSES: readonly ImapAddress[] = [];
const PARTIAL_ORIGIN = /^<(\d+)(?:\.\d+)?>$/;
const CODES_WITHOUT_ARGS: Record<string, ImapResponseCode> = {
  'READ-ONLY': { kind: 'readOnly' },
  'READ-WRITE': { kind: 'readWrite' },
  ALERT: { kind: 'alert' },
};
const PUNCTUATION_TEXT: Record<string, string> = {
  plus: '+',
  nil: 'NIL',
  lparen: '(',
  rparen: ')',
  lbracket: '[',
  rbracket: ']',
};

const tokenToString = (token: ImapToken | undefined): string | null => {
  if (token === undefined || token.kind === 'nil') return null;
  if (token.kind === 'quoted' || token.kind === 'atom') return token.value;
  if (token.kind === 'number') return String(token.value);
  return token.kind === 'literal' ? asciiToString(token.value) : null;
};

const tokenText = (token: ImapToken): string =>
  tokenToString(token) ?? PUNCTUATION_TEXT[token.kind] ?? '';

const stringsOf = (tokens: readonly ImapToken[]): readonly string[] =>
  tokens.flatMap(token => tokenToString(token) ?? []);

const atomsOf = (tokens: readonly ImapToken[]): readonly string[] =>
  tokens.flatMap(token => (token.kind === 'atom' ? [token.value] : []));

/** The index after the `)` at or after `start`. */
const skipPastClosingParen = (tokens: readonly ImapToken[], start: number): number => {
  let index = start;
  while (index < tokens.length && tokens[index]?.kind !== 'rparen') index++;
  return Math.min(index + 1, tokens.length);
};

const parseAddressList = (tokens: readonly ImapToken[], start: number) => {
  if (tokens[start]?.kind !== 'lparen') return { addresses: NO_ADDRESSES, nextIndex: start + 1 };
  let index = start + 1;
  const addresses: ImapAddress[] = [];
  while (index < tokens.length) {
    const token = tokens[index++];
    if (token === undefined || token.kind === 'rparen') break;
    if (token.kind !== 'lparen') continue;
    // The second of the four fields is the source route, obsolete since RFC 2822.
    const rawName = tokenToString(tokens[index]);
    const mailbox = tokenToString(tokens[index + 2]);
    const host = tokenToString(tokens[index + 3]);
    index = skipPastClosingParen(tokens, index + 4);
    // A null host marks the start or end of a group, not an address.
    if (host !== null) {
      addresses.push({ name: rawName !== null ? decodeRfc2047(rawName) : null, mailbox, host });
    }
  }
  return { addresses, nextIndex: index };
};

const parseEnvelope = (tokens: readonly ImapToken[], start: number) => {
  if (tokens[start]?.kind !== 'lparen') return null;
  let index = start + 1;
  const readString = () => tokenToString(tokens[index++]);
  const readAddresses = () => {
    const { addresses, nextIndex } = parseAddressList(tokens, index);
    index = nextIndex;
    return addresses;
  };
  const date = readString();
  const subjectRaw = readString();
  // Evaluated in this order, which is the order the fields are sent in.
  const envelope: ImapEnvelope = {
    date,
    subject: subjectRaw !== null ? decodeRfc2047(subjectRaw) : null,
    subjectRaw,
    from: readAddresses(),
    sender: readAddresses(),
    replyTo: readAddresses(),
    to: readAddresses(),
    cc: readAddresses(),
    bcc: readAddresses(),
    inReplyTo: readString(),
    messageId: readString(),
  };
  return { envelope, nextIndex: skipPastClosingParen(tokens, index) };
};

const readParenAtoms = (tokens: readonly ImapToken[], start: number) => {
  const atoms: string[] = [];
  if (tokens[start]?.kind !== 'lparen') return { atoms, nextIndex: start };
  let index = start + 1;
  while (index < tokens.length && tokens[index]?.kind !== 'rparen') {
    const token = tokens[index++];
    if (token?.kind === 'atom') atoms.push(token.value);
  }
  return { atoms, nextIndex: skipPastClosingParen(tokens, index) };
};

const bodyBytesOf = (token: ImapToken | undefined): Uint8Array | null => {
  if (token?.kind === 'literal') return token.value;
  return token?.kind === 'quoted'
    ? Uint8Array.from(token.value, char => char.charCodeAt(0) & 0xff)
    : null;
};

/** Reads `[HEADER.FIELDS (REFERENCES)]<0> {n}…` from its opening bracket. */
const parseBodySection = (tokens: readonly ImapToken[], start: number) => {
  let index = start + 1;
  const sectionParts: string[] = [];
  while (index < tokens.length && tokens[index]?.kind !== 'rbracket') {
    const token = tokens[index++];
    if (token !== undefined) sectionParts.push(tokenText(token));
  }
  if (tokens[index]?.kind === 'rbracket') index++;
  const originToken = tokens[index];
  const originDigits =
    originToken?.kind === 'atom' ? PARTIAL_ORIGIN.exec(originToken.value)?.[1] : undefined;
  if (originDigits !== undefined) index++;
  const item: ImapFetchItem = {
    kind: 'body',
    section: sectionParts.join(' '),
    ...(originDigits !== undefined && { origin: Number(originDigits) }),
    bytes: bodyBytesOf(tokens[index]),
  };
  return { item, nextIndex: index + 1 };
};

type ParsedFetchItem = { readonly item: ImapFetchItem | null; readonly nextIndex: number };

/** Reads the value at `index` of the item called `name`; the item is null when it is malformed. */
const parseFetchItem = (
  tokens: readonly ImapToken[],
  index: number,
  name: string,
): ParsedFetchItem => {
  const token = tokens[index];
  const nextIndex = index + 1;
  switch (name) {
    case 'UID':
      return { item: { kind: 'uid', uid: token?.kind === 'number' ? token.value : 0 }, nextIndex };
    case 'RFC822.SIZE':
      return {
        item: { kind: 'size', size: token?.kind === 'number' ? token.value : 0 },
        nextIndex,
      };
    case 'INTERNALDATE':
      return { item: { kind: 'internalDate', date: tokenToString(token) ?? '' }, nextIndex };
    case 'FLAGS': {
      if (token?.kind !== 'lparen') return { item: null, nextIndex };
      const { atoms, nextIndex: flagsEnd } = readParenAtoms(tokens, index);
      return { item: { kind: 'flags', flags: atoms }, nextIndex: flagsEnd };
    }
    case 'ENVELOPE': {
      const parsed = parseEnvelope(tokens, index);
      if (parsed === null) return { item: null, nextIndex };
      return {
        item: { kind: 'envelope', envelope: parsed.envelope },
        nextIndex: parsed.nextIndex,
      };
    }
    case 'BODYSTRUCTURE':
    case 'BODY':
    case 'BODY.PEEK': {
      if (token?.kind === 'lbracket') return parseBodySection(tokens, index);
      if (token?.kind !== 'lparen') return { item: null, nextIndex };
      const { attachmentNames, nextIndex: structureEnd } = readAttachmentNames(tokens, index);
      return { item: { kind: 'bodyStructure', attachmentNames }, nextIndex: structureEnd };
    }
    case 'X-GM-THRID': {
      const id = tokenToString(token);
      const isThreadId = id !== null && /^\d+$/.test(id);
      return { item: isThreadId ? { kind: 'gmailThreadId', id } : null, nextIndex };
    }
    default:
      return { item: { kind: 'other', name }, nextIndex };
  }
};

const parseFetchItems = (tokens: readonly ImapToken[], start: number): readonly ImapFetchItem[] => {
  if (tokens[start]?.kind !== 'lparen') return [];
  const items: ImapFetchItem[] = [];
  let index = start + 1;
  while (index < tokens.length) {
    const token = tokens[index++];
    if (token === undefined || token.kind === 'rparen') break;
    if (token.kind !== 'atom') continue;
    const { item, nextIndex } = parseFetchItem(tokens, index, token.value.toUpperCase());
    if (item !== null) items.push(item);
    index = nextIndex;
  }
  return items;
};

const tokensToText = (tokens: readonly ImapToken[], start: number): string =>
  tokens.slice(start).map(tokenText).join(' ');

const responseCodeOf = (name: string, args: readonly ImapToken[]): ImapResponseCode => {
  const codeWithoutArgs = CODES_WITHOUT_ARGS[name];
  if (codeWithoutArgs !== undefined) return codeWithoutArgs;
  switch (name) {
    case 'CAPABILITY':
      return { kind: 'capability', capabilities: atomsOf(args) };
    case 'PERMANENTFLAGS':
      return { kind: 'permanentFlags', flags: readParenAtoms(args, 0).atoms };
    case 'UIDVALIDITY':
    case 'UIDNEXT': {
      const [valueToken] = args;
      return {
        kind: name === 'UIDVALIDITY' ? 'uidValidity' : 'uidNext',
        value: valueToken?.kind === 'number' ? valueToken.value : 0,
      };
    }
    default:
      return { kind: 'other', code: name, args: stringsOf(args) };
  }
};

/** Reads `[CODE …] text`, where the bracketed response code is optional (RFC 9051 §7.1). */
const parseCodeAndText = (tokens: readonly ImapToken[], start: number) => {
  const nameToken = tokens[start + 1];
  if (tokens[start]?.kind !== 'lbracket' || nameToken?.kind !== 'atom') {
    return { code: null, text: tokensToText(tokens, start) };
  }
  const argsStart = start + 2;
  const closingBracket = tokens.findIndex(
    ({ kind }, index) => index >= argsStart && kind === 'rbracket',
  );
  const argsEnd = closingBracket === -1 ? tokens.length : closingBracket;
  return {
    code: responseCodeOf(nameToken.value.toUpperCase(), tokens.slice(argsStart, argsEnd)),
    text: tokensToText(tokens, argsEnd + 1),
  };
};

/** Reads `* 12 EXISTS` and the like; null for a verb this client does not know. */
const parseNumberedUntagged = (
  tokens: readonly ImapToken[],
  number: number,
  verb: string,
): ImapUntagged | null => {
  switch (verb) {
    case 'FETCH':
      return { kind: 'fetch', seq: number, items: parseFetchItems(tokens, 3) };
    case 'EXISTS':
      return { kind: 'exists', count: number };
    case 'RECENT':
      return { kind: 'recent', count: number };
    case 'EXPUNGE':
      return { kind: 'expunge', seq: number };
    default:
      return null;
  }
};

/** Reads `* LIST …` and the like; null for a name this client does not know. */
const parseNamedUntagged = (tokens: readonly ImapToken[], name: string): ImapUntagged | null => {
  switch (name) {
    case 'OK':
    case 'NO':
    case 'BAD':
    case 'BYE':
    case 'PREAUTH':
      return { kind: 'status', status: name, ...parseCodeAndText(tokens, 2) };
    case 'CAPABILITY':
      return { kind: 'capability', capabilities: atomsOf(tokens.slice(2)) };
    case 'FLAGS':
      return { kind: 'flags', flags: readParenAtoms(tokens, 2).atoms };
    case 'LIST': {
      const { atoms: attributes, nextIndex } = readParenAtoms(tokens, 2);
      return {
        kind: 'list',
        mailbox: {
          attributes,
          delimiter: tokenToString(tokens[nextIndex]),
          name: decodeModifiedUtf7(tokenToString(tokens[nextIndex + 1]) ?? ''),
        },
      };
    }
    case 'SEARCH':
      return {
        kind: 'search',
        uids: tokens.slice(2).flatMap(token => (token.kind === 'number' ? [token.value] : [])),
      };
    default:
      return null;
  }
};

const parseUntagged = (tokens: readonly ImapToken[]): ImapUntagged | null => {
  const [, second, third] = tokens;
  if (second === undefined) return null;
  const known = (() => {
    if (second.kind === 'atom') return parseNamedUntagged(tokens, second.value.toUpperCase());
    return second.kind === 'number' && third?.kind === 'atom'
      ? parseNumberedUntagged(tokens, second.value, third.value.toUpperCase())
      : null;
  })();
  return (
    known ?? {
      kind: 'unknown',
      name: String(tokenToString(second)),
      rest: stringsOf(tokens.slice(2)),
    }
  );
};

export const parseResponse = (tokens: readonly ImapToken[]): ImapResult<ImapResponse> => {
  const [first, second] = tokens;
  if (first === undefined) return protocolFailure('Empty response line');
  if (first.kind === 'plus') {
    return { ok: true, value: { kind: 'continuation', text: tokensToText(tokens, 1) } };
  }
  if (first.kind === 'atom' && first.value === '*') {
    const untagged = parseUntagged(tokens);
    return untagged === null
      ? protocolFailure('Bare * untagged marker')
      : { ok: true, value: { kind: 'untagged', untagged } };
  }
  if (first.kind === 'atom' && second?.kind === 'atom') {
    const status = second.value.toUpperCase();
    if (status === 'OK' || status === 'NO' || status === 'BAD') {
      return {
        ok: true,
        value: { kind: 'tagged', tag: first.value, status, ...parseCodeAndText(tokens, 2) },
      };
    }
  }
  return protocolFailure(`Unrecognised IMAP response line starting with ${first.kind}`);
};
