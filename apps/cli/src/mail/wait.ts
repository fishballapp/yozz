import type { ImapMessageSummary } from '@yozz.app/imap';
import type { InboundAddress } from '@yozz.app/mail/addresses/record';
import { imapFail, type MailTask } from '@yozz.app/mail/connection';
import { messageMatches } from '@yozz.app/mail/threads/match';
import { parseQuery, type SearchQuery } from '@yozz.app/mail/threads/query';
import type { MailboxSummaries } from '@yozz.app/mail/threads/summaries';
import type { Location, Message, ThreadState } from '@yozz.app/mail/threads/thread';
import * as Clock from 'effect/Clock';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { type MailServerError, type UsageError, WaitTimedOut } from '../errors.ts';
import { Mailbox, perMailbox, USER_READ } from './mailbox.ts';

/** A round never comes back sooner than this, whatever a server says: the wait cannot spin. */
const MIN_ROUND_MS = 1_000;

/** An inbox's numbering, and the newest uid it held. */
type InboxMark = Readonly<{ uidValidity: number; lastUid: number }>;

/** INBOX selected afresh, so the mark is the server's now and not a cache's. */
const lookTask: MailTask<InboxMark> = {
  ...USER_READ,
  run: async client => {
    const inbox = await client.select('INBOX');
    if (!inbox.ok) return imapFail(inbox.reason);
    const { uidNext, exists } = inbox.value;
    const uidValidity = inbox.value.uidValidity ?? 0;
    if (uidNext !== null) return { ok: true, value: { uidValidity, lastUid: uidNext - 1 } };
    // A server that omits UIDNEXT: its newest message's uid stands in.
    if (exists === 0) return { ok: true, value: { uidValidity, lastUid: 0 } };
    const newest = await client.fetchFlags('*');
    if (!newest.ok) return imapFail(newest.reason);
    return {
      ok: true,
      value: { uidValidity, lastUid: Math.max(0, ...newest.value.map(({ uid }) => uid)) },
    };
  },
};

/** What INBOX holds past `lastUid`, read for this answer and never stored. */
const arrivalsTask = (lastUid: number): MailTask<readonly ImapMessageSummary[]> => ({
  ...USER_READ,
  run: async client => {
    const inbox = await client.ensureSelected('INBOX');
    if (!inbox.ok) return imapFail(inbox.reason);
    const fetched = await client.fetchSummaries(`${lastUid + 1}:*`);
    if (!fetched.ok) return imapFail(fetched.reason);
    // `n:*` past the newest uid answers the newest again.
    return { ok: true, value: fetched.value.filter(({ uid }) => uid > lastUid) };
  },
});

/** The INBOX uids whose text holds each of `words`: the body, which no summary carries. */
const bodySearchTask = (
  words: readonly string[],
): MailTask<ReadonlyMap<string, ReadonlySet<number>>> => ({
  ...USER_READ,
  run: async client => {
    const inbox = await client.ensureSelected('INBOX');
    if (!inbox.ok) return imapFail(inbox.reason);
    const uidsByWord = new Map<string, ReadonlySet<number>>();
    for (const word of words) {
      const matches = await client.uidSearch({ key: 'TEXT', value: word });
      if (!matches.ok) return imapFail(matches.reason);
      uidsByWord.set(word, new Set(matches.value));
    }
    return { ok: true, value: uidsByWord };
  },
});

const NOTHING_ASKED = parseQuery('');

/**
 * What of `query` a new message misses, read from its summary: null when a condition no body could
 * change fails (a sender, a flag, a date), else the plain words found nowhere but its body may hold.
 */
const wordsLeft = (
  query: SearchQuery,
  message: Message,
  subject: string,
): readonly string[] | null => {
  const beyondWords = { ...query, terms: query.terms.filter(({ field }) => field !== 'any') };
  if (!messageMatches(beyondWords, message, subject)) return null;
  return query.terms
    .filter(
      term =>
        term.field === 'any' &&
        !messageMatches({ ...NOTHING_ASKED, terms: [term] }, message, subject),
    )
    .map(({ text }) => text);
};

