import type { ByteDuplex } from './transport.ts';

export type SmtpReply = {
  readonly code: number;
  /** One entry per line, the `NNN-` / `NNN ` prefix removed. */
  readonly lines: readonly string[];
};

export type SmtpFailure =
  /** The server answered, and the answer was no: 4xx (try later) or 5xx (do not). */
  | { readonly kind: 'reply'; readonly code: number; readonly text: string }
  | { readonly kind: 'closed' }
  | { readonly kind: 'protocol'; readonly detail: string }
  | { readonly kind: 'unsupported'; readonly detail: string }
  /**
   * `unconfirmed` is `send`'s only: the message's terminating `.` was written and no reply that says
   * yes or no came back (none, an unreadable one, or a code outside 2xx, 4xx and 5xx), so the server
   * may have accepted it. Every other failure of `send` means it did not.
   */
  | { readonly kind: 'unconfirmed'; readonly detail: string }
  /** `send` only: the message is over the `SIZE` the server declared, so nothing was written. */
  | { readonly kind: 'too-large'; readonly limitBytes: number };

export type SmtpResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: SmtpFailure };

const CR = 0x0d;
const LF = 0x0a;
/** RFC 5321 §4.5.3.1.5 says 512 octets; real servers write longer EHLO lines. */
const MAX_LINE_BYTES = 4096;
const MAX_REPLY_LINES = 64;
const REPLY_LINE = /^(\d{3})([ -])(.*)$/;

const asciiDecoder = new TextDecoder('ascii');

export const failed = (reason: SmtpFailure): SmtpResult<never> => ({ ok: false, reason });
export const protocolFailure = (detail: string): SmtpResult<never> =>
  failed({ kind: 'protocol', detail });

export const createLineReader = (transport: ByteDuplex) => {
  /** The unread bytes are those from `unreadStart` on. */
  let buffer = new Uint8Array(0);
  let unreadStart = 0;
  let isClosed = false;

  const append = (chunk: Uint8Array): void => {
    const unread = buffer.subarray(unreadStart);
    const merged = new Uint8Array(unread.length + chunk.length);
    merged.set(unread);
    merged.set(chunk, unread.length);
    buffer = merged;
    unreadStart = 0;
  };

  return {
    readLine: async (): Promise<SmtpResult<string>> => {
      for (;;) {
        const lineFeed = buffer.indexOf(LF, unreadStart);
        const lineEnd = lineFeed === -1 ? buffer.length : lineFeed;
        if (lineEnd - unreadStart > MAX_LINE_BYTES) return protocolFailure('reply line too long');
        if (lineFeed !== -1) {
          if (lineFeed === unreadStart || buffer[lineFeed - 1] !== CR) {
            return protocolFailure('bare LF in reply');
          }
          const line = asciiDecoder.decode(buffer.subarray(unreadStart, lineFeed - 1));
          unreadStart = lineFeed + 1;
          return { ok: true, value: line };
        }
        if (isClosed) return failed({ kind: 'closed' });
        const chunk = await transport.read();
        if (chunk === null) {
          isClosed = true;
          continue;
        }
        append(chunk);
      }
    },
  };
};

/** Reads one whole reply: every line but the last has a `-` after its code (RFC 5321 §4.2.1). */
export const readReply = async (
  reader: ReturnType<typeof createLineReader>,
): Promise<SmtpResult<SmtpReply>> => {
  const lines: string[] = [];
  let code: number | null = null;
  for (;;) {
    const line = await reader.readLine();
    if (!line.ok) return line;
    const match = REPLY_LINE.exec(line.value);
    if (match === null) return protocolFailure(`not a reply line: ${line.value}`);
    const [, codeText, separator, text = ''] = match;
    const lineCode = Number(codeText);
    if (code !== null && lineCode !== code) {
      return protocolFailure(`reply code changed from ${code} to ${lineCode}`);
    }
    code = lineCode;
    lines.push(text);
    if (separator === ' ') return { ok: true, value: { code, lines } };
    if (lines.length >= MAX_REPLY_LINES) return protocolFailure('reply has too many lines');
  }
};
