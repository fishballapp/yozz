import type { SAFE_INLINE_IMAGE_MIME_TYPES } from './image-types.ts';

/** `image/jpg` is a label some mail declares; the bytes are always detected as `image/jpeg`. */
export type SafeImageType = Exclude<(typeof SAFE_INLINE_IMAGE_MIME_TYPES)[number], 'image/jpg'>;
/** What runs when opened, as its platform's loader reads it. */
export type ProgramType =
  | 'application/vnd.microsoft.portable-executable'
  | 'application/x-executable'
  | 'application/x-mach-binary'
  | 'application/x-ms-shortcut';
/** A document a browser renders, script and all. */
export type PageType = 'text/html' | 'image/svg+xml';
export type DetectedType = SafeImageType | 'application/pdf' | ProgramType | PageType;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8');

const bytesFromHex = (hexDigits: string) => Uint8Array.fromHex(hexDigits);
const bytesFromAscii = (text: string) => UTF8_ENCODER.encode(text);
const hasBytesAt = (bytes: Uint8Array, signature: Uint8Array, offset = 0) =>
  bytes.length >= offset + signature.length &&
  signature.every((byte, index) => bytes[offset + index] === byte);
const readUint32 = (bytes: Uint8Array, offset: number, isLittleEndian = false) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, isLittleEndian);

const MAGIC_SIGNATURES: readonly (readonly [Uint8Array, DetectedType])[] = [
  [bytesFromHex('89504e470d0a1a0a'), 'image/png'],
  [bytesFromHex('ffd8ff'), 'image/jpeg'],
  [bytesFromAscii('GIF87a'), 'image/gif'],
  [bytesFromAscii('GIF89a'), 'image/gif'],
  [bytesFromAscii('%PDF-'), 'application/pdf'],
  [bytesFromHex('7f454c46'), 'application/x-executable'],
  [bytesFromHex('4c0000000114020000000000c000000000000046'), 'application/x-ms-shortcut'],
  ...['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe'].map(
    magic => [bytesFromHex(magic), 'application/x-mach-binary'] as const,
  ),
];

const RIFF_MAGIC = bytesFromAscii('RIFF');
const WEBP_FORM_TYPE = bytesFromAscii('WEBP');
const isWebp = (bytes: Uint8Array) =>
  hasBytesAt(bytes, RIFF_MAGIC) && hasBytesAt(bytes, WEBP_FORM_TYPE, 8);

const FTYP_BOX_TYPE = bytesFromAscii('ftyp');
const AVIF_BRANDS = [bytesFromAscii('avif'), bytesFromAscii('avis')];
/** A real box is a few dozen bytes; a crafted one must not have its whole length walked in a render. */
const MAX_FTYP_BOX_BYTES = 256;
const FTYP_MAJOR_BRAND_OFFSET = 8;
const FTYP_MINOR_VERSION_OFFSET = 12;
const FTYP_COMPATIBLE_BRANDS_OFFSET = 16;
const isAvif = (bytes: Uint8Array) => {
  if (bytes.length < FTYP_COMPATIBLE_BRANDS_OFFSET || !hasBytesAt(bytes, FTYP_BOX_TYPE, 4)) {
    return false;
  }
  const boxEnd = readUint32(bytes, 0);
  if (
    boxEnd < FTYP_COMPATIBLE_BRANDS_OFFSET ||
    boxEnd > MAX_FTYP_BOX_BYTES ||
    boxEnd > bytes.length
  ) {
    return false;
  }
  for (let brandOffset = FTYP_MAJOR_BRAND_OFFSET; brandOffset + 4 <= boxEnd; brandOffset += 4) {
    if (brandOffset === FTYP_MINOR_VERSION_OFFSET) continue;
    if (AVIF_BRANDS.some(brand => hasBytesAt(bytes, brand, brandOffset))) return true;
  }
  return false;
};

const MZ_MAGIC = bytesFromAscii('MZ');
const PE_HEADER_POINTER_OFFSET = 0x3c;
const PE_MAGIC = bytesFromHex('50450000');
/** `MZ` alone is any file whose text starts with those two letters, so the header it points at decides. */
const isPortableExecutable = (bytes: Uint8Array) =>
  bytes.length >= PE_HEADER_POINTER_OFFSET + 4 &&
  hasBytesAt(bytes, MZ_MAGIC) &&
  hasBytesAt(bytes, PE_MAGIC, readUint32(bytes, PE_HEADER_POINTER_OFFSET, true));

