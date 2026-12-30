import type { ImapResponseCode } from '@yozz.app/imap';
import type { AddressRecord } from './addresses/record.ts';
import type { MailConnectionFailure, RelayFailureReason, UnreachableReason } from './connection.ts';
import type { Folder } from './message/folder.ts';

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
/**
 * What a person may choose to attach to a bug report about a mail failure. Every field is
 * allowlisted: never an address, a username, a custom folder name, a subject or a body.
 */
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

const NON_REPORTABLE_RELAY_REASONS: ReadonlySet<RelayFailureReason> = new Set([
  'signed-out',
  'rate-limited',
]);
const NON_REPORTABLE_UNREACHABLE_REASONS: ReadonlySet<UnreachableReason> = new Set([
  'invalid-target',
  'host-not-found',
  'not-public',
]);

/**
 * A failure worth a bug report: not one the person fixes themselves (a wrong password, a typoed or
 * private server name, a message over the server's limit), chose (a cancel), or this client's own
 * (`error`, whose text can name a file).
 */
export const isReportableMailFailure = (failure: MailConnectionFailure): boolean => {
  if (failure.kind === 'relay') return !NON_REPORTABLE_RELAY_REASONS.has(failure.reason);
  if (failure.kind === 'unreachable') {
    return !NON_REPORTABLE_UNREACHABLE_REASONS.has(failure.reason);
  }
  return (
    failure.kind !== 'auth' &&
    failure.kind !== 'cancelled' &&
    failure.kind !== 'error' &&
    !(failure.kind === 'smtp' && failure.reason.kind === 'too-large')
  );
};

/** RFC 3501, 5530, 7162, 9051 response codes, as names; their arguments are never kept. */
const IMAP_CODE_NAMES = new Set(
  'TRYCREATE OVERQUOTA NOPERM READ-ONLY READ-WRITE ALERT CANNOT NONEXISTENT ALREADYEXISTS CLIENTBUG SERVERBUG UNAVAILABLE EXPIRED LIMIT INUSE CORRUPTION PRIVACYREQUIRED CONTACTADMIN AUTHENTICATIONFAILED AUTHORIZATIONFAILED TOOBIG MAXCONVERTMESSAGES MAXCONVERTPARTS TEMPFAIL'.split(
    ' ',
  ),
);
const IMAP_CODE_NAME_BY_KIND: Partial<Record<ImapResponseCode['kind'], string>> = {
  alert: 'ALERT',
  readOnly: 'READ-ONLY',
  readWrite: 'READ-WRITE',
};
const imapCodeNameOf = (code: ImapResponseCode): string | undefined => {
  if (code.kind !== 'other') return IMAP_CODE_NAME_BY_KIND[code.kind];
  return IMAP_CODE_NAMES.has(code.code) ? code.code : undefined;
};

/** RFC 3463's `class.subject.detail` at the start of a reply's text. */
const ENHANCED_STATUS = /^([245]\.\d{1,3}\.\d{1,3})(?:\s+|$)/;

type FailureOf<Kind extends MailConnectionFailure['kind']> = Extract<
  MailConnectionFailure,
  { readonly kind: Kind }
>;

const imapProtocolCodeOf = ({ reason }: FailureOf<'imap'>): string => {
  if (reason.kind !== 'no' && reason.kind !== 'bad' && reason.kind !== 'bye') return reason.kind;
  const status = reason.kind.toUpperCase();
  const codeName = reason.code ? imapCodeNameOf(reason.code) : undefined;
  return codeName ? `${status} [${codeName}]` : status;
};

const smtpProtocolCodeOf = ({ reason }: FailureOf<'smtp'>): string => {
  if (reason.kind !== 'reply') return reason.kind;
  const enhancedStatus = ENHANCED_STATUS.exec(reason.text)?.[1];
  return enhancedStatus ? `${reason.code} ${enhancedStatus}` : String(reason.code);
};

const protocolCodeOf = (failure: MailConnectionFailure): string | undefined => {
  if (failure.kind === 'relay' || failure.kind === 'unreachable') return failure.reason;
  if (failure.kind === 'imap') return imapProtocolCodeOf(failure);
  return failure.kind === 'smtp' ? smtpProtocolCodeOf(failure) : undefined;
};

const rawReplyOf = (failure: MailConnectionFailure): string | undefined => {
  if (failure.kind === 'tls') return failure.detail;
  if (failure.kind === 'auth') return failure.text;
  if (failure.kind === 'imap') {
    const { reason } = failure;
    if (reason.kind === 'closed') return undefined;
    return 'text' in reason ? reason.text : reason.detail;
  }
  if (failure.kind === 'smtp') {
    const { reason } = failure;
    if (reason.kind === 'reply') return reason.text.replace(ENHANCED_STATUS, '');
    return reason.kind === 'closed' || reason.kind === 'too-large' ? undefined : reason.detail;
  }
  // This client's own words (`error`), which can name a file, a draft or a folder, are never sent.
  return undefined;
};

const HOST_LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** A hostname or an IP address, and nothing that could be an email address or a path. */
export const isValidMailHost = (host: string): boolean => {
  if (!host || host.length > 253) return false;
  if (IPV4.test(host)) return true;
  if (host.includes(':')) return /^[0-9A-Fa-f:.]+$/.test(host) && URL.canParse(`http://[${host}]`);
  const labels = host.replace(/\.$/, '').split('.');
  return labels.every(label => HOST_LABEL.test(label)) && /[A-Za-z]/.test(host);
};

