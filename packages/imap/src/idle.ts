import { stringToBytes } from './bytes.ts';
import { buildCommand } from './commands.ts';
import type { ImapConnection } from './connection.ts';
import type { ImapResult } from './result.ts';

export type ImapIdle = {
  readonly done: () => Promise<ImapResult<void>>;
  readonly ended: Promise<ImapResult<void>>;
};

/**
 * Where one IDLE (RFC 2177) is. `DONE` may only follow the server's `+`, so asking to stop before
 * that has a state of its own:
 *
 *     starting ──── + ───► idling ── done() ─► finishing ──► ended
 *         └─ done() ─► stop-requested ── + ────────┘
 *
 * Any of them goes to `ended` when the command fails.
 */
type IdleState = 'starting' | 'stop-requested' | 'idling' | 'finishing' | 'ended';

export const startIdle = (connection: ImapConnection): ImapIdle => {
  if (!connection.isOpen) {
    const ended = Promise.resolve<ImapResult<void>>({ ok: false, reason: { kind: 'closed' } });
    return { done: () => ended, ended };
  }

  let state: IdleState = 'starting';

  const finish = (): Promise<ImapResult<void>> => {
    state = 'finishing';
    return connection.write(stringToBytes('DONE\r\n'));
  };

  const onContinuation = async (): Promise<ImapResult<void>> => {
    switch (state) {
      case 'starting':
        state = 'idling';
        return { ok: true, value: undefined };
      case 'stop-requested':
        return finish();
      default:
        return connection.failClosed({
          kind: 'protocol',
          detail: 'Unexpected continuation while IDLE',
        });
    }
  };

  const ended = connection.enqueue(async (): Promise<ImapResult<void>> => {
    try {
      const completed = await connection.execute(tag => buildCommand(`${tag} IDLE`), {
        shouldDiscardUntagged: true,
        onContinuation,
      });
      if (!completed.ok) return completed;
      if (state === 'finishing') return { ok: true, value: undefined };
      return connection.failClosed({
        kind: 'protocol',
        detail:
          state === 'idling'
            ? 'Tagged response while IDLE before DONE'
            : 'IDLE completed without a continuation',
      });
    } finally {
      state = 'ended';
    }
  });

  return {
    done: async () => {
      if (state === 'starting') state = 'stop-requested';
      if (state === 'idling') await finish();
      return ended;
    },
    ended,
  };
};
