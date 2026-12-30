import type { MailConnectionFailure, RelayFailureReason, UnreachableReason } from './connection.ts';

const RELAY_FAILURE_MESSAGES: Readonly<Record<RelayFailureReason, string>> = {
  unreachable: "Couldn't reach YOZZ. Check your connection and try again.",
  'signed-out': 'Your login has expired. Request a new link.',
  'rate-limited': 'Too many connection attempts. Try again in a moment.',
  'lookup-failed': "Couldn't look up your mail server right now. Try again in a moment.",
};

const formatPortSuffix = (port?: number): string => (port === undefined ? '' : ` on port ${port}`);

const describeInvalidTarget = (host: string, port?: number, expectedPort?: 993 | 465): string => {
  if (expectedPort !== undefined && port !== undefined) {
    const protocol = expectedPort === 993 ? 'IMAP' : 'SMTP';
    return `Port ${port} isn't the ${protocol} port (${expectedPort}).`;
  }
  if (port !== undefined && port !== 993 && port !== 465) {
    return `Port ${port} isn't supported. Use port 993 for IMAP or 465 for SMTP.`;
  }
  return `${host} isn't a valid mail server name. Use a domain name like imap.example.com.`;
};

const UNREACHABLE_FAILURE_MESSAGES: Readonly<
  Record<UnreachableReason, (host: string, port?: number, expectedPort?: 993 | 465) => string>
> = {
  'invalid-target': describeInvalidTarget,
  'host-not-found': host => `Couldn't find ${host}. Check the server name or its DNS settings.`,
  'not-public': host => `${host} points to a private address that YOZZ can't reach.`,
  'connect-failed': (host, port) =>
    `Couldn't connect to ${host}${formatPortSuffix(port)}. Check the server name and port.`,
  'connect-timed-out': (host, port) =>
    `${host} didn't answer${formatPortSuffix(port)}. Check the port, or ask your mail provider whether their firewall blocks connections from Cloudflare.`,
};

export const describeMailFailure = (failure: MailConnectionFailure, host: string): string => {
  switch (failure.kind) {
    case 'relay':
      return RELAY_FAILURE_MESSAGES[failure.reason];
    case 'unreachable':
      return UNREACHABLE_FAILURE_MESSAGES[failure.reason](host, failure.port, failure.expectedPort);
    case 'error':
      return failure.detail;
    case 'tls':
      return `Secure connection to ${host} failed: ${failure.detail || 'the connection dropped'}`;
    case 'auth':
      return `${host} rejected the username or password`;
    case 'stalled':
      return `${host} stopped responding`;
    case 'cancelled':
      return 'Cancelled';
    case 'smtp': {
      const { reason } = failure;
      if (reason.kind === 'too-large') {
        return `${host} accepts messages up to ${Math.floor(reason.limitBytes / 1_000_000)} MB, and this one is larger. Remove an attachment and send it again.`;
      }
      if (reason.kind === 'reply') return `${host}: ${reason.code} ${reason.text}`;
      if (reason.kind === 'unconfirmed') {
        return `${host}: no answer to the message · ${reason.detail}`;
      }
      const isDetailed = reason.kind === 'protocol' || reason.kind === 'unsupported';
      return `${host}: ${isDetailed ? reason.detail : reason.kind}`;
    }
    case 'imap': {
      const { reason } = failure;
      const isWorded = reason.kind === 'no' || reason.kind === 'bad' || reason.kind === 'bye';
      return `${host}: ${isWorded ? reason.text : reason.kind}`;
    }
  }
};
