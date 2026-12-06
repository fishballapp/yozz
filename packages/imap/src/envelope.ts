import { parseBodyStructure } from './body-structure.ts';
import { asciiToString } from './bytes.ts';
import { decodeRfc2047 } from './rfc2047.ts';
import type { ImapToken } from './tokenizer.ts';

export type ImapAddress = {
  readonly name: string | null;
  readonly mailbox: string | null;
  readonly host: string | null;
};

export type ImapEnvelope = {
  readonly date: string | null;
  readonly subject: string | null;
  readonly subjectRaw: string | null;
  readonly from: readonly ImapAddress[];
  readonly sender: readonly ImapAddress[];
  readonly replyTo: readonly ImapAddress[];
  readonly to: readonly ImapAddress[];
  readonly cc: readonly ImapAddress[];
  readonly bcc: readonly ImapAddress[];
  readonly inReplyTo: string | null;
  readonly messageId: string | null;
};

export type ImapFetchItem =
  | { readonly kind: 'flags'; readonly flags: readonly string[] }
  | { readonly kind: 'envelope'; readonly envelope: ImapEnvelope }
  | { readonly kind: 'internalDate'; readonly date: string }
  | { readonly kind: 'size'; readonly size: number }
  | { readonly kind: 'uid'; readonly uid: number }
  | {
      readonly kind: 'body';
      readonly section: string;
      /** Byte offset from `BODY[...]<origin>` for a partial literal; absent for a whole body. */
      readonly origin?: number;
      readonly bytes: Uint8Array | null;
    }
  | { readonly kind: 'bodyStructure'; readonly attachmentNames: readonly string[] }
  /** Gmail's `X-GM-THRID` is 64-bit, so it stays decimal digits. */
  | { readonly kind: 'gmailThreadId'; readonly id: string }
  | { readonly kind: 'other'; readonly name: string };

const tokenToString = (token: ImapToken | undefined): string | null => {
  if (token === undefined || token.kind === 'nil') return null;
  if (token.kind === 'quoted' || token.kind === 'atom') return token.value;
  if (token.kind === 'number') return String(token.value);
  if (token.kind === 'literal') return asciiToString(token.value);
  return null;
};

/** RFC 9051 address: `(name adl mailbox host)`. */
const parseAddressTuple = (
  tokens: readonly ImapToken[],
  start: number,
): { address: ImapAddress | 'group-start' | 'group-end'; nextIndex: number } | null => {
  let idx = start;
  if (tokens[idx]?.kind !== 'lparen') return null;
  idx++;

  const rawName = tokenToString(tokens[idx]);
  idx++;
  idx++;
  const rawMailbox = tokenToString(tokens[idx]);
  idx++;
  const rawHost = tokenToString(tokens[idx]);
  idx++;

  while (idx < tokens.length && tokens[idx]?.kind !== 'rparen') {
    idx++;
  }
  if (tokens[idx]?.kind === 'rparen') idx++;

  const name = rawName !== null ? decodeRfc2047(rawName) : null;
  const mailbox = rawMailbox;
  const host = rawHost;

  if (host === null) {
    if (mailbox !== null) return { address: 'group-start', nextIndex: idx };
    return { address: 'group-end', nextIndex: idx };
  }

  return {
    address: { name, mailbox, host },
    nextIndex: idx,
  };
};

export const parseAddressList = (
  tokens: readonly ImapToken[],
  start: number,
): { addresses: readonly ImapAddress[]; nextIndex: number } => {
  const first = tokens[start];
  if (first === undefined || first.kind === 'nil') {
    return { addresses: [], nextIndex: start + 1 };
  }

  if (first.kind !== 'lparen') {
    return { addresses: [], nextIndex: start + 1 };
  }

  let idx = start + 1;
  const addresses: ImapAddress[] = [];

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined || tok.kind === 'rparen') {
      idx++;
      break;
    }

    if (tok.kind === 'lparen') {
      const parsed = parseAddressTuple(tokens, idx);
      if (parsed === null) {
        idx++;
      } else {
        if (parsed.address !== 'group-start' && parsed.address !== 'group-end') {
          addresses.push(parsed.address);
        }
        idx = parsed.nextIndex;
      }
    } else {
      idx++;
    }
  }

  return { addresses, nextIndex: idx };
};

/** RFC 9051 envelope: `(date subject from sender reply-to to cc bcc in-reply-to message-id)`. */
export const parseEnvelope = (
  tokens: readonly ImapToken[],
  start: number,
): { envelope: ImapEnvelope; nextIndex: number } | null => {
  if (tokens[start]?.kind !== 'lparen') return null;
  let idx = start + 1;

  const date = tokenToString(tokens[idx]);
  idx++;

  const subjectRaw = tokenToString(tokens[idx]);
  const subject = subjectRaw !== null ? decodeRfc2047(subjectRaw) : null;
  idx++;

  const fromResult = parseAddressList(tokens, idx);
  const from = fromResult.addresses;
  idx = fromResult.nextIndex;

  const senderResult = parseAddressList(tokens, idx);
  const sender = senderResult.addresses;
  idx = senderResult.nextIndex;

  const replyToResult = parseAddressList(tokens, idx);
  const replyTo = replyToResult.addresses;
  idx = replyToResult.nextIndex;

  const toResult = parseAddressList(tokens, idx);
  const to = toResult.addresses;
  idx = toResult.nextIndex;

  const ccResult = parseAddressList(tokens, idx);
  const cc = ccResult.addresses;
  idx = ccResult.nextIndex;

  const bccResult = parseAddressList(tokens, idx);
  const bcc = bccResult.addresses;
  idx = bccResult.nextIndex;

  const inReplyTo = tokenToString(tokens[idx]);
  idx++;

  const messageId = tokenToString(tokens[idx]);
  idx++;

  while (idx < tokens.length && tokens[idx]?.kind !== 'rparen') {
    idx++;
  }
  if (tokens[idx]?.kind === 'rparen') idx++;

  return {
    envelope: {
      date,
      subject,
      subjectRaw,
      from,
      sender,
      replyTo,
      to,
      cc,
      bcc,
      inReplyTo,
      messageId,
    },
    nextIndex: idx,
  };
};

