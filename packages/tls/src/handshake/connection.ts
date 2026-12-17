/** The post-handshake connection of either version, over the shell the two share. */
export type {
  TlsCloseResult,
  TlsConnection,
  TlsReadResult,
  TlsWriteResult,
} from './connection-shell.ts';
export { createTls12Connection } from './tls12-connection.ts';
export { createTls13Connection } from './tls13-connection.ts';
