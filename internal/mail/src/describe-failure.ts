import type { MailConnectionFailure } from './connection.ts';

export const describeMailFailure = (failure: MailConnectionFailure, host: string): string => {
  switch (failure.kind) {
    case 'relay':
      return `Could not reach the relay: ${failure.detail}`;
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
