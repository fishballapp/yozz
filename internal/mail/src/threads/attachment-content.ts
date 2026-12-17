/**
 * What a received attachment is, for every client to state the same way. Pure functions over bytes and
 * strings, each linear in its input, since the name and the bytes are the sender's.
 */
export { emlFilenameOf, savedName } from '../message/file-name.ts';
export {
  ATTACHMENT_NOTES_DESCRIPTION,
  type AttachmentFacts,
  type AttachmentNote,
  type AttachmentNoteCode,
  attachmentFactFields,
  attachmentFactsOf,
  DETECTED_TYPE_DESCRIPTION,
  noteText,
} from './attachment-notes.ts';
export { MAX_TEXT_PREVIEW_BYTES, type Preview, previewOf } from './attachment-preview.ts';
export { type DetectedType, decodeText, detectedTypeOf } from './attachment-type.ts';
