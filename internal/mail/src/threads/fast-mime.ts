/**
 * The two shapes most mail has, decoded without a MIME parser: one text or HTML part, or a flat
 * `multipart/alternative` of them, unencoded. `tryFastMime` answers only where PostalMime would say
 * the same. Anything else is null, and the caller parses it in full.
 */
export type FastMimeBody = {
  readonly text?: string | undefined;
  readonly html?: string | undefined;
  readonly listUnsubscribe: string | undefined;
};

type PartHeaders = {
  readonly contentType: string;
  /** `contentType` without its parameters, or '' when the part names none. */
  readonly mediaType: string;
  readonly isUtf8: boolean;
  readonly listUnsubscribe: string | undefined;
};

const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;

const UTF8_CHARSETS = new Set(['utf-8', 'utf8']);
const ASCII_CHARSETS = new Set(['us-ascii', 'ascii']);
/** The encodings that leave a part's bytes as they are. */
const IDENTITY_ENCODINGS = new Set(['', '7bit', '8bit', 'binary']);

const CHARSET_PARAMETER = /;\s*charset\s*=\s*"?([^";\s]+)"?/i;
const BOUNDARY_PARAMETER = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i;
/** RFC 3676 text, whose soft line breaks have to be joined. */
const FLOWED_PARAMETER = /;\s*format\s*=\s*"?flowed/i;
/** RFC 5322's field name. */
const HEADER_NAME = /^[!-9;-~]+$/;
const FOLDED_LINE_BREAK = /\r?\n[ \t]+/g;
/** What follows the boundary in the last delimiter. With words there, the line is content. */
const CLOSING_DELIMITER_END = /^--[ \t]*\r?\n/;
const BLANK_LINE = /\r?\n\r?\n/;
const NON_ASCII = /[\u0080-\uffff]/;
/** Opens a run of ISO-2022-JP: Japanese in seven-bit bytes, which HTML may declare only in its `<meta>`. */
const ESCAPE = '\u001b';

const utf8Decoder = new TextDecoder('utf-8');
/** Keeps a leading byte order mark: dropping it would turn a line a strict parser skips into a header. */
const headerDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** The index just past the first blank line, where the headers end; -1 when there is none. */
const bodyStartOf = (raw: Uint8Array): number => {
  let lineStart = 0;
  while (lineStart < raw.length) {
    const lineFeed = raw.indexOf(LINE_FEED, lineStart);
    if (lineFeed === -1) return -1;
    const isBlank =
      lineFeed === lineStart || (lineFeed === lineStart + 1 && raw[lineStart] === CARRIAGE_RETURN);
    if (isBlank) return lineFeed + 1;
    lineStart = lineFeed + 1;
  }
  return -1;
};

/** The first value of each header, by lowercase name; null for a line only a full parser should judge. */
const headerFieldsOf = (block: string): ReadonlyMap<string, string> | null => {
  const fields = new Map<string, string>();
  for (const line of block.replace(FOLDED_LINE_BREAK, ' ').split('\n')) {
    if (line === '' || line === '\r') continue;
    const colon = line.indexOf(':');
    const name = line.slice(0, Math.max(colon, 0));
    if (!HEADER_NAME.test(name)) return null;
    const key = name.toLowerCase();
    if (!fields.get(key)) fields.set(key, line.slice(colon + 1).trim());
  }
  return fields;
};

