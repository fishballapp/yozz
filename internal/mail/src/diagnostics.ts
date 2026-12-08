import type { ImapFailure, ImapResponseCode } from '@yozz.app/imap';
import type { AddressRecord } from './addresses/record.ts';
import type { DraftRecord } from './compose/draft-record.ts';
import type { MailConnectionFailure } from './connection.ts';
import type { Folder } from './threads/thread.ts';

/**
 * The technical details a person may choose to attach to a bug report about a mail failure. Every
 * field is allowlisted: a step, the configured server, a standard folder role, a structured protocol
 * code and a scrubbed line of the server's reply. Never an address, a username, a custom folder
 * name, a subject or a body.
 */

export type MailOperation =
  | 'imap.connect'
  | 'imap.sync'
  | 'imap.append'
  | 'imap.search'
  | 'imap.fetch'
  | 'imap.move'
  | 'imap.flag'
  | 'smtp.connect'
  | 'smtp.submit'
  | 'vault.sent-copy';

export type MailDiagnostic = {
  readonly client: 'web' | 'cli';
  /** The CLI's version; the web app is whatever is deployed. */
  readonly version?: string;
  readonly operation: MailOperation;
  /** The configured server, and only when it is a valid hostname or IP address. */
  readonly host?: string;
  readonly port?: number;
  readonly folderRole?: Folder;
  /** Absent only when the failure itself did not survive (a send reopened after a reload). */
  readonly failureKind?: MailConnectionFailure['kind'];
  readonly protocolCode?: string;
  readonly serverReply?: string;
};

/**
 * A failure worth a bug report: a protocol or transport problem, not one the person fixes
 * themselves (a wrong password, a message over the server's limit), chose (a cancel), or one of
 * this client's own (`error`, whose text can name a file or a draft).
 */
export const isReportableMailFailure = (failure: MailConnectionFailure): boolean => {
  if (failure.kind === 'auth' || failure.kind === 'cancelled' || failure.kind === 'error') {
    return false;
  }
  return !(failure.kind === 'smtp' && failure.reason.kind === 'too-large');
};

/** RFC 3501, 5530, 7162, 9051 response codes, as names; their arguments are never kept. */
const IMAP_CODE_NAMES: ReadonlySet<string> = new Set([
  'TRYCREATE',
  'OVERQUOTA',
  'NOPERM',
  'READ-ONLY',
  'READ-WRITE',
  'ALERT',
  'CANNOT',
  'NONEXISTENT',
  'ALREADYEXISTS',
  'CLIENTBUG',
  'SERVERBUG',
  'UNAVAILABLE',
  'EXPIRED',
  'LIMIT',
  'INUSE',
  'CORRUPTION',
  'PRIVACYREQUIRED',
  'CONTACTADMIN',
  'AUTHENTICATIONFAILED',
  'AUTHORIZATIONFAILED',
  'TOOBIG',
  'MAXCONVERTMESSAGES',
  'MAXCONVERTPARTS',
  'TEMPFAIL',
]);

const imapCodeName = (code: ImapResponseCode | null | undefined): string | undefined => {
  if (code === null || code === undefined) return undefined;
  if (code.kind === 'alert') return 'ALERT';
  if (code.kind === 'readOnly') return 'READ-ONLY';
  if (code.kind === 'readWrite') return 'READ-WRITE';
  if (code.kind !== 'other') return undefined;
  return IMAP_CODE_NAMES.has(code.code) ? code.code : undefined;
};

const IMAP_STATUS: Record<'no' | 'bad' | 'bye', string> = { no: 'NO', bad: 'BAD', bye: 'BYE' };

const imapProtocolCode = (reason: ImapFailure): string => {
  if (reason.kind !== 'no' && reason.kind !== 'bad' && reason.kind !== 'bye') return reason.kind;
  const name = imapCodeName(reason.code);
  const status = IMAP_STATUS[reason.kind];
  return name === undefined ? status : `${status} [${name}]`;
};

/** RFC 3463's `class.subject.detail` at the start of a reply's text. */
const ENHANCED_STATUS = /^([245]\.\d{1,3}\.\d{1,3})(?:\s+|$)/;

