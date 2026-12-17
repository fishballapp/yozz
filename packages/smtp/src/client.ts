import {
  createLineReader,
  failed,
  protocolFailure,
  readReply,
  type SmtpFailure,
  type SmtpReply,
  type SmtpResult,
} from './reply.ts';
import type { ByteDuplex } from './transport.ts';

export type SmtpCapabilities = {
  /** EHLO keywords, upper-cased, e.g. `SIZE`, `8BITMIME`, `SMTPUTF8`, `PIPELINING`. */
  readonly keywords: readonly string[];
  /** SASL mechanisms from the AUTH line, upper-cased. */
  readonly auth: readonly string[];
  /** RFC 1870's `SIZE <n>`: the largest message the server takes, or null for none declared (`SIZE`, `SIZE 0`, no `SIZE`). */
  readonly maxMessageBytes: number | null;
};
export type SmtpEnvelope = {
  readonly from: string;
  readonly to: readonly string[];
  /** The RFC 5322 message, CRLF line endings, no trailing terminator. */
  readonly data: Uint8Array;
};
export type SmtpClient = {
  readonly greeting: () => Promise<SmtpResult<SmtpReply>>;
  readonly ehlo: (clientName: string) => Promise<SmtpResult<SmtpCapabilities>>;
  /** PLAIN when offered, else LOGIN; credentials are base64 on the wire, so TLS is assumed. */
  readonly authenticate: (username: string, password: string) => Promise<SmtpResult<void>>;
  /** MAIL FROM, one RCPT TO per recipient, DATA and the dot-stuffed message. QUIT is the caller's. */
  readonly send: (envelope: SmtpEnvelope) => Promise<SmtpResult<SmtpReply>>;
  readonly quit: () => Promise<SmtpResult<void>>;
};

const encoder = new TextEncoder();

const DOT = 0x2e;
const CR = 0x0d;
const LF = 0x0a;
const DATA_TERMINATOR = [DOT, CR, LF];

/** RFC 5321 §4.5.3.2's five minutes, the longest it gives any reply but the one below. */
const REPLY_TIMEOUT_MS = 5 * 60_000;
/** §4.5.3.2.6: the wait after the terminator is the long one, as the server may be delivering. */
export const DATA_END_TIMEOUT_MS = 10 * 60_000;

/** RFC 5321 §4.2.1: a reply's first digit says whether the server took what it answers. */
const isAccepted = (code: number): boolean => code >= 200 && code < 300;
/** 4xx is a no for now, 5xx a no for good. */
const isRefused = (code: number): boolean => code >= 400 && code < 600;

const replyFailure = ({ code, lines }: SmtpReply): SmtpFailure => ({
  kind: 'reply',
  code,
  text: lines.join(' '),
});

const withoutValue = (result: SmtpResult<unknown>): SmtpResult<void> =>
  result.ok ? { ok: true, value: undefined } : result;

const toBase64 = (text: string): string => encoder.encode(text).toBase64();

/** A space, a bracket or a line break in an address could end the command and start another. */
const isCommandSafe = (address: string): boolean => /^[^\s<>]+$/.test(address);

/**
 * RFC 5321 §4.5.2: a line beginning with `.` gets a second `.`; the message ends at `CRLF.CRLF`.
 * Sized first, then copied in the spans between those dots, since a message is tens of megabytes.
 */
export const dotStuff = (data: Uint8Array): Uint8Array => {
  const lineStartDots: number[] = [];
  for (let dot = data.indexOf(DOT); dot !== -1; dot = data.indexOf(DOT, dot + 1)) {
    if (dot === 0 || data[dot - 1] === LF) lineStartDots.push(dot);
  }
  const endsLine = data.length === 0 || data[data.length - 1] === LF;
  const ending = endsLine ? DATA_TERMINATOR : [CR, LF, ...DATA_TERMINATOR];
  const stuffed = new Uint8Array(data.length + lineStartDots.length + ending.length);
  let read = 0;
  let written = 0;
  for (const dot of lineStartDots) {
    stuffed.set(data.subarray(read, dot), written);
    written += dot - read;
    stuffed[written] = DOT;
    written += 1;
    read = dot;
  }
  stuffed.set(data.subarray(read), written);
  stuffed.set(ending, stuffed.length - ending.length);
  return stuffed;
};

