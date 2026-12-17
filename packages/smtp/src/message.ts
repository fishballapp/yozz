import { attachmentBodyLength, writeAttachmentBody } from './attachment-body.ts';
import {
  assertNoLineBreak,
  formatHeaders,
  isPrintableAscii,
  type MessageHeaderFields,
  quoteHeaderValue,
} from './headers.ts';

/** A file named in the message, without its body. */
export type MessageAttachmentHead = { readonly filename: string; readonly mimeType: string };
export type MessageAttachment = MessageAttachmentHead & { readonly content: Uint8Array };

export type MessageInput = MessageHeaderFields & {
  readonly text: string;
  /** When present the message is `multipart/alternative`, text first. */
  readonly html?: string;
  /** When present the whole message becomes `multipart/mixed`: the body first, then each file. */
  readonly attachments?: readonly MessageAttachment[];
};

/**
 * A message with each attachment's body left out. `head` is every other byte; the body of the
 * attachment at index `i` belongs at byte offset `splices[i]`, in the order they were given.
 */
export type MessageParts = {
  readonly head: Uint8Array<ArrayBuffer>;
  readonly splices: readonly number[];
};

const encoder = new TextEncoder();

const EQUALS = 0x3d;
const SPACE = 0x20;
const TAB = 0x09;
/** RFC 2045 §6.7: the most characters a quoted-printable line may hold, a soft break's `=` counted. */
const QUOTED_PRINTABLE_LINE_LENGTH = 76;
const QUOTED_PRINTABLE_ESCAPES = Array.from(
  { length: 256 },
  (_, byte) => `=${byte.toString(16).toUpperCase().padStart(2, '0')}`,
);

const toCrlf = (text: string): string => text.replace(/\r?\n/g, '\r\n');

const escapeQuotedPrintable = (line: string): string => {
  const bytes = encoder.encode(line);
  let escaped = '';
  for (const [index, byte] of bytes.entries()) {
    const isBlank = byte === SPACE || byte === TAB;
    // A blank that ends its line is escaped, because a relay may strip it.
    const isLiteral = isBlank
      ? index < bytes.length - 1
      : byte > SPACE && byte <= 0x7e && byte !== EQUALS;
    escaped += isLiteral ? String.fromCharCode(byte) : QUOTED_PRINTABLE_ESCAPES[byte];
  }
  return escaped;
};

const softWrap = (escapedLine: string): string => {
  const lines: string[] = [];
  let start = 0;
  while (escapedLine.length - start > QUOTED_PRINTABLE_LINE_LENGTH) {
    let end = start + QUOTED_PRINTABLE_LINE_LENGTH - 1;
    // A soft break may not split an `=XX` escape.
    if (escapedLine[end - 1] === '=') {
      end -= 1;
    } else if (escapedLine[end - 2] === '=') {
      end -= 2;
    }
    lines.push(`${escapedLine.slice(start, end)}=`);
    start = end;
  }
  return [...lines, escapedLine.slice(start)].join('\r\n');
};

/** RFC 2045 §6.7. */
export const quotedPrintable = (text: string): string =>
  toCrlf(text)
    .split('\r\n')
    .map(line => softWrap(escapeQuotedPrintable(line)))
    .join('\r\n');

/** RFC 2045 §2.7: 7bit is ASCII in lines of at most 998 octets. */
const is7bit = (crlfText: string): boolean =>
  !/[^\t\r\n\x20-\x7e]/.test(crlfText) && !/[^\r\n]{999}/.test(crlfText);

const textPartOf = (contentType: string, text: string): string => {
  const crlfText = toCrlf(text);
  const { encoding, body } = is7bit(crlfText)
    ? { encoding: '7bit', body: crlfText }
    : { encoding: 'quoted-printable', body: quotedPrintable(crlfText) };
  return `Content-Type: ${contentType}; charset=utf-8\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n${body}\r\n`;
};

/** `=_` cannot occur in quoted-printable or base64 (RFC 2045 §6.7), and the UUID covers 7bit text. */
const newBoundary = (): string => `=_yozz_${crypto.randomUUID()}`;

const bodyPartOf = ({ text, html }: Pick<MessageInput, 'text' | 'html'>): string => {
  const textPart = textPartOf('text/plain', text);
  if (html === undefined) return textPart;
  const boundary = newBoundary();
  return `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${textPart}\r\n--${boundary}\r\n${textPartOf('text/html', html)}\r\n--${boundary}--\r\n`;
};