const protocolCodeOf = (failure: MailConnectionFailure): string | undefined => {
  if (failure.kind === 'imap') return imapProtocolCode(failure.reason);
  if (failure.kind !== 'smtp') return undefined;
  const { reason } = failure;
  if (reason.kind !== 'reply') return reason.kind;
  const enhanced = ENHANCED_STATUS.exec(reason.text)?.[1];
  return enhanced === undefined ? String(reason.code) : `${reason.code} ${enhanced}`;
};

const rawReplyOf = (failure: MailConnectionFailure): string | undefined => {
  switch (failure.kind) {
    case 'relay':
    case 'tls':
      return failure.detail;
    case 'auth':
      return failure.text;
    // This client's own words, which can name a file, a draft or a folder: never sent.
    case 'error':
    case 'stalled':
    case 'cancelled':
      return undefined;
    case 'imap': {
      const { reason } = failure;
      if (reason.kind === 'closed') return undefined;
      return 'text' in reason ? reason.text : reason.detail;
    }
    case 'smtp': {
      const { reason } = failure;
      if (reason.kind === 'reply') return reason.text.replace(ENHANCED_STATUS, '');
      if (reason.kind === 'closed' || reason.kind === 'too-large') return undefined;
      return reason.detail;
    }
  }
};

const LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6 = /^[0-9A-Fa-f:.]+$/;

/** A hostname or an IP address, and nothing that could be an email address or a path. */
export const isValidMailHost = (host: string): boolean => {
  if (host.length === 0 || host.length > 253) return false;
  if (IPV4.test(host)) return true;
  if (host.includes(':')) return IPV6.test(host) && URL.canParse(`http://[${host}]`);
  const labels = host.replace(/\.$/, '').split('.');
  return labels.every(label => LABEL.test(label)) && /[A-Za-z]/.test(host);
};

const REDACTED = '[redacted]';
/** Shorter needles would cut words apart. */
const MIN_REDACT_LENGTH = 3;
const MAX_REPLY_LENGTH = 120;
/** What is read of a reply at all, so no pattern below runs over an unbounded string. */
const MAX_RAW_LENGTH = 2_000;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CONTROLS = /[\p{Cc}\p{Cf}]+/gu;
/** Whole addresses go before any known string, so a known domain cannot leave a local part behind. */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const SCRUBS: readonly (readonly [RegExp, string])[] = [
  [/<[^>\s]{1,200}>/g, REDACTED],
  [/"[^"]*"/g, `"${REDACTED}"`],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, REDACTED],
  [/(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])/g, REDACTED],
];

/** An opaque value (a token, base64, hex): digits, `+/=`, or capitals inside a word. */
const isOpaque = (token: string): boolean =>
  /\d/.test(token) || /[+/=]/.test(token) || (/[a-z]/.test(token) && /.[A-Z]/.test(token));

/**
 * A server's reply as it may leave the device, read to its first 2,000 characters: every email
 * address, then the caller's known private strings (folder names, logins, passwords, the person's
 * addresses and domains, recipients), then anything shaped like an ID, quoted text, an IP or a
 * token, capped at 120 characters.
 */
export const scrubServerReply = (raw: string, redact: readonly string[] = []): string => {
  const needles = redact
    .map(needle => needle.trim())
    .filter(needle => needle.length >= MIN_REDACT_LENGTH)
    .toSorted((a, b) => b.length - a.length);
  const withoutKnown = needles.reduce(
    (text, needle) => text.replace(new RegExp(escapeRegExp(needle), 'gi'), REDACTED),
    raw.slice(0, MAX_RAW_LENGTH).replace(CONTROLS, ' ').replace(EMAIL, REDACTED),
  );
  const scrubbed = SCRUBS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    withoutKnown,
  )
    .replace(/[A-Za-z0-9+/=_-]{16,}/g, token => (isOpaque(token) ? REDACTED : token))
    .replace(/\s+/g, ' ')
    .trim();
  if (scrubbed.length <= MAX_REPLY_LENGTH) return scrubbed;
  return `${scrubbed.slice(0, MAX_REPLY_LENGTH - 1).trimEnd()}…`;
};