const capabilitiesOf = ({ lines }: SmtpReply): SmtpCapabilities => {
  // RFC 5321 §4.1.1.1: the first line is the server's name, not a keyword.
  const keywordLines = lines.slice(1).map(line => line.trim().toUpperCase());
  const authLine = keywordLines.find(line => line === 'AUTH' || line.startsWith('AUTH '));
  // RFC 1870 §3: `SIZE` alone, or with 0, declares no fixed limit.
  const sizeLine = keywordLines.find(line => line.startsWith('SIZE '));
  const sizeLimit = Number(sizeLine?.slice('SIZE '.length));
  return {
    keywords: keywordLines.map(line => line.split(' ')[0] ?? line),
    auth: authLine === undefined ? [] : authLine.split(' ').slice(1),
    maxMessageBytes: Number.isSafeInteger(sizeLimit) && sizeLimit > 0 ? sizeLimit : null,
  };
};

/** Why `send` would not start, checked before anything is written so the connection stays usable. */
const envelopeFailure = (
  { from, to, data }: SmtpEnvelope,
  { maxMessageBytes }: SmtpCapabilities,
): SmtpFailure | null => {
  const unsafeAddress = [from, ...to].find(address => !isCommandSafe(address));
  if (unsafeAddress !== undefined) {
    return { kind: 'protocol', detail: `unsafe address: ${unsafeAddress}` };
  }
  if (to.length === 0) return { kind: 'protocol', detail: 'no recipients' };
  if (maxMessageBytes !== null && data.length > maxMessageBytes) {
    return { kind: 'too-large', limitBytes: maxMessageBytes };
  }
  return null;
};

/** Why the answer to the end of DATA, if any, says nothing about the message. */
const unconfirmedDetail = (reason: SmtpFailure): string => {
  switch (reason.kind) {
    case 'closed':
      return 'the connection closed before the server answered';
    case 'reply':
      return `neither yes nor no: ${reason.code} ${reason.text}`;
    case 'too-large':
      // `send` refuses on size before writing, so this is here only to complete the union.
      return `over the ${reason.limitBytes} bytes the server takes`;
    default:
      return reason.detail;
  }
};

