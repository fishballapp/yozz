import type { ImapFailure, ImapResult } from './result.ts';

/**
 * Whether a connection can still be used, and if not, why. Its reader and its writer share one, so
 * that a failure on either side stops both.
 */
export class ConnectionLifecycle {
  private endReason: ImapFailure | null = null;

  get isOpen(): boolean {
    return this.endReason === null;
  }

  /** Null while the connection is open. */
  get ended(): ImapResult<never> | null {
    return this.endReason === null ? null : { ok: false, reason: this.endReason };
  }

  failClosed(reason: ImapFailure): ImapResult<never> {
    this.endReason = reason;
    return { ok: false, reason };
  }

  /** Ends a connection that did not fail. One that already has keeps its reason. */
  logOut(): void {
    this.endReason ??= { kind: 'closed' };
  }
}