export const parseFetchItems = (
  tokens: readonly ImapToken[],
  start: number,
): { items: readonly ImapFetchItem[]; nextIndex: number } => {
  if (tokens[start]?.kind !== 'lparen') {
    return { items: [], nextIndex: start + 1 };
  }

  let idx = start + 1;
  const items: ImapFetchItem[] = [];

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === undefined || tok.kind === 'rparen') {
      idx++;
      break;
    }

    if (tok.kind === 'atom') {
      const itemName = tok.value.toUpperCase();
      idx++;

      if (itemName === 'UID') {
        const uidTok = tokens[idx];
        const uid = uidTok?.kind === 'number' ? uidTok.value : 0;
        idx++;
        items.push({ kind: 'uid', uid });
      } else if (itemName === 'RFC822.SIZE') {
        const sizeTok = tokens[idx];
        const size = sizeTok?.kind === 'number' ? sizeTok.value : 0;
        idx++;
        items.push({ kind: 'size', size });
      } else if (itemName === 'INTERNALDATE') {
        const dateStr = tokenToString(tokens[idx]) ?? '';
        idx++;
        items.push({ kind: 'internalDate', date: dateStr });
      } else if (itemName === 'FLAGS') {
        if (tokens[idx]?.kind === 'lparen') {
          idx++;
          const flags: string[] = [];
          while (idx < tokens.length && tokens[idx]?.kind !== 'rparen') {
            const flagTok = tokens[idx];
            if (flagTok?.kind === 'atom') flags.push(flagTok.value);
            idx++;
          }
          if (tokens[idx]?.kind === 'rparen') idx++;
          items.push({ kind: 'flags', flags });
        } else {
          idx++;
        }
      } else if (itemName === 'ENVELOPE') {
        const envResult = parseEnvelope(tokens, idx);
        if (envResult !== null) {
          items.push({ kind: 'envelope', envelope: envResult.envelope });
          idx = envResult.nextIndex;
        } else {
          idx++;
        }
      } else if (itemName === 'BODYSTRUCTURE' || itemName === 'BODY' || itemName === 'BODY.PEEK') {
        if (tokens[idx]?.kind === 'lparen') {
          const { attachmentNames, nextIndex } = parseBodyStructure(tokens, idx);
          items.push({ kind: 'bodyStructure', attachmentNames });
          idx = nextIndex;
        } else if (tokens[idx]?.kind === 'lbracket') {
          idx++;
          const sectionParts: string[] = [];
          while (idx < tokens.length && tokens[idx]?.kind !== 'rbracket') {
            const secTok = tokens[idx];
            if (secTok !== undefined) {
              if (secTok.kind === 'atom' || secTok.kind === 'quoted') {
                sectionParts.push(secTok.value);
              } else if (secTok.kind === 'number') {
                sectionParts.push(String(secTok.value));
              } else if (secTok.kind === 'lparen') {
                sectionParts.push('(');
              } else if (secTok.kind === 'rparen') {
                sectionParts.push(')');
              } else if (secTok.kind === 'nil') {
                sectionParts.push('NIL');
              } else if (secTok.kind === 'literal') {
                sectionParts.push(asciiToString(secTok.value));
              }
            }
            idx++;
          }
          if (tokens[idx]?.kind === 'rbracket') idx++;

          const section = sectionParts.join(' ');

          // An optional `<origin>` (or `<origin.size>`) partial, e.g. `<0>` or `<0.1024>`.
          const originToken = tokens[idx];
          const originMatch =
            originToken?.kind === 'atom' ? /^<(\d+)(?:\.\d+)?>$/.exec(originToken.value) : null;
          const origin = originMatch?.[1] === undefined ? undefined : Number(originMatch[1]);
          if (origin !== undefined) {
            idx++;
          }

          const bodyTok = tokens[idx];
          idx++;

          let bytes: Uint8Array | null = null;
          if (bodyTok?.kind === 'literal') {
            bytes = bodyTok.value;
          } else if (bodyTok?.kind === 'quoted') {
            // `tokenizer.ts` maps each quoted wire byte 1:1 via `String.fromCharCode`, so decode
            // back to raw octets without UTF-8 re-encoding. Bare atoms are not valid RFC 9051 nstring.
            bytes = Uint8Array.from(bodyTok.value, character => character.charCodeAt(0) & 0xff);
          } else if (bodyTok?.kind === 'nil') {
            bytes = null;
          }

          items.push({ kind: 'body', section, ...(origin !== undefined && { origin }), bytes });
        } else {
          idx++;
        }
      } else if (itemName === 'X-GM-THRID') {
        const id = tokenToString(tokens[idx]);
        idx++;
        if (id !== null && /^\d+$/.test(id)) items.push({ kind: 'gmailThreadId', id });
      } else {
        items.push({ kind: 'other', name: itemName });
        idx++;
      }
    } else {
      idx++;
    }
  }

  return { items, nextIndex: idx };
};
