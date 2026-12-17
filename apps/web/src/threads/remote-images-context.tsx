import { senderKeyOf } from '@yozz.app/mail/threads/thread';
import type { RecordStore } from '@yozz.app/mail/vault/record-store';
import * as React from 'react';
import { useVault } from '../vault/session';
import * as remote from './remote-images';

type ConsentChange = { readonly kind: 'add' | 'remove'; readonly consent: remote.ImageConsent };
type State = {
  readonly store: RecordStore | null;
  readonly isReady: boolean;
  readonly stored: readonly remote.ImageConsent[];
  readonly pending: readonly ConsentChange[];
  readonly senders: readonly remote.TrustedSender[];
};
type RemoteImagesValue = {
  readonly isReady: boolean;
  readonly isConsented: (consent: remote.ImageConsent) => boolean;
  readonly consent: (consent: remote.ImageConsent) => void;
  readonly unconsent: (consent: remote.ImageConsent) => Promise<void>;
  readonly trustedSenders: readonly remote.TrustedSender[];
  readonly trustOf: (address: string) => remote.TrustedSender | undefined;
  readonly trust: (address: string) => Promise<void>;
  readonly forget: (address: string) => Promise<void>;
};

const RemoteImagesContext = React.createContext<RemoteImagesValue | null>(null);
const emptyFor = (store: RecordStore | null): State => ({
  store,
  isReady: store === null,
  stored: [],
  pending: [],
  senders: [],
});

export const RemoteImagesProvider = ({ children }: { children: React.ReactNode }) => (
  <RemoteImagesStoreProvider store={useVault().session?.store ?? null}>
    {children}
  </RemoteImagesStoreProvider>
);

export const RemoteImagesStoreProvider = ({
  store,
  children,
}: {
  store: RecordStore | null;
  children: React.ReactNode;
}) => {
  const [held, setState] = React.useState<State>(() => emptyFor(store));
  const state = held.store === store ? held : emptyFor(store);
  const queueRef = React.useRef<Promise<unknown>>(Promise.resolve());
  const queued = React.useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = queueRef.current.then(task);
    queueRef.current = run.catch(() => {});
    return run;
  }, []);

  React.useEffect(() => {
    setState(emptyFor(store));
    if (store === null) return;
    let isCancelled = false;
    void Promise.allSettled([
      queued(() => remote.readConsents(store)),
      remote.listTrustedSenders(store),
    ]).then(([consents, senders]) => {
      if (isCancelled) return;
      setState(cur => ({
        ...cur,
        isReady: true,
        stored: consents.status === 'fulfilled' ? consents.value.consents : cur.stored,
        senders: senders.status === 'fulfilled' ? senders.value : [],
      }));
    });
    return () => {
      isCancelled = true;
    };
  }, [store, queued]);

  const actions = React.useMemo(() => {
    const update = (fn: (cur: State) => State) =>
      setState(cur => (cur.store === store ? fn(cur) : cur));
    const apply = async (
      change: ConsentChange,
      write: (vault: RecordStore) => Promise<readonly remote.ImageConsent[]>,
    ) => {
      update(cur => ({ ...cur, pending: [...cur.pending, change] }));
      if (store === null) return;
      const stored = await queued(() => write(store));
      const key = remote.consentKeyOf(change.consent);
      update(cur => {
        const at = cur.pending.indexOf(change);
        return {
          ...cur,
          stored,
          pending: cur.pending.filter(
            (item, idx) => idx > at || (idx < at && remote.consentKeyOf(item.consent) !== key),
          ),
        };
      });
    };
    const setSenders = (address: string, added?: remote.TrustedSender) => {
      const key = senderKeyOf(address);
      update(cur => ({
        ...cur,
        senders: [
          ...cur.senders.filter(item => senderKeyOf(item.address) !== key),
          ...(added ? [added] : []),
        ],
      }));
    };
    return {
      consent: (target: remote.ImageConsent) => {
        const change: ConsentChange = { kind: 'add', consent: target };
        if (target.messageId.length > remote.MAX_REMEMBERED_ID_LENGTH) {
          return update(cur => ({ ...cur, pending: [...cur.pending, change] }));
        }
        void apply(change, vault => remote.rememberConsent(vault, target)).catch(() => {});
      },
      unconsent: (target: remote.ImageConsent) =>
        apply({ kind: 'remove', consent: target }, vault => remote.forgetConsent(vault, target)),
      trust: async (address: string) => {
        const sender = { address, addedAt: Date.now() };
        if (store !== null) await remote.trustSender(store, sender);
        setSenders(address, sender);
      },
      forget: async (address: string) => {
        if (store !== null) await remote.forgetSender(store, address);
        setSenders(address);
      },
    };
  }, [store, queued]);

  const value = React.useMemo<RemoteImagesValue>(() => {
    const consents = state.pending.reduce(
      (list, { kind, consent }) =>
        kind === 'add' ? remote.withConsent(list, consent) : remote.withoutConsent(list, consent),
      state.stored,
    );
    return {
      isReady: state.isReady,
      isConsented: candidate => remote.hasConsent(consents, candidate),
      trustedSenders: state.senders,
      trustOf: address =>
        state.senders.find(item => senderKeyOf(item.address) === senderKeyOf(address)),
      ...actions,
    };
  }, [state.isReady, state.pending, state.stored, state.senders, actions]);

  return <RemoteImagesContext value={value}>{children}</RemoteImagesContext>;
};

export const useRemoteImages = (): RemoteImagesValue => {
  const value = React.use(RemoteImagesContext);
  if (value === null) throw new Error('useRemoteImages must be used inside <RemoteImagesProvider>');
  return value;
};
