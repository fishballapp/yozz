import {
  addAttachmentName,
  BODY_FIELD,
  isAttachmentListFull,
  MAX_BODY_DEPTH,
} from './body-structure-limits.ts';
import { concatByteArrays, PERCENT, stringToBytes } from './bytes.ts';
import { decodeRfc2047 } from './rfc2047.ts';
import type { ImapToken } from './tokenizer.ts';

/** RFC 2231 §3 and §4: one `name*0*=` piece of a parameter value. */
type ParameterSection = {
  readonly index: number;
  readonly isExtended: boolean;
  readonly value: string;
};

const NOT_ASCII = /[\x80-\xff]/;
const HEX_PAIR = /^[0-9a-fA-F]{2}$/;
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const latin1 = new TextDecoder('latin1');

const decodeUtf8OrLatin1 = (bytes: Uint8Array): string => {
  try {
    return utf8Fatal.decode(bytes);
  } catch {
    return latin1.decode(bytes);
  }
};

const textOfToken = (token: ImapToken | undefined): string | null => {
  if (token?.kind === 'atom') return token.value;
  if (token?.kind === 'literal') return decodeUtf8OrLatin1(token.value);
  if (token?.kind !== 'quoted') return null;
  return NOT_ASCII.test(token.value)
    ? decodeUtf8OrLatin1(Uint8Array.from(token.value, char => char.charCodeAt(0)))
    : token.value;
};

/** The index after the list that opens at `start`. */
const skipList = (tokens: readonly ImapToken[], start: number): number => {
  let depth = 1;
  let index = start + 1;
  while (index < tokens.length && depth > 0) {
    const kind = tokens[index++]?.kind;
    if (kind === 'lparen') depth++;
    if (kind === 'rparen') depth--;
  }
  return index;
};

const skipValue = (tokens: readonly ImapToken[], index: number): number =>
  tokens[index]?.kind === 'lparen' ? skipList(tokens, index) : index + 1;

const percentDecode = (text: string): Uint8Array | null => {
  const encoded = stringToBytes(text);
  const decoded = new Uint8Array(encoded.length);
  let length = 0;
  for (let i = 0; i < encoded.length; i++) {
    const byte = encoded[i] ?? 0;
    if (byte !== PERCENT) {
      decoded[length++] = byte;
      continue;
    }
    const hexPair = String.fromCharCode(encoded[i + 1] ?? 0, encoded[i + 2] ?? 0);
    if (!HEX_PAIR.test(hexPair)) return null;
    decoded[length++] = Number.parseInt(hexPair, 16);
    i += 2;
  }
  return decoded.subarray(0, length);
};

/** `suffix` is what follows `name*`: nothing, `0`, or `0*` when that piece is percent-encoded. */
const parameterSectionOf = (suffix: string, value: string): ParameterSection | null => {
  if (suffix === '') return { index: 0, isExtended: true, value };
  const numbered = /^(\d{1,3})(\*?)$/.exec(suffix);
  return numbered === null
    ? null
    : { index: Number(numbered[1]), isExtended: numbered[2] === '*', value };
};

