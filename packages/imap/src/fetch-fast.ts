import {
  addAttachmentName,
  BODY_FIELD,
  isAttachmentListFull,
  MAX_BODY_DEPTH,
} from './body-structure-limits.ts';
import { CR, LANGLE, LBRACKET, LF, LPAREN, RANGLE, RPAREN, SPACE, TAB } from './bytes.ts';
import {
  FALL_BACK_TO_GENERAL_PARSER,
  FetchFastScanner,
  fallBackUnless,
  isSameName,
  NEED_MORE_INPUT,
} from './fetch-fast-scanner.ts';
import { emptySummary, type ImapMessageSummary, type SummaryDraft } from './fetch-projection.ts';
import type { ImapAddress, ImapEnvelope } from './response.ts';
import { decodeRfc2047 } from './rfc2047.ts';

const FETCH_VERB = 'FETCH ';
const REFERENCES_FIELD = 'references:';
const HEADER_FIELDS_SECTION = 'HEADER.FIELDS';
const SEEN_FLAG = '\\Seen';

const NO_FLAGS: readonly string[] = [];
const ONLY_SEEN: readonly string[] = [SEEN_FLAG];
const NO_REFERENCES: readonly string[] = [];
const NO_ADDRESSES: readonly ImapAddress[] = [];

/** Indexed by character: 1 for each that ends a message id. The input is ASCII. */
const ENDS_MESSAGE_ID = new Uint8Array(128);
for (const char of [RANGLE, LANGLE, SPACE, TAB, CR, LF]) ENDS_MESSAGE_ID[char] = 1;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The parameter called `upperCaseName` in the list at `listStart`, such as
 * `("CHARSET" "utf-8" "NAME" "a.pdf")`. The scan has already passed it, and goes on from where it was.
 */
const readParameterAt = (
  scanner: FetchFastScanner,
  listStart: number,
  upperCaseName: string,
): string | null => {
  const resumeAt = scanner.position;
  scanner.seek(listStart);
  scanner.expectChar(LPAREN);
  let value: string | null = null;
  while (scanner.peekPastSpaces() !== RPAREN) {
    const name = scanner.readNullableString();
    // `name*` and `name*0` are RFC 2231 charsets and continuations, which the general parser joins.
    fallBackUnless(name !== null && !name.includes('*'));
    if (isSameName(name, upperCaseName)) {
      const rawValue = scanner.readNullableString();
      if (rawValue !== null) value = decodeRfc2047(rawValue);
    } else {
      scanner.skipValue();
    }
  }
  scanner.seek(resumeAt);
  return value;
};

/** Where the parameters start in the `("ATTACHMENT" (…))` at the cursor, which does not move. */
const findDispositionParameters = (scanner: FetchFastScanner): number | null => {
  const dispositionStart = scanner.position;
  scanner.expectChar(LPAREN);
  scanner.skipValue();
  const parametersStart = scanner.peekPastSpaces() === LPAREN ? scanner.position : null;
  scanner.seek(dispositionStart);
  return parametersStart;
};

const collectAttachmentNames = (
  scanner: FetchFastScanner,
  names: string[],
  depth: number,
): void => {
  fallBackUnless(depth <= MAX_BODY_DEPTH);
  scanner.expectChar(LPAREN);

  if (scanner.peekPastSpaces() === LPAREN) {
    for (let char = scanner.peekPastSpaces(); char !== RPAREN; char = scanner.peekPastSpaces()) {
      if (char === LPAREN) {
        collectAttachmentNames(scanner, names, depth + 1);
      } else {
        scanner.skipValue();
      }
    }
    scanner.expectChar(RPAREN);
    return;
  }

  const mediaType = scanner.readNullableString()?.toUpperCase();
  // A MESSAGE part nests an envelope and a body of its own.
  fallBackUnless(mediaType !== 'MESSAGE');
  const dispositionField =
    mediaType === 'TEXT' ? BODY_FIELD.textDisposition : BODY_FIELD.disposition;
  let bodyParameters: number | null = null;
  let dispositionParameters: number | null = null;
  let field: number = BODY_FIELD.subtype;
  for (let char = scanner.peekPastSpaces(); char !== RPAREN; char = scanner.peekPastSpaces()) {
    if (char === LPAREN && field === BODY_FIELD.parameters) bodyParameters = scanner.position;
    if (char === LPAREN && field === dispositionField) {
      dispositionParameters = findDispositionParameters(scanner);
    }
    scanner.skipValue();
    field++;
  }
  scanner.expectChar(RPAREN);

  if (isAttachmentListFull(names)) return;
  addAttachmentName(
    names,
    (dispositionParameters === null
      ? null
      : readParameterAt(scanner, dispositionParameters, 'FILENAME')) ??
      (bodyParameters === null ? null : readParameterAt(scanner, bodyParameters, 'NAME')),
  );
};