/** A part's headers; null for a part that is encoded, attached, flowed or in a legacy charset. */
const partHeadersOf = (block: string): PartHeaders | null => {
  const fields = headerFieldsOf(block);
  if (fields === null) return null;
  const contentType = fields.get('content-type') ?? '';
  const encoding = fields.get('content-transfer-encoding')?.toLowerCase() ?? '';
  const disposition = fields.get('content-disposition')?.toLowerCase() ?? '';
  const charset = CHARSET_PARAMETER.exec(contentType)?.[1]?.toLowerCase();
  const isUtf8 = charset !== undefined && UTF8_CHARSETS.has(charset);
  const isPlainlyReadable =
    IDENTITY_ENCODINGS.has(encoding) &&
    !disposition.startsWith('attachment') &&
    !FLOWED_PARAMETER.test(contentType) &&
    (charset === undefined || isUtf8 || ASCII_CHARSETS.has(charset));
  if (!isPlainlyReadable) return null;
  return {
    contentType,
    mediaType: (contentType.split(';', 1)[0] ?? '').trim().toLowerCase(),
    isUtf8,
    listUnsubscribe: fields.get('list-unsubscribe'),
  };
};

/** The bytes were read as UTF-8. Where a part does not say so, only ASCII is sure to read the same. */
const isDecodedRight = ({ isUtf8 }: PartHeaders, content: string) =>
  isUtf8 || !(NON_ASCII.test(content) || content.includes(ESCAPE));

const isPlainText = ({ mediaType }: PartHeaders) => mediaType === '' || mediaType === 'text/plain';
const isHtml = ({ mediaType }: PartHeaders) => mediaType === 'text/html';

/** One part's headers and content, from the text between two delimiters. */
const splitPart = (section: string): { headers: PartHeaders; content: string } | null => {
  // The delimiter's own line break comes first, and the one before the next delimiter is not content.
  const lineBreak = /^\r?\n/.exec(section)?.[0];
  if (lineBreak === undefined || !section.endsWith('\n')) return null;
  const part = section.slice(lineBreak.length, section.endsWith('\r\n') ? -2 : -1);
  const blankLine = BLANK_LINE.exec(part);
  if (blankLine === null) return null;
  const headers = partHeadersOf(part.slice(0, blankLine.index));
  const content = part.slice(blankLine.index + blankLine[0].length);
  return headers && isDecodedRight(headers, content) ? { headers, content } : null;
};

const joinParts = (parts: readonly string[]) => (parts.length > 0 ? parts.join('\n') : undefined);

const alternativesOf = (
  body: string,
  { contentType, listUnsubscribe }: PartHeaders,
): FastMimeBody | null => {
  const boundaryMatch = BOUNDARY_PARAMETER.exec(contentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (boundary === undefined) return null;
  // The line break is for a closing delimiter that ends the message without one.
  const [preamble = '', ...sections] = `${body}\n`.split(`--${boundary}`);
  if (preamble !== '' && !preamble.endsWith('\n')) return null;
  const texts: string[] = [];
  const htmls: string[] = [];
  for (const section of sections) {
    if (CLOSING_DELIMITER_END.test(section)) {
      const hasParts = texts.length + htmls.length > 0;
      return hasParts ? { text: joinParts(texts), html: joinParts(htmls), listUnsubscribe } : null;
    }
    const part = splitPart(section);
    if (part === null) return null;
    if (isPlainText(part.headers)) {
      texts.push(part.content);
    } else if (isHtml(part.headers)) {
      htmls.push(part.content);
    } else {
      return null;
    }
  }
  // No closing delimiter: the message was cut short.
  return null;
};

export const tryFastMime = (raw: Uint8Array): FastMimeBody | null => {
  const bodyStart = bodyStartOf(raw);
  if (bodyStart === -1) return null;
  const headers = partHeadersOf(headerDecoder.decode(raw.subarray(0, bodyStart)));
  if (headers === null) return null;
  const isAlternative = headers.mediaType === 'multipart/alternative';
  if (!isAlternative && !isPlainText(headers) && !isHtml(headers)) return null;

  const body = utf8Decoder.decode(raw.subarray(bodyStart));
  if (isAlternative) return alternativesOf(body, headers);
  if (!isDecodedRight(headers, body)) return null;
  const { listUnsubscribe } = headers;
  return isHtml(headers) ? { html: body, listUnsubscribe } : { text: body, listUnsubscribe };
};
