/**
 * What a message's `List-Unsubscribe` header (RFC 2369) offers, in the two forms a person can safely
 * act on. `http:` and every other scheme are dropped, and so is RFC 8058's one-click POST, which no
 * client here ever sends (DECISIONS.md, "Unsubscribe opens a link or writes a draft, and never posts").
 */
export type Unsubscribe = { readonly https?: string; readonly mailto?: string };
/** What a `mailto:` URI asks the composer to start (RFC 6068). */
export type MailtoDraft = {
  readonly to: string;
  readonly subject?: string;
  readonly body?: string;
};
/** The header is the sender's; a URI longer than any link worth following is not read. */
export const MAX_URI_CHARS = 2048;

/** Percent-decoding that stays total; a `+` is a plus here, unlike in a form (RFC 6068 §2). */
const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
};

/**
 * The draft a `mailto:` URI starts, or null when it names no address. `cc`, `bcc` and the rest of its
 * header fields are ignored: an unsubscribe address is written to alone.
 */
export const mailtoDraftOf = (uri: string): MailtoDraft | null => {
  if (!/^mailto:/i.test(uri)) return null;
  const [path = '', query = ''] = uri.slice('mailto:'.length).split(/\?(.*)/s, 2);
  const to = decoded(path)?.trim();
  if (!to || !/^[^\s@,;<>]+@[^\s@,;<>]+$/.test(to)) return null;
  const fields = new Map<string, string>();
  // Backwards, so the first of a repeated field wins.
  for (const pair of query.split('&').toReversed()) {
    const [name = '', value = ''] = pair.split(/=(.*)/s, 2);
    const text = decoded(value);
    // Mail text uses CRLF; the composer holds LF.
    if (text !== null) fields.set(name.toLowerCase(), text.replace(/\r\n?/g, '\n'));
  }
  const subject = fields.get('subject');
  const body = fields.get('body');
  return { to, ...(subject && { subject: subject.replaceAll('\n', ' ') }), ...(body && { body }) };
};

/** The first `https:` and the first `mailto:` URI win; a `mailto:` that names no address is no offer. */
export const unsubscribeOf = (header: string | undefined): Unsubscribe | null => {
  if (!header) return null;
  // A long URI may be folded anywhere (RFC 2369 §2), so whitespace inside the brackets is no part of it.
  const uris = Array.from(header.matchAll(/<([^<>]*)>/g), ([, uri = '']) =>
    uri.replaceAll(/\s+/g, ''),
  ).filter(uri => uri.length <= MAX_URI_CHARS);
  const https = uris.find(uri => /^https:\/\/[^/?#]/i.test(uri) && URL.canParse(uri));
  const mailto = uris.find(uri => mailtoDraftOf(uri) !== null);
  return https || mailto ? { ...(https && { https }), ...(mailto && { mailto }) } : null;
};