const MACH_O_UNIVERSAL_MAGIC = bytesFromHex('cafebabe');
const MAX_UNIVERSAL_ARCHITECTURES = 20;
/**
 * Java class files share this magic. The next word of a universal binary counts its architectures;
 * a class file's is a version, never under 45.
 */
const isUniversalBinary = (bytes: Uint8Array) => {
  if (bytes.length < 8 || !hasBytesAt(bytes, MACH_O_UNIVERSAL_MAGIC)) return false;
  const architectureCount = readUint32(bytes, 4);
  return architectureCount > 0 && architectureCount < MAX_UNIVERSAL_ARCHITECTURES;
};

const MARKUP_SNIFF_BYTES = 1024;
/** The tags the WHATWG MIME sniffing standard (§7.1) reads as HTML at the start of a file. */
const HTML_START =
  /^(?:<!doctype html|<html|<head|<script|<iframe|<h1|<div|<font|<table|<a|<style|<title|<b|<body|<br|<p)[\s>]|^<!--[\s>]/iu;

/**
 * An XML prolog, comments and doctypes in any order, then the `<svg` root. A scanner, not a pattern:
 * a pattern repeating a lazy comment group backtracks exponentially on `<!---->` after `<!---->`.
 */
const startsWithSvg = (text: string) => {
  const indexAfter = (marker: string, fromIndex: number) => {
    const markerIndex = text.indexOf(marker, fromIndex);
    return markerIndex === -1 ? -1 : markerIndex + marker.length;
  };
  let position = 0;
  for (;;) {
    while (position < text.length && /\s/u.test(text.charAt(position))) position += 1;
    let nextPosition: number | null = null;
    if (text.slice(position, position + 5).toLowerCase() === '<?xml') {
      nextPosition = indexAfter('>', position);
    } else if (text.startsWith('<!--', position)) {
      nextPosition = indexAfter('-->', position + 4);
    } else if (text.slice(position, position + 9).toLowerCase() === '<!doctype') {
      const tagEnd = text.indexOf('>', position);
      const subsetStart = text.indexOf('[', position);
      if (subsetStart !== -1 && (tagEnd === -1 || subsetStart < tagEnd)) {
        const subsetEnd = text.indexOf(']', subsetStart);
        nextPosition = subsetEnd === -1 ? -1 : indexAfter('>', subsetEnd);
      } else {
        nextPosition = indexAfter('>', position);
      }
    }
    if (nextPosition === null) return /^<svg[\s>/]/iu.test(text.slice(position, position + 5));
    if (nextPosition === -1) return false;
    position = nextPosition;
  }
};

/** The type the bytes identify, or null for one this does not know. Never the sender's word. */
export const detectedTypeOf = (bytes: Uint8Array): DetectedType | null => {
  for (const [signature, type] of MAGIC_SIGNATURES) if (hasBytesAt(bytes, signature)) return type;
  if (isWebp(bytes)) return 'image/webp';
  if (isAvif(bytes)) return 'image/avif';
  if (isPortableExecutable(bytes)) return 'application/vnd.microsoft.portable-executable';
  if (isUniversalBinary(bytes)) return 'application/x-mach-binary';
  const textStart = UTF8_DECODER.decode(bytes.subarray(0, MARKUP_SNIFF_BYTES))
    .replace(/^\ufeff/u, '')
    .trimStart();
  // SVG first: a drawing may open with a comment, which HTML also may.
  if (startsWithSvg(textStart)) return 'image/svg+xml';
  return HTML_START.test(textStart) ? 'text/html' : null;
};

const UTF16_LE_BOM = bytesFromHex('fffe');
const UTF16_BE_BOM = bytesFromHex('feff');
const TEXT_SNIFF_BYTES = 8000;

/** Git's heuristic: a NUL in the first 8000 bytes is a binary file wearing a text label. */
export const looksLikeText = (bytes: Uint8Array) =>
  hasBytesAt(bytes, UTF16_LE_BOM) ||
  hasBytesAt(bytes, UTF16_BE_BOM) ||
  !bytes.subarray(0, TEXT_SNIFF_BYTES).includes(0);

/**
 * UTF-8 unless a UTF-16 byte order mark says otherwise. Postal-mime does not hand a charset over, so
 * a Latin-1 file shows replacement marks: legible enough, and the download is exact.
 */
export const decodeText = (bytes: Uint8Array): string => {
  if (hasBytesAt(bytes, UTF16_LE_BOM)) return new TextDecoder('utf-16le').decode(bytes);
  if (hasBytesAt(bytes, UTF16_BE_BOM)) return new TextDecoder('utf-16be').decode(bytes);
  return UTF8_DECODER.decode(bytes);
};
