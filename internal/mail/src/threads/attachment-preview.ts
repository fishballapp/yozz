import type { Attachment } from '../message/attachment.ts';
import { claimedPreviewKind } from './attachment-claims.ts';
import { attachmentFactsOf } from './attachment-notes.ts';
import {
  type DetectedType,
  detectedTypeOf,
  looksLikeText,
  type SafeImageType,
} from './attachment-type.ts';
import { SAFE_INLINE_IMAGE_MIME_TYPES } from './image-types.ts';

export type Preview =
  | { readonly kind: 'image'; readonly mimeType: SafeImageType }
  | { readonly kind: 'text' }
  | { readonly kind: 'pdf' };

/** One `<pre>` of a 30 MB log takes seconds to lay out, and a file that size is a download anyway. */
export const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

const SAFE_IMAGE_TYPES: ReadonlySet<string> = new Set(SAFE_INLINE_IMAGE_MIME_TYPES);
const isSafeImageType = (type: DetectedType): type is SafeImageType => SAFE_IMAGE_TYPES.has(type);

/**
 * What a client may open in place, or null for a download only. The sender's label and the bytes
 * must agree on a kind that cannot become a document with script (DECISIONS.md, 2026-10-15), so HTML
 * and SVG only download.
 */
export const previewOf = (attachment: Attachment): Preview | null => {
  const { name, mimeType, content } = attachment;
  if (!content) return null;
  const claimedKind = claimedPreviewKind(name, mimeType?.toLowerCase() ?? '');
  if (claimedKind === 'image') {
    // The bytes name the type, so a PNG labelled `image/jpeg` still previews, as a PNG.
    const detectedType = detectedTypeOf(content);
    return detectedType && isSafeImageType(detectedType)
      ? { kind: 'image', mimeType: detectedType }
      : null;
  }
  if (claimedKind === 'pdf') {
    // It opens in a tab, outside the app, past the question the notes would ask.
    const { detectedType, notes } = attachmentFactsOf(attachment);
    return detectedType === 'application/pdf' && notes.length === 0 ? { kind: 'pdf' } : null;
  }
  return claimedKind === 'text' &&
    content.byteLength <= MAX_TEXT_PREVIEW_BYTES &&
    looksLikeText(content)
    ? { kind: 'text' }
    : null;
};
