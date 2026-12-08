import * as NodeServices from '@effect/platform-node/NodeServices';
import { assert, describe, expect, layer } from '@effect/vitest';
import { type FeedbackFragmentPayload, parseFeedbackFragment } from '@internal/feedback';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as TestClock from 'effect/testing/TestClock';
import { makeComposeWorld } from './compose/compose-world.ts';
import { makeFakeImapServer } from './mail/fake-imap-server.ts';
import {
  ADDRESS,
  IMAP_HOST,
  inbound,
  mail,
  makeMailWorld,
  SECOND,
  SECOND_HOST,
} from './mail/mail-world.ts';
import { CLI_VERSION } from './report-url.ts';
import { DEFAULT_API_URL } from './settings.ts';
import { API, failureOf, runCli } from './test-world.ts';

// A `reportUrl` exists only for a failure worth reporting, against YOZZ's own API, and its
// fragment carries the step, the server and a scrubbed reply: never an address, a login or a
// recipient.

/** The test Worker answering as api.yozz.app, as a CLI logged in to YOZZ itself sees it. */
const asYozzApi =
  (fetch: typeof globalThis.fetch): typeof globalThis.fetch =>
  (input, init) =>
    fetch(input.toString().replace(DEFAULT_API_URL, API), init);
const YOZZ_API_ENV = { YOZZ_API_URL: DEFAULT_API_URL };

const fragmentOf = (reportUrl: unknown): FeedbackFragmentPayload => {
  if (typeof reportUrl !== 'string') throw new Error(`No reportUrl: ${String(reportUrl)}`);
  const url = new URL(reportUrl);
  expect(`${url.origin}${url.pathname}`).toBe('https://feedback.fishball.app/yozz');
  const fragment = parseFeedbackFragment(url.hash);
  if (fragment === null) throw new Error(`Unreadable fragment: ${url.hash}`);
  return fragment;
};

/** What no link may carry, in any case or spelling the reply used. */
const PRIVATE = [ADDRESS, 'jason@', 'fishball.ltd', 'kate@example.com', 'secret'];
const expectNoPrivate = (text: string) =>
  expect(PRIVATE.filter(needle => text.toLowerCase().includes(needle.toLowerCase()))).toEqual([]);

