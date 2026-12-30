/**
 * Application WebSocket close codes (`4000–4999`) returned by `/api/v1/relay` when a connection
 * fails before the byte pipe starts. The client switches on the code; the close reason is only for
 * devtools.
 */
export const RELAY_CLOSE_CODES = {
  'invalid-target': 4400,
  'signed-out': 4401,
  'not-public': 4403,
  'host-not-found': 4404,
  'rate-limited': 4429,
  'connect-failed': 4502,
  'lookup-failed': 4503,
  'connect-timed-out': 4504,
} as const;

export type RelayCloseReason = keyof typeof RELAY_CLOSE_CODES;
export type RelayCloseCode = (typeof RELAY_CLOSE_CODES)[RelayCloseReason];

const RELAY_REASON_BY_CODE: Readonly<Record<number, RelayCloseReason>> = {
  [RELAY_CLOSE_CODES['invalid-target']]: 'invalid-target',
  [RELAY_CLOSE_CODES['signed-out']]: 'signed-out',
  [RELAY_CLOSE_CODES['not-public']]: 'not-public',
  [RELAY_CLOSE_CODES['host-not-found']]: 'host-not-found',
  [RELAY_CLOSE_CODES['rate-limited']]: 'rate-limited',
  [RELAY_CLOSE_CODES['connect-failed']]: 'connect-failed',
  [RELAY_CLOSE_CODES['lookup-failed']]: 'lookup-failed',
  [RELAY_CLOSE_CODES['connect-timed-out']]: 'connect-timed-out',
};

export const relayCloseReasonOf = (code: number): RelayCloseReason | undefined =>
  RELAY_REASON_BY_CODE[code];
