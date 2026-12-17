const DIRECTION_OVERRIDES = /[‪-‮⁦-⁩]/g;

const isDirectionOverride = (charCode: number) =>
  (charCode >= 0x202a && charCode <= 0x202e) || (charCode >= 0x2066 && charCode <= 0x2069);

/**
 * Without the bidirectional overrides, embeddings and isolates that reorder the text around them.
 * The scan spares nearly every name and subject the regular expression.
 */
export const withoutDirectionOverrides = (text: string): string => {
  for (let index = 0; index < text.length; index += 1) {
    if (isDirectionOverride(text.charCodeAt(index))) return text.replace(DIRECTION_OVERRIDES, '');
  }
  return text;
};