/**
 * Holds each mailbox's INBOX in IDLE until mail arrives that `query` matches, and answers those
 * conversations. Each round selects every inbox afresh, idles when none holds mail past what was
 * read, and reads only the new mail when one does: its summary answers a sender, a recipient, a
 * subject, a flag or a date here, and the server is asked only for the words a body may hold. New
 * is what an inbox gained after the wait first selected it; at `deadline`, whatever is running is
 * dropped and it fails `WaitTimedOut`. A mailbox whose server fails is answered among `failed` and
 * the rest are watched; when every one fails, so does the wait. What arrived is remembered where it
 * is, and its mailbox syncs on its next read.
 *
 * ponytail: mail that lands before the first SELECT counts as already there. Un-park if a wait is
 * ever seen to miss a message that arrived as it began.
 */
export const waitForMail = Effect.fn('mail.waitForMail')(function* ({
  mailboxes,
  deadline,
  query,
}: Readonly<{ mailboxes: readonly InboundAddress[]; deadline: number; query: SearchQuery }>) {
  const mail = yield* Mailbox;
  const failed = new Map<string, MailServerError>();
  const watching = () => mailboxes.filter(({ address }) => !failed.has(address));
  /** Each inbox's mark when the wait first looked, and how far it has been read since. */
  const starts = new Map<string, InboxMark>();
  const reached = new Map<string, number>();
  const arrived = new Map<string, readonly ImapMessageSummary[]>();
  /** Mailboxes whose IDLE connection dropped in the round before. */
  const dropped = new Set<string>();

  /** The answers of `asked`; a failure is noted, and that mailbox no longer watched. */
  const askWatched = <Answer>(
    asked: readonly InboundAddress[],
    ask: (mailbox: InboundAddress) => Effect.Effect<Answer, MailServerError | UsageError>,
  ) =>
    Effect.map(perMailbox(asked, ask), results =>
      results.flatMap(({ mailbox, answer, failure }) => {
        if (failure === null) return [{ mailbox, answer }];
        failed.set(failure.address, failure);
        return [];
      }),
    );

  const arrivedSummaries = (): MailboxSummaries =>
    Object.fromEntries(
      [...arrived].flatMap(([address, summaries]) => {
        const start = starts.get(address);
        return start === undefined
          ? []
          : [[address, { inbox: { uidValidity: start.uidValidity, summaries } }] as const];
      }),
    );

  /**
   * The conversations a message among `fresh` gives a match to, asking a server only for words. A
   * message counts only when every copy of it arrived during the wait: one the cache also holds
   * elsewhere (unarchived, or a late copy in another mailbox) is old mail, however new its uid.
   */
  const matching = Effect.fnUntraced(function* (fresh: ReadonlyMap<string, ReadonlySet<number>>) {
    const summariesByCopy = new Map(
      [...arrived].flatMap(([address, summaries]) =>
        summaries.map(summary => [`${address}/${summary.uid}`, summary] as const),
      ),
    );
    const summaryOf = ({ mailbox, folder, uidValidity, uid }: Location) =>
      folder === 'inbox' && uidValidity === starts.get(mailbox)?.uidValidity
        ? summariesByCopy.get(`${mailbox}/${uid}`)
        : undefined;
    const candidates = (yield* mail.threads(arrivedSummaries())).flatMap(thread =>
      thread.messages.flatMap(message => {
        const locations = message.locations ?? [];
        const copy = locations.find(({ mailbox, uid }) => fresh.get(mailbox)?.has(uid) === true);
        const summary = copy === undefined ? undefined : summaryOf(copy);
        const isNew = locations.every(location => summaryOf(location) !== undefined);
        if (copy === undefined || summary === undefined || !isNew) return [];
        // Its own subject: a reply may have changed the one its conversation goes by.
        const words = wordsLeft(query, message, summary.envelope?.subject ?? '');
        return words === null ? [] : [{ thread, copy, words }];
      }),
    );
    const wordsToFindIn = ({ address }: InboundAddress) => [
      ...new Set(candidates.flatMap(({ copy, words }) => (copy.mailbox === address ? words : []))),
    ];
    const searched = yield* askWatched(
      watching().filter(mailbox => wordsToFindIn(mailbox).length > 0),
      mailbox =>
        mail.use(mailbox, 'imap.search', run => run(bodySearchTask(wordsToFindIn(mailbox)))),
    );
    const uidsByWordOf = new Map(searched.map(({ mailbox, answer }) => [mailbox.address, answer]));
    const matches = candidates.filter(({ copy, words }) =>
      words.every(word => uidsByWordOf.get(copy.mailbox)?.get(word)?.has(copy.uid) === true),
    );
    return [...new Map(matches.map(({ thread }) => [thread.id, thread])).values()];
  });

  /** What arrived in the inboxes that grew, and the conversations it gives a match to. */
  const readArrivals = Effect.fnUntraced(function* (
    grown: readonly Readonly<{ mailbox: InboundAddress; answer: InboxMark }>[],
  ) {
    const fresh = yield* askWatched(
      grown.map(({ mailbox }) => mailbox),
      mailbox => {
        const lastUid = reached.get(mailbox.address) ?? 0;
        return mail.use(mailbox, 'imap.fetch', run => run(arrivalsTask(lastUid)));
      },
    );
    for (const { mailbox, answer: summaries } of fresh) {
      const { address } = mailbox;
      const look = grown.find(candidate => candidate.mailbox.address === address);
      reached.set(address, Math.max(look?.answer.lastUid ?? 0, ...summaries.map(({ uid }) => uid)));
      arrived.set(address, [...(arrived.get(address) ?? []), ...summaries]);
    }
    return yield* matching(
      new Map(
        fresh.map(({ mailbox, answer: summaries }) => [
          mailbox.address,
          new Set(summaries.map(({ uid }) => uid)),
        ]),
      ),
    );
  });

  /**
   * Idles until the first inbox changes, or one whose connection dropped, which the next look opens
   * again; one that drops twice running is given up as failed.
   */
  const idleUntilChange = Effect.fnUntraced(function* (idling: readonly InboundAddress[]) {
    const startedAt = yield* Clock.currentTimeMillis;
    yield* Effect.raceAll(
      idling.map(mailbox =>
        mail.idleInbox(mailbox).pipe(
          Effect.tap(() => Effect.sync(() => dropped.delete(mailbox.address))),
          Effect.catchTag('MailServerError', error =>
            Effect.sync(() => {
              if (dropped.has(mailbox.address)) failed.set(mailbox.address, error);
              dropped.add(mailbox.address);
            }),
          ),
        ),
      ),
    );
    const elapsedMs = (yield* Clock.currentTimeMillis) - startedAt;
    if (elapsedMs < MIN_ROUND_MS) yield* Effect.sleep(MIN_ROUND_MS - elapsedMs);
  });

  const round = Effect.gen(function* () {
    const looks = yield* askWatched(watching(), mailbox =>
      mail.use(mailbox, 'imap.sync', run => run(lookTask)),
    );
    if (watching().length === 0) {
      const [firstFailure] = failed.values();
      if (firstFailure !== undefined) return yield* firstFailure;
    }
    const grown = looks.filter(({ mailbox: { address }, answer: mark }) => {
      const start = starts.get(address);
      // The first look marks where new starts; a renumbered inbox starts again from where it is.
      if (start === undefined || start.uidValidity !== mark.uidValidity) {
        starts.set(address, mark);
        reached.set(address, mark.lastUid);
        arrived.delete(address);
        return false;
      }
      return mark.lastUid > (reached.get(address) ?? mark.lastUid);
    });
    if (grown.length > 0) {
      const matches = yield* readArrivals(grown);
      // More may have landed while that was read: the next round looks again before it idles.
      return matches.length > 0 ? Option.some(matches) : Option.none<readonly ThreadState[]>();
    }
    yield* idleUntilChange(looks.map(({ mailbox }) => mailbox));
    return Option.none<readonly ThreadState[]>();
  });

  // The deadline bounds every command, not only the IDLE: a body search can outlast it by minutes.
  const matches = yield* round.pipe(
    Effect.repeat({ until: Option.isSome }),
    // Ended early (the deadline, Ctrl-C), an inbox may be idling on a connection that went silent,
    // whose DONE and LOGOUT would wait out a minute's quiet limit: every one is ended unasked.
    Effect.onInterrupt(() => Effect.forEach(mailboxes, mail.abandon, { discard: true })),
    Effect.timeoutOrElse({
      duration: Math.max(0, deadline - (yield* Clock.currentTimeMillis)),
      orElse: () =>
        Effect.fail(new WaitTimedOut({ message: 'No new mail arrived before --wait elapsed' })),
    }),
  );

  const syncedAt = yield* mail.syncedAt(mailboxes);
  yield* mail.rememberFound(arrivedSummaries());
  // The cache does not hold what arrived: the next read syncs where it landed.
  yield* Effect.forEach(
    mailboxes.filter(({ address }) => (arrived.get(address) ?? []).length > 0),
    mail.markStale,
    { discard: true },
  );
  return {
    arrived: Option.getOrElse(matches, (): readonly ThreadState[] => []),
    failed: [...failed.values()],
    syncedAt,
  };
});