layer(NodeServices.layer)(it => {
  describe('reportUrl on yozz send', () => {
    it.effect('a refused send carries scrubbed details of the submission, against YOZZ only', () =>
      Effect.gen(function* () {
        const { world, homes, smtp, servers, run } = yield* makeComposeWorld();
        smtp.answer = 'refuse';
        smtp.refusal =
          '550 5.7.1 <kate@example.com>: relaying denied for Jason@fishball.ltd at FISHBALL.LTD token dGhpc0lzQVNlY3JldFRva2Vu';
        const draftFor = Effect.fnUntraced(function* () {
          const { draft } = JSON.parse(
            (yield* run(['draft', '--from', ADDRESS, '--to', 'kate@example.com'])).stdout,
          );
          return draft.draftId as string;
        });

        const refused = yield* runCli(['send', yield* draftFor()], {
          fetch: asYozzApi(world.fetch),
          homes,
          servers,
          env: YOZZ_API_ENV,
        });

        assert.isTrue(Exit.isFailure(refused.exit));
        const error = failureOf(refused.stderr) as { code: string; reportUrl?: string };
        expect(error.code).toBe('SendRefused');
        const fragment = fragmentOf(error.reportUrl);
        expect(fragment).toMatchObject({
          kind: 'bug',
          platform: 'cli',
          appVersion: CLI_VERSION,
          screen: '/cli/send',
          environment: 'production',
        });
        expect(fragment.message).toBe(
          [
            'Technical details:',
            'client: cli',
            `version: ${CLI_VERSION}`,
            'operation: smtp.submit',
            `server: smtp.${IMAP_HOST}:465`,
            'kind: smtp',
            'code: 550 5.7.1',
            'reply: [redacted]: relaying denied for [redacted] at [redacted] token [redacted]',
          ].join('\n'),
        );
        expectNoPrivate(error.reportUrl ?? '');
        expectNoPrivate(fragment.message ?? '');

        // A self-hosted CLI points nowhere at Fishball's feedback.
        const elsewhere = yield* run(['send', yield* draftFor()]);
        expect(failureOf(elsewhere.stderr)).toMatchObject({ code: 'SendRefused' });
        expect(failureOf(elsewhere.stderr)).not.toHaveProperty('reportUrl');
      }),
    );

    it.effect('a lost answer is SendUnconfirmed, linking what SMTP last said', () =>
      Effect.gen(function* () {
        const { world, homes, smtp, servers, run } = yield* makeComposeWorld();
        const { draft } = JSON.parse(
          (yield* run(['draft', '--from', ADDRESS, '--to', 'kate@example.com'])).stdout,
        );
        smtp.answer = 'drop';

        const lost = yield* runCli(['send', draft.draftId], {
          fetch: asYozzApi(world.fetch),
          homes,
          servers,
          env: YOZZ_API_ENV,
        });

        const error = failureOf(lost.stderr) as { code: string; reportUrl?: string };
        expect(error.code).toBe('SendUnconfirmed');
        expect(fragmentOf(error.reportUrl).message).toContain(
          'operation: smtp.submit\nserver: smtp.imap.fishball.test:465\nkind: smtp\ncode: unconfirmed',
        );

        // Asked again, nothing failed in this run: the person settles it, with nothing to report.
        const again = yield* runCli(['send', draft.draftId], {
          fetch: asYozzApi(world.fetch),
          homes,
          servers,
          env: YOZZ_API_ENV,
        });
        expect(failureOf(again.stderr)).toMatchObject({ code: 'SendUnconfirmed' });
        expect(failureOf(again.stderr)).not.toHaveProperty('reportUrl');
      }),
    );

    it.effect('a Sent copy that did not land says why, and links it', () =>
      Effect.gen(function* () {
        const { world, homes, servers, run } = yield* makeComposeWorld();
        const { draft } = JSON.parse(
          (yield* run(['draft', '--from', ADDRESS, '--to', 'kate@example.com'])).stdout,
        );
        const dropping = makeFakeImapServer({
          username: ADDRESS,
          password: 'secret',
          quirks: { dropsOn: command => command.startsWith('APPEND') },
        });

        const { exit, stdout, stderr } = yield* runCli(['send', draft.draftId], {
          fetch: asYozzApi(world.fetch),
          homes,
          servers: { ...servers, [IMAP_HOST]: dropping },
          env: YOZZ_API_ENV,
        });

        assert.isTrue(Exit.isSuccess(exit), stderr);
        const sent = JSON.parse(stdout);
        expect(sent).toMatchObject({
          sent: true,
          sentCopy: 'pending',
          sentCopyError: `${IMAP_HOST}: closed`,
        });
        expect(fragmentOf(sent.reportUrl).message).toContain(
          `operation: imap.append\nserver: ${IMAP_HOST}:993\nfolder: sent\nkind: imap\ncode: closed`,
        );
        expectNoPrivate(sent.reportUrl);
      }),
    );
  });

  describe('reportUrl on yozz list', () => {
    it.effect(
      'puts one link on the answer for a failed sync, and none for a refused password',
      () =>
        Effect.gen(function* () {
          const { world, homes, server, servers, addSecond, expireSecond } = yield* makeMailWorld();
          const list = (extra: object = {}) =>
            runCli(['list', '--sync'], {
              fetch: asYozzApi(world.fetch),
              homes,
              servers,
              env: YOZZ_API_ENV,
              ...extra,
            });
          yield* addSecond();
          server.deliver('INBOX', mail(1));
          yield* list();

          // The second address's password expires: the person's to fix, so nothing to report.
          yield* expireSecond();
          yield* TestClock.adjust('3 minutes');
          const expired = yield* list();
          assert.isTrue(Exit.isSuccess(expired.exit), expired.stderr);
          const expiredOut = JSON.parse(expired.stdout);
          expect(expiredOut.failed).toHaveLength(1);
          expect(expiredOut).not.toHaveProperty('reportUrl');

          // Its password is fixed, and the first address's server drops the connection as it opens a
          // folder.
          yield* world.putAddress(inbound(SECOND, SECOND_HOST), 3);
          const dropping = makeFakeImapServer({
            username: ADDRESS,
            password: 'secret',
            quirks: { dropsOn: command => command.startsWith('SELECT') },
          });
          yield* TestClock.adjust('3 minutes');
          const dropped = yield* list({ servers: { ...servers, [IMAP_HOST]: dropping } });
          const out = JSON.parse(dropped.stdout);
          assert.isTrue(Exit.isSuccess(dropped.exit), dropped.stderr);
          expect(out.failed.map(({ address }: { address: string }) => address)).toEqual([ADDRESS]);
          // One link for the answer, none on the rows.
          expect(out.failed.every((row: object) => !('reportUrl' in row))).toBe(true);
          const fragment = fragmentOf(out.reportUrl);
          expect(fragment.screen).toBe('/cli/list');
          expect(fragment.message).toContain(
            `operation: imap.sync\nserver: ${IMAP_HOST}:993\nkind: imap\ncode: closed`,
          );
          expectNoPrivate(out.reportUrl);
        }),
    );
  });
});