/** Null when the sections do not make one whole, decodable value. */
const joinParameterSections = (unordered: readonly ParameterSection[]): string | null => {
  const sections = unordered.toSorted((a, b) => a.index - b.index);
  const [first] = sections;
  if (first === undefined || sections.some(({ index }, position) => index !== position)) {
    return null;
  }
  // An extended value opens with `charset'language'`, on its first section only.
  const opening = first.isExtended ? /^([^']*)'[^']*'(.*)$/s.exec(first.value) : null;
  if (first.isExtended && opening === null) return null;
  const [, charset = '', firstText = first.value] = opening ?? [];

  const encodedSections: Uint8Array[] = [];
  for (const { index, isExtended, value } of sections) {
    const text = index === 0 ? firstText : value;
    const sectionBytes = isExtended ? percentDecode(text) : stringToBytes(text);
    if (sectionBytes === null) return null;
    encodedSections.push(sectionBytes);
  }
  try {
    const decoded = new TextDecoder(charset || 'utf-8', { fatal: true }).decode(
      concatByteArrays(encodedSections),
    );
    return first.isExtended ? decoded : decodeRfc2047(decoded);
  } catch {
    return null;
  }
};

/** The parameter called `wantedName`, lower case, in the list at `start`. */
const readParameter = (
  tokens: readonly ImapToken[],
  start: number,
  wantedName: string,
): string | null => {
  if (tokens[start]?.kind !== 'lparen') return null;
  const sectionPrefix = `${wantedName}*`;
  const sections: ParameterSection[] = [];
  let plainValue: string | null = null;
  let index = start + 1;
  while (index < tokens.length && tokens[index]?.kind !== 'rparen') {
    const nameToken = tokens[index];
    index = skipValue(tokens, index);
    // A list where a name belongs is garbage: go on from after it.
    if (nameToken?.kind === 'lparen') continue;
    if (index >= tokens.length || tokens[index]?.kind === 'rparen') break;
    const valueToken = tokens[index];
    index = skipValue(tokens, index);

    const name = textOfToken(nameToken)?.toLowerCase();
    const isWanted = name === wantedName || name?.startsWith(sectionPrefix);
    const value = isWanted ? textOfToken(valueToken) : null;
    if (name === undefined || value === null) continue;
    if (name === wantedName) {
      plainValue = value;
      continue;
    }
    const section = parameterSectionOf(name.slice(sectionPrefix.length), value);
    if (section !== null) sections.push(section);
  }
  return (
    joinParameterSections(sections) ?? (plainValue === null ? null : decodeRfc2047(plainValue))
  );
};

const dispositionFieldOf = (type: string, isForwardedMessage: boolean): number => {
  if (type === 'TEXT') return BODY_FIELD.textDisposition;
  return isForwardedMessage ? BODY_FIELD.messageDisposition : BODY_FIELD.disposition;
};

/** Adds the attachment names in the body at `start` to `names`, and returns the index after it. */
const collectAttachmentNames = (
  tokens: readonly ImapToken[],
  start: number,
  depth: number,
  names: string[],
): number => {
  if (tokens[start]?.kind !== 'lparen') return start + 1;
  if (depth > MAX_BODY_DEPTH) return skipList(tokens, start);

  let index = start + 1;
  const skipClosingParen = () => (tokens[index]?.kind === 'rparen' ? index + 1 : index);

  if (tokens[index]?.kind === 'lparen') {
    while (index < tokens.length && tokens[index]?.kind !== 'rparen') {
      index = collectAttachmentNames(tokens, index, depth + 1, names);
    }
    return skipClosingParen();
  }

  const fieldStarts: number[] = [];
  while (index < tokens.length && tokens[index]?.kind !== 'rparen') {
    fieldStarts.push(index);
    index = skipValue(tokens, index);
  }
  const bodyEnd = skipClosingParen();
  if (isAttachmentListFull(names)) return bodyEnd;

  const upperCaseField = (field: number): string =>
    textOfToken(tokens[fieldStarts[field] ?? -1])?.toUpperCase() ?? '';
  const type = upperCaseField(BODY_FIELD.type);
  const subtype = upperCaseField(BODY_FIELD.subtype);
  const isForwardedMessage = type === 'MESSAGE' && (subtype === 'RFC822' || subtype === 'GLOBAL');

  const disposition = fieldStarts[dispositionFieldOf(type, isForwardedMessage)];
  const parameters = fieldStarts[BODY_FIELD.parameters];
  // A disposition is `("ATTACHMENT" ("FILENAME" "a.pdf"))`: its parameters follow its type.
  const filename =
    disposition !== undefined && tokens[disposition]?.kind === 'lparen'
      ? readParameter(tokens, disposition + 2, 'filename')
      : null;
  addAttachmentName(
    names,
    filename ?? (parameters === undefined ? null : readParameter(tokens, parameters, 'name')),
  );

  const messageBody = fieldStarts[BODY_FIELD.messageBody];
  if (isForwardedMessage && messageBody !== undefined && tokens[messageBody]?.kind === 'lparen') {
    collectAttachmentNames(tokens, messageBody, depth + 1, names);
  }
  return bodyEnd;
};

/** Reads the BODYSTRUCTURE whose list opens at `start`. */
export const readAttachmentNames = (tokens: readonly ImapToken[], start: number) => {
  const attachmentNames: string[] = [];
  const nextIndex = collectAttachmentNames(tokens, start, 0, attachmentNames);
  return { attachmentNames, nextIndex };
};