/** An address and its two halves, each of which a server may echo on its own. */
const addressParts = (address: string): readonly string[] => {
  const at = address.lastIndexOf('@');
  return at === -1 ? [address] : [address, address.slice(0, at), address.slice(at + 1)];
};

/**
 * What an address record knows that a server may echo: the address, its local part and domain,
 * and the logins and passwords of both servers.
 */
export const privateStringsOf = ({ address, smtp, imap }: AddressRecord): readonly string[] => [
  ...addressParts(address),
  ...[smtp, ...(imap === undefined ? [] : [imap])].flatMap(({ username, password }) => [
    ...addressParts(username),
    password,
  ]),
];

/** A draft's recipients as typed, and each one's name and address apart, for a refusal to echo. */
export const recipientStringsOf = ({
  to,
  cc,
  bcc,
}: Pick<DraftRecord, 'to' | 'cc' | 'bcc'>): readonly string[] => [
  ...new Set(
    [to, cc, bcc]
      .flatMap(field => field.split(/[,;]/))
      .flatMap(recipient => [
        recipient.trim(),
        ...recipient
          .split(/[<>"]/)
          .map(part => part.trim())
          .flatMap(part => (part.includes('@') ? addressParts(part) : [part])),
      ])
      .filter(part => part !== ''),
  ),
];

export const buildMailDiagnostic = ({
  client,
  version,
  operation,
  endpoint,
  folderRole,
  failure,
  redact = [],
}: {
  readonly client: MailDiagnostic['client'];
  readonly version?: string;
  readonly operation: MailOperation;
  /** The configured server; never an address standing in for a missing one. */
  readonly endpoint?: { readonly host: string; readonly port: number } | undefined;
  readonly folderRole?: Folder;
  /** Absent when the failure did not survive; only the step and the server are then known. */
  readonly failure?: MailConnectionFailure | undefined;
  /** Strings known to be private: folder names, the login, the person's addresses, recipients. */
  readonly redact?: readonly string[];
}): MailDiagnostic => {
  const isEndpointValid = endpoint !== undefined && isValidMailHost(endpoint.host);
  const protocolCode = failure === undefined ? undefined : protocolCodeOf(failure);
  const rawReply = failure === undefined ? undefined : rawReplyOf(failure);
  const serverReply =
    rawReply === undefined
      ? undefined
      : scrubServerReply(rawReply, [...redact, ...(isEndpointValid ? [] : [endpoint?.host ?? ''])]);
  const isReplyUseful =
    serverReply !== undefined && serverReply !== '' && serverReply !== protocolCode;
  return {
    client,
    ...(version !== undefined && { version }),
    operation,
    ...(isEndpointValid && { host: endpoint.host.toLowerCase(), port: endpoint.port }),
    ...(folderRole !== undefined && { folderRole }),
    ...(failure !== undefined && { failureKind: failure.kind }),
    ...(protocolCode !== undefined && { protocolCode }),
    ...(isReplyUseful && { serverReply }),
  };
};

/** `host:port`, an IPv6 host in brackets so its colons don't run into the port's. */
const serverOf = (host: string, port: number | undefined): string => {
  const shown = host.includes(':') ? `[${host}]` : host;
  return port === undefined ? shown : `${shown}:${port}`;
};

/** The diagnostic as the person reads it before sending, and as it is sent: `key: value` lines. */
export const formatMailDiagnostic = ({
  client,
  version,
  operation,
  host,
  port,
  folderRole,
  failureKind,
  protocolCode,
  serverReply,
}: MailDiagnostic): string =>
  [
    `client: ${client}`,
    version !== undefined && `version: ${version}`,
    `operation: ${operation}`,
    host !== undefined && `server: ${serverOf(host, port)}`,
    folderRole !== undefined && `folder: ${folderRole}`,
    failureKind !== undefined && `kind: ${failureKind}`,
    protocolCode !== undefined && `code: ${protocolCode}`,
    serverReply !== undefined && `reply: ${serverReply}`,
  ]
    .filter(line => line !== false)
    .join('\n');
