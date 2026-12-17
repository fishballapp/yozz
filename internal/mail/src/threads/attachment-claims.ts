import { savedName, trimDotsAndWhitespace } from '../message/file-name.ts';
import { SAFE_INLINE_IMAGE_MIME_TYPES } from './image-types.ts';

/** What a file says it is, by its name and its declared type, before its bytes are asked. */

export type PreviewKind = 'image' | 'text' | 'pdf';

/** A space-separated list of words as keys of one value: `['png jpg', 'image']`. */
export const mapFromWordGroups = <Value>(groups: readonly (readonly [string, Value])[]) =>
  new Map(groups.flatMap(([words, value]) => words.split(' ').map(word => [word, value] as const)));
export const wordSet = (words: string): ReadonlySet<string> => new Set(words.split(' '));

const PREVIEW_KIND_BY_MIME_TYPE = mapFromWordGroups<PreviewKind>([
  [SAFE_INLINE_IMAGE_MIME_TYPES.join(' '), 'image'],
  ['application/pdf', 'pdf'],
  ['text/plain text/csv text/markdown', 'text'],
]);
export const PREVIEW_KIND_BY_EXTENSION: ReadonlyMap<string, PreviewKind> =
  mapFromWordGroups<PreviewKind>([
    ['png jpg jpeg gif webp avif', 'image'],
    ['pdf', 'pdf'],
    ['txt log csv md', 'text'],
  ]);

/** Labels that say nothing about the content; '' is a part that declared no type. */
const GENERIC_MIME_TYPES: ReadonlySet<string> = new Set(['application/octet-stream', '']);
export const isGenericMimeType = (mimeType: string) => GENERIC_MIME_TYPES.has(mimeType);

/**
 * A saved name as it is drawn: zero-width characters and combining marks draw as nothing, so
 * `invoice.pdf<U+200B>.js` looks like `invoice.pdf.js` and is judged as it. The saved name keeps them,
 * since they are spelling in some names.
 */
export const drawnName = (name: string) =>
  savedName(name).replace(/[\p{Default_Ignorable_Code_Point}\p{M}]/gu, '');
export const extensionOf = (name: string): string | null =>
  /\.([a-z0-9]{1,12})$/iu.exec(name)?.[1]?.toLowerCase() ?? null;
export const withoutExtension = (name: string) =>
  trimDotsAndWhitespace(name.replace(/\.[a-z0-9]{1,12}$/iu, ''));

/** The kind the declared type claims, or under a generic one the kind the extension does. */
export const claimedPreviewKind = (name: string, declaredType: string): PreviewKind | undefined =>
  isGenericMimeType(declaredType)
    ? PREVIEW_KIND_BY_EXTENSION.get(extensionOf(drawnName(name)) ?? '')
    : PREVIEW_KIND_BY_MIME_TYPE.get(declaredType);
