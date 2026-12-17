import {
  createContext,
  type ReactNode,
  type RefObject,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { resumeSession, type UnlockedVaultSession, unlockKeysOf } from './unlock';
import { forgetUnlockKeys, saveUnlockKeys } from './unlock-keys';

type SetSessionOptions = { readonly hasPersistedKeys?: boolean };

type VaultContextValue = {
  readonly session: UnlockedVaultSession | null;
  readonly isResuming: boolean;
  readonly setSession: (session: UnlockedVaultSession, options?: SetSessionOptions) => void;
  readonly lock: () => Promise<void>;
};

const VaultContext = createContext<VaultContextValue | null>(null);

const closeSession = (session: UnlockedVaultSession) => {
  session.store.close();
  return forgetUnlockKeys(session.userId);
};

const persistUnlockKeys = async (
  nextSession: UnlockedVaultSession,
  sessionRef: RefObject<UnlockedVaultSession | null>,
) => {
  try {
    const keys = await unlockKeysOf(nextSession);
    if (keys && sessionRef.current === nextSession) await saveUnlockKeys(keys);
  } catch {}
};

export const VaultProvider = ({ children }: { children: ReactNode }) => {
  const [session, setSessionState] = useState<UnlockedVaultSession | null>(null);
  const [isResuming, setIsResuming] = useState(true);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  useEffect(() => {
    let isCancelled = false;
    const loadSession = async () => {
      try {
        const resumedSession = await resumeSession();
        if (resumedSession && isCancelled) resumedSession.store.close();
        if (resumedSession && !isCancelled) setSessionState(resumedSession);
      } catch {}
      if (!isCancelled) setIsResuming(false);
    };
    void loadSession();
    return () => {
      isCancelled = true;
    };
  }, []);

  const setSession = useCallback(
    (nextSession: UnlockedVaultSession, options?: SetSessionOptions) => {
      const previousSession = sessionRef.current;
      if (previousSession && previousSession.store !== nextSession.store) {
        void closeSession(previousSession).catch(() => {});
      }
      sessionRef.current = nextSession;
      setSessionState(nextSession);
      if (!options?.hasPersistedKeys) void persistUnlockKeys(nextSession, sessionRef);
    },
    [],
  );

  const lock = useCallback(async () => {
    const previousSession = sessionRef.current;
    sessionRef.current = null;
    setSessionState(null);
    if (previousSession) await closeSession(previousSession);
  }, []);

  const value = useMemo(
    () => ({ session, isResuming, setSession, lock }),
    [session, isResuming, setSession, lock],
  );
  return <VaultContext value={value}>{children}</VaultContext>;
};

export const useVault = (): VaultContextValue => {
  const contextValue = use(VaultContext);
  if (contextValue === null) throw new Error('useVault must be used inside <VaultProvider>');
  return contextValue;
};
