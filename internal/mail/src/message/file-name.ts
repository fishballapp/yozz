import { withoutDirectionOverrides } from './direction-controls.ts';

/**
 * Controls (C0, DEL, C1) and the bidirectional marks (ALM, LRM, RLM): what a name can hide behind
 * once `withoutDirectionOverrides` has taken out what reorders it.
 */
const HIDING_CHARACTERS = /[\p{Cc}؜‎‏]/gu;
/** Room for the ` (1000)` a taken name may gain, short of every file system's 255-byte limit. */
const MAX_FILENAME_BYTES = 192;
const MAX_EXTENSION_LENGTH = 16;
const EML_EXTENSION = '.eml';
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu;

const UTF8_ENCODER = new TextEncoder();
const utf8Length = (text: string) => UTF8_ENCODER.encode(text).length;
const isDotOrWhitespace = (character: string) => character === '.' || /\s/u.test(character);

/** By hand: `[.\s]+$` is quadratic in a long run of dots, and the sender chose the name. */
export const trimDotsAndWhitespace = (text: string) => {
  let start = 0;
  let end = text.length;
  while (start < end && isDotOrWhitespace(text.charAt(start))) start += 1;
  while (end > start && isDotOrWhitespace(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
};

const withoutHidingCharacters = (text: string) =>
  withoutDirectionOverrides(text.normalize('NFC')).replace(HIDING_CHARACTERS, character =>
    character === '\n' || character === '\t' ? ' ' : '',
  );

/** Cut between code points, so no character is left half written. */
const truncateToUtf8Bytes = (text: string, maxBytes: number) => {
  let truncated = '';
  let usedBytes = 0;
  for (const character of text) {
    usedBytes += utf8Length(character);
    if (usedBytes > maxBytes) break;
    truncated += character;
  }
  return truncated;
};

/**
 * The name an attachment is shown, saved and judged under, the same in every client: its last path
 * segment, with no leading dots (so no `..` and nothing hidden) or trailing dots and spaces (which
 * Windows drops on save), cut to fit with its extension kept.
 */
export const savedName = (name: string): string => {
  const baseName = trimDotsAndWhitespace(
    (withoutHidingCharacters(name).split(/[/\\]/u).at(-1) ?? '').replaceAll(':', '_'),
  );
  if (!baseName) return 'attachment';
  if (utf8Length(baseName) <= MAX_FILENAME_BYTES) return baseName;
  const dotIndex = baseName.lastIndexOf('.');
  const extension =
    dotIndex > 0 && baseName.length - dotIndex <= MAX_EXTENSION_LENGTH
      ? baseName.slice(dotIndex)
      : '';
  const stem = truncateToUtf8Bytes(
    baseName.slice(0, baseName.length - extension.length),
    MAX_FILENAME_BYTES - utf8Length(extension),
  );
  return `${trimDotsAndWhitespace(stem) || 'attachment'}${extension}`;
};

/** Endings go before leading dots are trimmed, so a subject of `.eml` is empty rather than `eml`. */
const stripEmlSuffixes = (text: string): string => {
  let end = text.length;
  for (;;) {
    while (end > 0 && isDotOrWhitespace(text.charAt(end - 1))) end -= 1;
    const suffixStart = end - EML_EXTENSION.length;
    if (suffixStart < 0 || text.slice(suffixStart, end).toLowerCase() !== EML_EXTENSION) {
      return trimDotsAndWhitespace(text.slice(0, end));
    }
    end = suffixStart;
  }
};

/**
 * The file name for a message exported under its subject. Path separators become spaces, so
 * `Q3/Q4 report` keeps both halves, and a name Windows reserves for a device gets a leading `_`.
 */
export const emlFilenameOf = (subject: string): string => {
  const fitStem = (text: string) =>
    stripEmlSuffixes(truncateToUtf8Bytes(text, MAX_FILENAME_BYTES - EML_EXTENSION.length));
  const flattenedSubject = withoutHidingCharacters(subject)
    .replace(/[/\\]/gu, ' ')
    .replace(/[:<>"|?*]/gu, '_');
  const stem = fitStem(stripEmlSuffixes(flattenedSubject)) || 'message';
  const safeStem = WINDOWS_RESERVED_NAME.test(stem) ? fitStem(`_${stem}`) : stem;
  return savedName(`${safeStem}${EML_EXTENSION}`);
};
