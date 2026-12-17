const hasControlCharacter = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const charCode = value.charCodeAt(index);
    if (charCode <= 0x1f || charCode === 0x7f) return true;
  }
  return false;
};

/**
 * Without the tabs and newlines mail generators fold long attributes with, as the URL Standard drops
 * them too. Any other control character refuses the value, before `trim()` can hide one at an edge.
 */
export const normalizedUrlInputOf = (value: string): string | null => {
  const unfolded = value.replace(/[\t\n\r]/g, '');
  return hasControlCharacter(unfolded) ? null : unfolded.trim() || null;
};

/** Shared by the HTML frame and the plain-text autolinker: authenticated YOZZ is never linked from mail. */
export const isPermittedExternalHostname = (hostname: string) =>
  /^[a-z0-9._-]+$/i.test(hostname) && !/(?:^|\.)yozz\.app$/i.test(hostname.replace(/\.+$/, ''));

/** Parsed before it is trusted: URL's scheme parser accepts surprising slashless and backslash forms. */
export const outboundHrefOf = (value: string): string | null => {
  const trimmed = normalizedUrlInputOf(value);
  if (!trimmed) return null;
  const isMailOrTel = /^(?:mailto|tel):/i.test(trimmed);
  const candidate = trimmed.startsWith('//') ? `https:${trimmed}` : trimmed;
  if (!isMailOrTel && !/^https?:\/\//i.test(candidate)) return null;
  try {
    const url = new URL(candidate);
    if (isMailOrTel) return url.href;
    return !url.username && !url.password && isPermittedExternalHostname(url.hostname)
      ? url.href
      : null;
  } catch {
    return null;
  }
};
