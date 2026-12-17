/** How deep a BODYSTRUCTURE is followed: no real message nests this far, a hostile one could. */
export const MAX_BODY_DEPTH = 32;
const MAX_ATTACHMENT_NAMES = 64;
const MAX_ATTACHMENT_NAME_LENGTH = 255;

/** Where RFC 9051 §7.5.2 puts each field of a single-part body, counting from the type at 0. */
export const BODY_FIELD = {
  type: 0,
  subtype: 1,
  parameters: 2,
  disposition: 8,
  /** A text part carries its line count first. */
  textDisposition: 9,
  /** A forwarded message carries its envelope, its own body and its line count first. */
  messageBody: 8,
  messageDisposition: 11,
} as const;

/** Both parsers stop reading names here, so that a message can add only so many to a summary. */
export const isAttachmentListFull = (names: readonly string[]): boolean =>
  names.length >= MAX_ATTACHMENT_NAMES;

export const addAttachmentName = (names: string[], rawName: string | null): void => {
  const name = rawName?.trim() ?? '';
  if (name === '' || name.length > MAX_ATTACHMENT_NAME_LENGTH || names.includes(name)) return;
  names.push(name);
};
