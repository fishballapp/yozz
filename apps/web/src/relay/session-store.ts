import type { TlsSession } from '@yozz.app/tls';
import { STORES, withDeviceStore } from '../vault/device-db';

type StoredSession = {
  readonly peer: string;
  readonly session: Omit<TlsSession, 'receivedAt' | 'authenticatedAt'> & {
    readonly receivedAt: Date;
    readonly authenticatedAt: Date;
  };
};

export const peerKey = (host: string, port: number) => `${host}:${port}`;
const toInstant = (date: Date) => Temporal.Instant.fromEpochMilliseconds(date.getTime());
// biome-ignore lint/plugin/no-date: IndexedDB structured-clones Date, not Temporal.Instant, matching shipped builds.
const toDate = (instant: Temporal.Instant) => new Date(instant.epochMilliseconds);

/** Read and delete in one transaction: a session is offered once (RFC 9846 App. C.4). */
export const takeSession = (peer: string, idbFactory?: IDBFactory) =>
  withDeviceStore<TlsSession | null>(
    STORES.tlsSessions.name,
    'readwrite',
    (store, done) => {
      const request = store.get(peer);
      request.onsuccess = () => {
        const stored = request.result as StoredSession | undefined;
        if (!stored) return done(null);
        store.delete(peer);
        const { session } = stored;
        done({
          ...session,
          receivedAt: toInstant(session.receivedAt),
          authenticatedAt: toInstant(session.authenticatedAt),
        });
      };
    },
    idbFactory,
  );

export const saveSession = (peer: string, session: TlsSession, idbFactory?: IDBFactory) =>
  withDeviceStore<void>(
    STORES.tlsSessions.name,
    'readwrite',
    (store, done) => {
      store.put({
        peer,
        session: {
          ...session,
          receivedAt: toDate(session.receivedAt),
          authenticatedAt: toDate(session.authenticatedAt),
        },
      } satisfies StoredSession);
      done();
    },
    idbFactory,
  );