export const createSmtpClient = (transport: ByteDuplex): SmtpClient => {
  const reader = createLineReader(transport);
  /**
   * DATA ended in a state nobody knows, or a reply never came: the server may still be reading the
   * message, or answer late, so anything written now, QUIT included, could be read as body text or
   * paired with the wrong reply. Nothing more is written.
   */
  let isAbandoned = false;
  let capabilities: SmtpCapabilities = { keywords: [], auth: [], maxMessageBytes: null };

  /** A silent server fails after `timeoutMs`. The read left behind ends when the caller closes the transport. */
  const readReplyWithin = async (timeoutMs: number): Promise<SmtpResult<SmtpReply>> => {
    const expired = Promise.withResolvers<SmtpResult<SmtpReply>>();
    const timer = setTimeout(() => {
      isAbandoned = true;
      expired.resolve(protocolFailure(`no reply in ${timeoutMs / 60_000} minutes`));
    }, timeoutMs);
    try {
      return await Promise.race([readReply(reader), expired.promise]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** Writes one command line and reads its reply, which is a failure unless its code is expected. */
  const command = async (
    line: string,
    ...expectedCodes: readonly number[]
  ): Promise<SmtpResult<SmtpReply>> => {
    if (isAbandoned) return protocolFailure('connection abandoned');
    try {
      await transport.write(encoder.encode(`${line}\r\n`));
    } catch (error) {
      return protocolFailure(`write failed: ${String(error)}`);
    }
    const reply = await readReplyWithin(REPLY_TIMEOUT_MS);
    if (!reply.ok || expectedCodes.includes(reply.value.code)) return reply;
    return failed(replyFailure(reply.value));
  };

  const endData = async (terminator: Uint8Array): Promise<SmtpResult<SmtpReply>> => {
    try {
      await transport.write(terminator);
    } catch (error) {
      return protocolFailure(`write failed: ${String(error)}`);
    }
    try {
      return await readReplyWithin(DATA_END_TIMEOUT_MS);
    } catch (error) {
      return protocolFailure(`read failed: ${String(error)}`);
    }
  };

  /** What `send` answers once the terminator was written and no usable answer came back. */
  const abandonUnconfirmed = (reason: SmtpFailure): SmtpResult<never> => {
    isAbandoned = true;
    return failed({ kind: 'unconfirmed', detail: unconfirmedDetail(reason) });
  };

  /**
   * The terminator is written on its own, and only once the message has gone: a message the server
   * never saw end is one it discards (RFC 5321 §4.1.1.4), so only a failure after that can have
   * delivered anything.
   */
  const sendData = async (data: Uint8Array): Promise<SmtpResult<SmtpReply>> => {
    const stuffed = dotStuff(data);
    const terminatorStart = stuffed.length - DATA_TERMINATOR.length;
    try {
      await transport.write(stuffed.subarray(0, terminatorStart));
      await transport.flush?.();
    } catch (error) {
      // The server is still inside DATA, waiting for an end it never saw: nothing went out.
      isAbandoned = true;
      return protocolFailure(`write failed: ${String(error)}`);
    }
    // From here the server may hold the message, so a failure is `unconfirmed`, never a refusal.
    const answer = await endData(stuffed.subarray(terminatorStart));
    if (!answer.ok) return abandonUnconfirmed(answer.reason);
    if (isAccepted(answer.value.code)) return answer;
    if (isRefused(answer.value.code)) return failed(replyFailure(answer.value));
    // Not an answer RFC 5321 allows here, so whether the server took the message is unknown.
    return abandonUnconfirmed(replyFailure(answer.value));
  };

  return {
    greeting: async () => {
      const reply = await readReplyWithin(REPLY_TIMEOUT_MS);
      return !reply.ok || reply.value.code === 220 ? reply : failed(replyFailure(reply.value));
    },

    ehlo: async clientName => {
      const reply = await command(`EHLO ${clientName}`, 250);
      if (!reply.ok) return reply;
      capabilities = capabilitiesOf(reply.value);
      return { ok: true, value: capabilities };
    },

    authenticate: async (username, password) => {
      const { auth: mechanisms } = capabilities;
      if (mechanisms.includes('PLAIN')) {
        return withoutValue(
          await command(`AUTH PLAIN ${toBase64(`\0${username}\0${password}`)}`, 235),
        );
      }
      if (mechanisms.includes('LOGIN')) {
        const usernamePrompt = await command('AUTH LOGIN', 334);
        if (!usernamePrompt.ok) return usernamePrompt;
        const passwordPrompt = await command(toBase64(username), 334);
        if (!passwordPrompt.ok) return passwordPrompt;
        return withoutValue(await command(toBase64(password), 235));
      }
      return failed({
        kind: 'unsupported',
        detail:
          mechanisms.length === 0
            ? 'Server offers no AUTH (was EHLO sent?)'
            : `Server offers only ${mechanisms.join(', ')}`,
      });
    },

    send: async envelope => {
      const refusal = envelopeFailure(envelope, capabilities);
      if (refusal !== null) return failed(refusal);
      const { from, to, data } = envelope;
      const { keywords } = capabilities;
      // RFC 1870 §5: the size is the message's own, before dot-stuffing and without the terminator.
      const sizeParameter = keywords.includes('SIZE') ? ` SIZE=${data.length}` : '';
      const bodyParameter = keywords.includes('8BITMIME') ? ' BODY=8BITMIME' : '';
      const mailFrom = await command(`MAIL FROM:<${from}>${sizeParameter}${bodyParameter}`, 250);
      if (!mailFrom.ok) return mailFrom;
      for (const recipient of to) {
        // 252: the server cannot verify the address but accepts the message (RFC 5321 §3.5.3).
        const rcptTo = await command(`RCPT TO:<${recipient}>`, 250, 251, 252);
        if (!rcptTo.ok) return rcptTo;
      }
      const dataPrompt = await command('DATA', 354);
      if (!dataPrompt.ok) return dataPrompt;
      return sendData(data);
    },

    quit: async () => withoutValue(await command('QUIT', 221)),
  };
};