const REDACTED = '[redacted]';
/** What is read of a reply at all, so no pattern below runs over an unbounded string. */
const MAX_RAW_REPLY_LENGTH = 2_000;
const MAX_SHOWN_REPLY_LENGTH = 120;
/** Shorter private strings would cut words apart. */
const MIN_REDACTED_LENGTH = 3;
const EMAIL_ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const REDACTIONS_BY_SHAPE: readonly (readonly [RegExp, string])[] = [
  [/<[^>\s]{1,200}>/g, REDACTED],
  [/"[^"]*"/g, `"${REDACTED}"`],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, REDACTED],
  [/(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])/g, REDACTED],
];
const LONG_TOKEN = /[A-Za-z0-9+/=_-]{16,}/g;
/** A token, base64 or hex: digits, `+/=`, or capitals inside a word. */
const isOpaque = (token: string) =>
  /\d|[+/=]/.test(token) || (/[a-z]/.test(token) && /.[A-Z]/.test(token));

const redactPrivateStrings = (text: string, privateStrings: readonly string[]) =>
  privateStrings
    .map(privateString => privateString.trim())
    .filter(({ length }) => length >= MIN_REDACTED_LENGTH)
    // Longest first, so a shorter string inside a longer one cannot leave its ends behind.
    .toSorted((left, right) => right.length - left.length)
    .reduce(
      (redacted, privateString) =>
        redacted.replace(
          new RegExp(privateString.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'),
          REDACTED,
        ),
      text,
    );

/** A server's reply as it may leave the device. */
export const scrubServerReply = (
  rawReply: string,
  privateStrings: readonly string[] = [],
): string => {
  const withoutAddresses = rawReply
    .slice(0, MAX_RAW_REPLY_LENGTH)
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    // Whole addresses before any known string, so a known domain cannot leave a local part behind.
    .replace(EMAIL_ADDRESS, REDACTED);
  const scrubbed = REDACTIONS_BY_SHAPE.reduce(
    (text, [shape, replacement]) => text.replace(shape, replacement),
    redactPrivateStrings(withoutAddresses, privateStrings),
  )
    .replace(LONG_TOKEN, token => (isOpaque(token) ? REDACTED : token))
    .replace(/\s+/g, ' ')
    .trim();
  return scrubbed.length <= MAX_SHOWN_REPLY_LENGTH
    ? scrubbed
    : `${scrubbed.slice(0, MAX_SHOWN_REPLY_LENGTH - 1).trimEnd()}…`;
};

/** An address and its two halves, each of which a server may echo on its own. */
const addressParts = (address: string): readonly string[] => {
  const atIndex = address.lastIndexOf('@');
  return atIndex === -1
    ? [address]
    : [address, address.slice(0, atIndex), address.slice(atIndex + 1)];
};

/** What an address record knows that a server may echo, its logins and passwords included. */
export const privateStringsOf = ({ address, smtp, imap }: AddressRecord): readonly string[] => [
  ...addressParts(address),
  ...[smtp, ...(imap ? [imap] : [])].flatMap(({ username, password }) => [
    ...addressParts(username),
    password,
  ]),
];

/** A draft's recipients as typed, and each one's name and address apart, for a refusal to echo. */
export const recipientStringsOf = ({
  to,
  cc,
  bcc,
}: Readonly<Record<'to' | 'cc' | 'bcc', string>>): readonly string[] => {
  const recipients = [to, cc, bcc].flatMap(field => field.split(/[,;]/));
  const strings = recipients.flatMap(recipient => {
    const nameAndAddress = recipient.split(/[<>"]/).map(part => part.trim());
    return [
      recipient.trim(),
      ...nameAndAddress.flatMap(part => (part.includes('@') ? addressParts(part) : [part])),
    ];
  });
  return [...new Set(strings)].filter(Boolean);
};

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
  readonly failure?: MailConnectionFailure | undefined;
  /** Strings known to be private: folder names, the login, the person's addresses, recipients. */
  readonly redact?: readonly string[];
}): MailDiagnostic => {
  const hasValidHost = endpoint !== undefined && isValidMailHost(endpoint.host);
  const protocolCode = failure ? protocolCodeOf(failure) : undefined;
  const rawReply = failure ? rawReplyOf(failure) : undefined;
  const serverReply =
    rawReply === undefined
      ? undefined
      : scrubServerReply(rawReply, [...redact, ...(hasValidHost ? [] : [endpoint?.host ?? ''])]);
  return {
    client,
    ...(version !== undefined && { version }),
    operation,
    ...(hasValidHost && { host: endpoint.host.toLowerCase(), port: endpoint.port }),
    ...(folderRole !== undefined && { folderRole }),
    ...(failure !== undefined && { failureKind: failure.kind }),
    ...(protocolCode !== undefined && { protocolCode }),
    ...(serverReply && serverReply !== protocolCode && { serverReply }),
  };
};

/** `host:port`, an IPv6 host in brackets so its colons don't run into the port's. */
const serverOf = ({ host, port }: MailDiagnostic): string | undefined => {
  if (host === undefined) return undefined;
  const shownHost = host.includes(':') ? `[${host}]` : host;
  return port === undefined ? shownHost : `${shownHost}:${port}`;
};

/** The diagnostic as the person reads it before sending, and as it is sent. */
export const formatMailDiagnostic = (diagnostic: MailDiagnostic): string => {
  const rows: readonly (readonly [string, string | undefined])[] = [
    ['client', diagnostic.client],
    ['version', diagnostic.version],
    ['operation', diagnostic.operation],
    ['server', serverOf(diagnostic)],
    ['folder', diagnostic.folderRole],
    ['kind', diagnostic.failureKind],
    ['code', diagnostic.protocolCode],
    ['reply', diagnostic.serverReply],
  ];
  return rows
    .flatMap(([label, value]) => (value === undefined ? [] : [`${label}: ${value}`]))
    .join('\n');
};
