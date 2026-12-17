import type { Email } from 'postal-mime';
import { SAFE_INLINE_IMAGE_MIME_TYPES } from './image-types.ts';

const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_INLINE_IMAGE_REFERENCES = 64;
const MAX_RENDERED_HTML_CODE_UNITS = 8 * 1024 * 1024;
const SAFE_INLINE_IMAGES = new Set<string>(SAFE_INLINE_IMAGE_MIME_TYPES);

/**
 * `cid:` is case-insensitive (RFC 2392). Bounded both sides so `mycid:` and `cid:chart@x2` do not
 * match.
 */
const referencesTo = (contentId: string) =>
  new RegExp(
    `(?<![a-z0-9.+-])cid:${contentId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=["')\\s>]|$)`,
    'gi',
  );

/**
 * `data:` URIs make the stored body self-contained (no blob URL lifecycle) and keep the frame's CSP
 * at `img-src data:`. An image past a ceiling, or of a type that is not a safe raster, keeps its
 * `cid:` and is reported as `isTruncated`.
 */
export const inlineCidImages = (
  html: string,
  parts: Email['attachments'],
): { readonly html: string; readonly isTruncated: boolean } => {
  if (parts.length === 0 || !/cid:/i.test(html)) return { html, isTruncated: false };
  let inlinedBytes = 0;
  let inlinedReferences = 0;
  let isTruncated = false;
  let rendered = html;
  for (const { contentId, mimeType, content } of parts) {
    const bareContentId = contentId?.replace(/^<|>$/g, '');
    if (!bareContentId) continue;
    const pattern = referencesTo(bareContentId);
    const referenceCount = rendered.match(pattern)?.length ?? 0;
    if (referenceCount === 0) continue;
    const imageType = mimeType.toLowerCase();
    if (typeof content === 'string' || !SAFE_INLINE_IMAGES.has(imageType)) {
      isTruncated = true;
      continue;
    }
    const bytes = new Uint8Array(content);
    if (
      inlinedBytes + bytes.byteLength > MAX_INLINE_IMAGE_BYTES ||
      inlinedReferences + referenceCount > MAX_INLINE_IMAGE_REFERENCES
    ) {
      isTruncated = true;
      continue;
    }
    const dataUri = `data:${imageType};base64,${bytes.toBase64()}`;
    const growthPerReference = dataUri.length - `cid:${bareContentId}`.length;
    if (rendered.length + referenceCount * growthPerReference > MAX_RENDERED_HTML_CODE_UNITS) {
      isTruncated = true;
      continue;
    }
    inlinedBytes += bytes.byteLength;
    inlinedReferences += referenceCount;
    // A function, so sender text is never read as `$&` syntax.
    rendered = rendered.replace(pattern, () => dataUri);
  }
  return { html: rendered, isTruncated };
};