const readAttachmentNames = (scanner: FetchFastScanner): readonly string[] => {
  const names: string[] = [];
  collectAttachmentNames(scanner, names, 0);
  return names;
};

const readAddresses = (scanner: FetchFastScanner): readonly ImapAddress[] => {
  if (scanner.peekPastSpaces() !== LPAREN) {
    scanner.readNullableString();
    return NO_ADDRESSES;
  }
  scanner.expectChar(LPAREN);
  const addresses: ImapAddress[] = [];
  while (scanner.peekPastSpaces() !== RPAREN) {
    scanner.expectChar(LPAREN);
    const rawName = scanner.readNullableString();
    scanner.readNullableString(); // The source route, obsolete since RFC 2822.
    const mailbox = scanner.readNullableString();
    const host = scanner.readNullableString();
    scanner.expectChar(RPAREN);
    // A null host marks the start or end of a group, not an address.
    if (host !== null) {
      addresses.push({ name: rawName === null ? null : decodeRfc2047(rawName), mailbox, host });
    }
  }
  scanner.expectChar(RPAREN);
  return addresses;
};

const readEnvelope = (scanner: FetchFastScanner): ImapEnvelope => {
  scanner.expectChar(LPAREN);
  const date = scanner.readNullableString();
  const subjectRaw = scanner.readNullableString();
  // Evaluated in this order, which is the order the fields are sent in.
  const envelope: ImapEnvelope = {
    date,
    subject: subjectRaw === null ? null : decodeRfc2047(subjectRaw),
    subjectRaw,
    from: readAddresses(scanner),
    sender: readAddresses(scanner),
    replyTo: readAddresses(scanner),
    to: readAddresses(scanner),
    cc: readAddresses(scanner),
    bcc: readAddresses(scanner),
    inReplyTo: scanner.readNullableString(),
    messageId: scanner.readNullableString(),
  };
  scanner.expectChar(RPAREN);
  return envelope;
};

const readFlags = (scanner: FetchFastScanner): readonly string[] => {
  scanner.expectChar(LPAREN);
  const flags = scanner.readUntil(')').trim();
  if (flags === '') return NO_FLAGS;
  return flags === SEEN_FLAG ? ONLY_SEEN : flags.split(/[ \t]+/);
};

/** The `<…>` ids from `start` to the end of the header field, following its folded lines. */
const readMessageIds = (header: string, start: number): readonly string[] => {
  const messageIds: string[] = [];
  let position = start;
  while (position < header.length) {
    const idStart = header.indexOf('<', position);
    const lineFeed = header.indexOf('\n', position);
    if (lineFeed !== -1 && (idStart === -1 || lineFeed < idStart)) {
      const nextLineStart = lineFeed + 1;
      const isFolded =
        header.charCodeAt(nextLineStart) === SPACE || header.charCodeAt(nextLineStart) === TAB;
      if (!isFolded) break;
      position = nextLineStart + 1;
      continue;
    }
    if (idStart === -1) break;
    let idEnd = idStart + 1;
    while (idEnd < header.length && ENDS_MESSAGE_ID[header.charCodeAt(idEnd)] === 0) idEnd++;
    const isMessageId = idEnd > idStart + 1 && header.charCodeAt(idEnd) === RANGLE;
    if (isMessageId) messageIds.push(header.slice(idStart, idEnd + 1));
    position = isMessageId ? idEnd + 1 : idEnd;
  }
  return messageIds;
};

const parseReferences = (header: string): readonly string[] => {
  let lineStart = 0;
  while (lineStart + REFERENCES_FIELD.length <= header.length) {
    const valueStart = lineStart + REFERENCES_FIELD.length;
    if (header.slice(lineStart, valueStart).toLowerCase() === REFERENCES_FIELD) {
      return readMessageIds(header, valueStart);
    }
    const lineFeed = header.indexOf('\n', lineStart);
    if (lineFeed === -1) break;
    lineStart = lineFeed + 1;
  }
  return NO_REFERENCES;
};