const filenameParameter = (filename: string): string => {
  if (isPrintableAscii(filename)) return `filename=${quoteHeaderValue(filename)}`;
  // RFC 2231's attr-char excludes these too, and `encodeURIComponent` leaves them alone.
  const encoded = encodeURIComponent(filename).replace(
    /[*'()]/g,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `filename*=utf-8''${encoded}`;
};

const attachmentHeadOf = ({ filename, mimeType }: MessageAttachmentHead): string => {
  assertNoLineBreak('filename', filename);
  assertNoLineBreak('Content-Type', mimeType);
  return `Content-Type: ${mimeType}\r\nContent-Disposition: attachment; ${filenameParameter(filename)}\r\nContent-Transfer-Encoding: base64\r\n\r\n`;
};

/** Joins what surrounds the attachment bodies, noting where each body goes between two pieces. */
const joinAroundBodies = (pieces: readonly string[]): MessageParts => {
  const encodedPieces = pieces.map(piece => encoder.encode(piece));
  const head = new Uint8Array(encodedPieces.reduce((length, piece) => length + piece.length, 0));
  let written = 0;
  const pieceEnds = encodedPieces.map(piece => {
    head.set(piece, written);
    written += piece.length;
    return written;
  });
  return { head, splices: pieceEnds.slice(0, -1) };
};

export const buildMessageParts = (
  input: Omit<MessageInput, 'attachments'> & {
    readonly attachments?: readonly MessageAttachmentHead[];
  },
): MessageParts => {
  const headers = formatHeaders(input);
  const bodyPart = bodyPartOf(input);
  const { attachments = [] } = input;
  if (attachments.length === 0) {
    return { head: encoder.encode(`${headers}\r\n${bodyPart}`), splices: [] };
  }

  const boundary = newBoundary();
  const opening = `${headers}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${bodyPart}`;
  const beforeEachBody = attachments.map(
    (attachment, index) =>
      `${index === 0 ? opening : '\r\n'}\r\n--${boundary}\r\n${attachmentHeadOf(attachment)}`,
  );
  return joinAroundBodies([...beforeEachBody, `\r\n\r\n--${boundary}--\r\n`]);
};

/**
 * Puts each attachment at its splice. `writeBody` gets the attachment's own place in the message, so
 * that a body can be encoded there: a copy of one is tens of megabytes.
 */
const spliceAttachments = <Attachment>(
  { head, splices }: MessageParts,
  attachments: readonly Attachment[],
  {
    bodyLength,
    writeBody,
  }: {
    readonly bodyLength: (attachment: Attachment) => number;
    readonly writeBody: (attachment: Attachment, body: Uint8Array) => void;
  },
): Uint8Array<ArrayBuffer> => {
  const message = new Uint8Array(
    attachments.reduce((length, attachment) => length + bodyLength(attachment), head.length),
  );
  let written = 0;
  let headRead = 0;
  for (const [index, splice] of splices.entries()) {
    const attachment = attachments[index];
    if (attachment === undefined) throw new Error(`No body for attachment ${index}`);
    message.set(head.subarray(headRead, splice), written);
    written += splice - headRead;
    headRead = splice;
    const bodyEnd = written + bodyLength(attachment);
    writeBody(attachment, message.subarray(written, bodyEnd));
    written = bodyEnd;
  }
  message.set(head.subarray(headRead), written);
  return message;
};

/** The whole message: `parts` with each body at its splice, in the order the attachments were given. */
export const spliceMessage = (
  parts: MessageParts,
  bodies: readonly Uint8Array[],
): Uint8Array<ArrayBuffer> =>
  spliceAttachments(parts, bodies, {
    bodyLength: body => body.length,
    writeBody: (body, destination) => destination.set(body),
  });

export const buildMessage = (input: MessageInput): Uint8Array => {
  const parts = buildMessageParts(input);
  const { attachments = [] } = input;
  if (attachments.length === 0) return parts.head;
  return spliceAttachments(parts, attachments, {
    bodyLength: ({ content }) => attachmentBodyLength(content),
    writeBody: ({ content }, destination) => writeAttachmentBody(content, destination),
  });
};
