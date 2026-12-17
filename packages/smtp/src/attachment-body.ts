const encoder = new TextEncoder();

const CR = 0x0d;
const LF = 0x0a;
const CRLF_LENGTH = 2;
/** RFC 2045 §6.8: the most characters a line of base64 may hold, its CRLF not counted. */
const BASE64_LINE_LENGTH = 76;
const BASE64_LINE_STRIDE = BASE64_LINE_LENGTH + CRLF_LENGTH;
const FLOAT64_LENGTH = 8;
/** A line is nine float64s and these four bytes. */
const BASE64_LINE_REMAINDER_OFFSET = BASE64_LINE_LENGTH - (BASE64_LINE_LENGTH % FLOAT64_LENGTH);

/** Every full line ends in a CRLF, the last one too when nothing follows it. */
export const attachmentBodyLength = (content: Uint8Array): number => {
  const base64Length = Math.ceil(content.length / 3) * 4;
  return base64Length + Math.floor(base64Length / BASE64_LINE_LENGTH) * CRLF_LENGTH;
};

/** Fills `body`, which is `attachmentBodyLength(content)` long, with `content` in lines of base64. */
export const writeAttachmentBody = (content: Uint8Array, body: Uint8Array): void => {
  const { written: base64Length } = encoder.encodeInto(content.toBase64(), body);

  // The base64 now sits unbroken at the front of `body`. Each line moves right to make room for the
  // CRLFs before it, last line first, so that none is overwritten before it has moved.
  const fullLineCount = Math.floor(base64Length / BASE64_LINE_LENGTH);
  body.copyWithin(
    fullLineCount * BASE64_LINE_STRIDE,
    fullLineCount * BASE64_LINE_LENGTH,
    base64Length,
  );
  // Eight bytes at a time as floats, because `copyWithin` per line is slower. No base64 text reads
  // as a NaN, the one float whose bits may change on the way.
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  for (let line = fullLineCount - 1; line >= 0; line--) {
    const sourceStart = line * BASE64_LINE_LENGTH;
    const destinationStart = line * BASE64_LINE_STRIDE;
    view.setUint32(
      destinationStart + BASE64_LINE_REMAINDER_OFFSET,
      view.getUint32(sourceStart + BASE64_LINE_REMAINDER_OFFSET, true),
      true,
    );
    for (
      let offset = BASE64_LINE_REMAINDER_OFFSET - FLOAT64_LENGTH;
      offset >= 0;
      offset -= FLOAT64_LENGTH
    ) {
      view.setFloat64(destinationStart + offset, view.getFloat64(sourceStart + offset, true), true);
    }
    body[destinationStart + BASE64_LINE_LENGTH] = CR;
    body[destinationStart + BASE64_LINE_LENGTH + 1] = LF;
  }
};

/**
 * An attachment's content as its MIME part carries it. A caller that kept a message as parts rebuilds
 * it from this, so changing the line format changes messages that were already frozen.
 */
export const encodeAttachmentBody = (content: Uint8Array): Uint8Array<ArrayBuffer> => {
  const body = new Uint8Array(attachmentBodyLength(content));
  writeAttachmentBody(content, body);
  return body;
};