/** Reads `[HEADER.FIELDS (REFERENCES)] {n}…`; any other section is passed over. */
const readBodySection = (scanner: FetchFastScanner, summary: SummaryDraft): void => {
  scanner.expectChar(LBRACKET);
  const sectionName = scanner.readUntil(']').toUpperCase();
  if (scanner.isNext(LANGLE)) scanner.readUntil('>');
  const section = scanner.readNullableString();
  if (section !== null && sectionName.startsWith(HEADER_FIELDS_SECTION)) {
    summary.references = parseReferences(section);
  }
};

const readFetchItem = (
  scanner: FetchFastScanner,
  itemName: string,
  summary: SummaryDraft,
): void => {
  switch (itemName) {
    case 'UID':
      summary.uid = scanner.readUint32();
      break;
    case 'FLAGS':
      summary.flags = readFlags(scanner);
      break;
    case 'INTERNALDATE':
      summary.internalDate = scanner.readNullableString() ?? '';
      break;
    case 'RFC822.SIZE':
      summary.size = scanner.readUint32();
      break;
    case 'ENVELOPE':
      summary.envelope = readEnvelope(scanner);
      break;
    case 'X-GM-THRID':
      summary.gmailThreadId = scanner.readDigits();
      break;
    case 'BODYSTRUCTURE':
      summary.attachmentNames = readAttachmentNames(scanner);
      break;
    case 'BODY':
    case 'BODY.PEEK':
      // A body structure when a list follows the name, and a section when a bracket does.
      if (scanner.isNext(LBRACKET)) {
        readBodySection(scanner, summary);
      } else {
        fallBackUnless(scanner.isNext(LPAREN));
        summary.attachmentNames = readAttachmentNames(scanner);
      }
      break;
    default: {
      const upperCaseName = itemName.toUpperCase();
      fallBackUnless(upperCaseName !== itemName);
      readFetchItem(scanner, upperCaseName, summary);
    }
  }
};

/** Reads one `* 12 FETCH (…)` CRLF, leaving the cursor after it. */
const readFetchResponse = (scanner: FetchFastScanner): ImapMessageSummary => {
  scanner.expectText('* ');
  const summary = emptySummary(scanner.readUint32());
  scanner.peekPastSpaces();
  scanner.expectText(FETCH_VERB);

  scanner.expectChar(LPAREN);
  while (scanner.peekPastSpaces() !== RPAREN) {
    readFetchItem(scanner, scanner.readAtom(), summary);
  }
  scanner.expectChar(RPAREN);
  scanner.expectLineEnd();
  return summary;
};

/** Null unless every byte is ASCII: only then is a string index also a byte offset. */
const decodeAscii = (bytes: Uint8Array): string | null => {
  try {
    const text = strictUtf8.decode(bytes);
    return text.length === bytes.length ? text : null;
  } catch {
    return null;
  }
};

export type FetchDrain = {
  /** How many leading bytes of `unread` became summaries: always whole responses, often none. */
  readonly consumedBytes: number;
  /**
   * What the bytes after `consumedBytes` are waiting for.
   *
   * - `needs-more-input`: they are empty or the start of a FETCH response. Read more, then drain
   *   again from the same place.
   * - `needs-general-parser`: they start with a response this path does not read: not a FETCH, an
   *   unusual one, or a malformed one. The general parser must take that one response; the rest can
   *   be drained again.
   */
  readonly remainder: 'needs-more-input' | 'needs-general-parser';
};

/**
 * The fast path for summaries: decodes `unread` once, then appends a summary to `summaries` for each
 * complete FETCH response at its front, stopping at the first response it cannot finish. Nothing of
 * that response is consumed or appended, so whoever reads it next sees it whole.
 */
export const drainFetchSummaries = (
  unread: Uint8Array,
  maxLiteralBytes: number,
  summaries: ImapMessageSummary[],
): FetchDrain => {
  const input = decodeAscii(unread);
  if (input === null) return { consumedBytes: 0, remainder: 'needs-general-parser' };
  const scanner = new FetchFastScanner(input, maxLiteralBytes);

  let consumedBytes = 0;
  try {
    while (!scanner.isAtEnd) {
      summaries.push(readFetchResponse(scanner));
      consumedBytes = scanner.position;
    }
    return { consumedBytes, remainder: 'needs-more-input' };
  } catch (stop) {
    if (stop === NEED_MORE_INPUT) return { consumedBytes, remainder: 'needs-more-input' };
    if (stop === FALL_BACK_TO_GENERAL_PARSER) {
      return { consumedBytes, remainder: 'needs-general-parser' };
    }
    throw stop;
  }
};
