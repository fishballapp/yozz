import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import {
  type FolderMatches,
  flagAfterWrite,
  foundAfterMoves,
  withFound,
} from '@yozz.app/mail/threads/found';
import type { PendingChange } from '@yozz.app/mail/threads/reconcile';
import {
  askServers,
  createServerSearch,
  type MoreOn,
  planOf,
  type SearchOn,
  type ServerSearch,
} from '@yozz.app/mail/threads/server-search';
import type { MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import type { FlagTarget, MovedCopy } from '@yozz.app/mail/threads/sync';
import { useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ActivityTracker } from '../relay/activity';
import type { RunOn } from '../relay/live';
import { isDemo } from '../ui/chrome';
import type { SessionGuard } from './mail-session';

const LOGGED_OUT = {
  ok: false as const,
  error: { kind: 'error' as const, detail: "You're logged out" },
};

export const useServerSearch = (props: {
  readonly getMailboxes: () => readonly InboundAddress[];
  readonly getUserId: () => string | null;
  readonly waitForSync: (address: string) => Promise<void>;
  readonly captureGuard: () => SessionGuard;
  readonly bindRunOn: () => RunOn;
  readonly activity: ActivityTracker;
}) => {
  const [serverSearch, setServerSearch] = useState<ServerSearch | null>(null);
  const [found, setFound] = useState<MailboxSummaries>({});
  const propsRef = useRef(props);
  propsRef.current = props;

  const actions = useMemo(() => {
    const landFound = (address: string, matches: FolderMatches) =>
      setFound(current => ({ ...current, [address]: withFound(current[address] ?? {}, matches) }));

    /**
     * The session is taken before the first await: a read that outlives it answers logged out, and
     * never reaches the next session's connections.
     */
    const runRead = async <A, B>(
      demoTask: () => Promise<A>,
      liveTask: (
        bound: {
          readonly userId: string;
          readonly runOn: RunOn;
          readonly isCurrent: () => boolean;
        },
        searchMod: typeof import('@yozz.app/mail/threads/search'),
        cacheMod: typeof import('../threads/cache'),
      ) => Promise<B>,
    ): Promise<A | B | typeof LOGGED_OUT> => {
      const endActivity = propsRef.current.activity.begin({ effect: 'read', priority: 'user' });
      try {
        if (import.meta.env.DEV && isDemo()) return await demoTask();
        const userId = propsRef.current.getUserId();
        if (userId === null) return LOGGED_OUT;
        const { isCurrent } = propsRef.current.captureGuard();
        const runOn = propsRef.current.bindRunOn();
        const [searchMod, cacheMod] = await Promise.all([
          import('@yozz.app/mail/threads/search'),
          import('../threads/cache'),
        ]);
        if (!isCurrent()) return LOGGED_OUT;
        const answer = await liveTask({ userId, runOn, isCurrent }, searchMod, cacheMod);
        return isCurrent() ? answer : LOGGED_OUT;
      } finally {
        endActivity();
      }
    };

    const searchOn: SearchOn<InboundAddress> = (mailbox, { folders, query, signal, onMatches }) =>
      runRead(
        async () =>
          (await import('../dev/fixtures')).demoServerSearch(
            mailbox.address,
            query.terms.map(({ text }) => text),
            signal,
            onMatches,
          ),
        async ({ userId, runOn, isCurrent }, { searchMailbox }, { createMailCache }) => {
          const cache = createMailCache(userId, mailbox.address);
          const marks = await Promise.all(folders.map(folder => cache.folder(folder).getSync()));
          if (!isCurrent()) return LOGGED_OUT;
          if (marks.includes(null)) {
            await propsRef.current.waitForSync(mailbox.address);
            if (!isCurrent()) return LOGGED_OUT;
          }
          return searchMailbox({
            run: runOn(mailbox),
            cache,
            folders,
            query,
            signal,
            onMatches: matches => {
              if (isCurrent()) onMatches(matches);
            },
          });
        },
      );

    const moreOn: MoreOn<InboundAddress> = (mailbox, { previous, signal }) =>
      runRead(
        async () => (await import('../dev/fixtures')).demoMoreMatches(previous),
        ({ userId, runOn }, { readMoreMatches }, { createMailCache }) =>
          readMoreMatches({
            run: runOn(mailbox),
            cache: createMailCache(userId, mailbox.address),
            previous,
            signal,
          }),
      );

    const search = createServerSearch<InboundAddress>({
      mailboxes: () => propsRef.current.getMailboxes(),
      searchOn,
      moreOn,
      onChange: setServerSearch,
      onMatches: landFound,
    });

    const askAndWait = async (text: string) => {
      const plan = planOf(text, propsRef.current.getMailboxes());
      return plan === null
        ? { answers: [], failed: [] }
        : askServers({
            plan,
            searchOn,
            onMatches: (address, matches) => flushSync(() => landFound(address, matches)),
          });
    };

    const afterWrite = (
      address: string,
      change: PendingChange,
      targets: readonly FlagTarget[],
      moves: readonly MovedCopy[],
    ) =>
      setFound(current => {
        const held = current[address];
        if (held === undefined) return current;
        return {
          ...current,
          [address]:
            change.kind === 'move'
              ? foundAfterMoves(held, moves)
              : flagAfterWrite(held, targets, change),
        };
      });

    const forget = (address?: string) =>
      setFound(current => {
        if (address === undefined) return {};
        const { [address]: _, ...rest } = current;
        return rest;
      });

    return { search, askAndWait, afterWrite, forget };
  }, []);

  return { serverSearch, found, ...actions };
};
