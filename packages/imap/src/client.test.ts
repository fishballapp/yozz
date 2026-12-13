import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ByteDuplex } from '@yozz.app/tls';
import { describe, expect, it } from 'vitest';
import { bytesToBase64, stringToBytes } from './bytes.ts';
import { copiedUid, createImapClient } from './client.ts';
import { buildSaslPlainBytes } from './commands.ts';
import type { ImapUntagged } from './response.ts';

type MemoryDuplexPair = {
  readonly client: ByteDuplex;
  readonly server: ByteDuplex;
  readonly close: () => void;
};

type QueueEntry = { readonly kind: 'chunk'; readonly chunk: Uint8Array } | { readonly kind: 'eof' };

const createTestDuplexPair = (): MemoryDuplexPair => {
  const clientQueue: QueueEntry[] = [];
  let clientPendingRead: ((entry: QueueEntry) => void) | null = null;

  const serverQueue: QueueEntry[] = [];
  let serverPendingRead: ((entry: QueueEntry) => void) | null = null;

  const clientDuplex: ByteDuplex = {
    read: async () => {
      const entry = clientQueue.shift();
      if (entry !== undefined) return entry.kind === 'chunk' ? entry.chunk : null;
      const next = await new Promise<QueueEntry>(r => {
        clientPendingRead = r;
      });
      return next.kind === 'chunk' ? next.chunk : null;
    },
    write: async bytes => {
      const entry: QueueEntry = { kind: 'chunk', chunk: new Uint8Array(bytes) };
      if (serverPendingRead !== null) {
        const resolve = serverPendingRead;
        serverPendingRead = null;
        resolve(entry);
      } else {
        serverQueue.push(entry);
      }
    },
  };

  const serverDuplex: ByteDuplex = {
    read: async () => {
      const entry = serverQueue.shift();
      if (entry !== undefined) return entry.kind === 'chunk' ? entry.chunk : null;
      const next = await new Promise<QueueEntry>(r => {
        serverPendingRead = r;
      });
      return next.kind === 'chunk' ? next.chunk : null;
    },
    write: async bytes => {
      const entry: QueueEntry = { kind: 'chunk', chunk: new Uint8Array(bytes) };
      if (clientPendingRead !== null) {
        const resolve = clientPendingRead;
        clientPendingRead = null;
        resolve(entry);
      } else {
        clientQueue.push(entry);
      }
    },
  };

  const close = (): void => {
    const eof: QueueEntry = { kind: 'eof' };
    if (clientPendingRead !== null) {
      const r = clientPendingRead;
      clientPendingRead = null;
      r(eof);
    } else {
      clientQueue.push(eof);
    }
    if (serverPendingRead !== null) {
      const r = serverPendingRead;
      serverPendingRead = null;
      r(eof);
    } else {
      serverQueue.push(eof);
    }
  };

  return { client: clientDuplex, server: serverDuplex, close };
};

type TranscriptStep =
  | { readonly kind: 'send'; readonly raw: string }
  | { readonly kind: 'recv'; readonly raw: string };

const parseTranscript = (filename: string): TranscriptStep[] => {
  const filePath = resolve(__dirname, '../transcripts', filename);
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split('\n');
  const steps: TranscriptStep[] = [];

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i];
    if (rawLine === undefined) {
      i++;
      continue;
    }
    const line = rawLine.trimEnd();
    if (line.length === 0) {
      i++;
      continue;
    }

    if (line.startsWith('S: ') || line.startsWith('C: ')) {
      const isSend = line.startsWith('S: ');
      let raw = line.slice(3);
      i++;
      const literalContinuationLines: string[] = [];
      while (i < lines.length) {
        const nextLine = lines[i];
        if (nextLine === undefined) break;
        if (nextLine.startsWith('S: ') || nextLine.startsWith('C: ')) break;
        if (nextLine.trim().length === 0 && i === lines.length - 1) {
          i++;
          break;
        }
        literalContinuationLines.push(nextLine);
        i++;
      }
      if (literalContinuationLines.length > 0) {
        raw += `\r\n${literalContinuationLines.join('\n')}`;
      }
      steps.push({ kind: isSend ? 'send' : 'recv', raw: `${raw}\r\n` });
    } else {
      i++;
    }
  }

  return steps;
};

const runTranscriptSession = async (
  steps: readonly TranscriptStep[],
  runClient: (client: ReturnType<typeof createImapClient>) => Promise<void>,
  options?: { readonly onUntagged?: (untagged: ImapUntagged) => void },
): Promise<void> => {
  const pair = createTestDuplexPair();
  const client = createImapClient(pair.client, options);

  const serverPromise = (async () => {
    let clientBuffer = new Uint8Array(0);

    for (const step of steps) {
      if (step.kind === 'send') {
        await pair.server.write(stringToBytes(step.raw));
      } else if (step.kind === 'recv') {
        const decoder = new TextDecoder('utf-8');
        while (!decoder.decode(clientBuffer).includes('\r\n')) {
          const chunk = await pair.server.read();
          if (chunk === null) break;
          const merged = new Uint8Array(clientBuffer.length + chunk.length);
          merged.set(clientBuffer, 0);
          merged.set(chunk, clientBuffer.length);
          clientBuffer = merged;
        }

        const decoded = decoder.decode(clientBuffer);
        const crlfIndex = decoded.indexOf('\r\n');
        if (crlfIndex === -1) {
          throw new Error(`EOF before expected client command: ${JSON.stringify(step.raw)}`);
        }
        const receivedLine = decoded.slice(0, crlfIndex + 2);
        const lineByteLen = stringToBytes(receivedLine).length;
        clientBuffer = clientBuffer.slice(lineByteLen);

        const normReceived = receivedLine.replace(/^A\d{4}/, 'TAG');
        const normExpected = step.raw.replace(/^A\d{4}/, 'TAG');
        expect(normReceived).toBe(normExpected);
      }
    }
  })();

  await runClient(client);
  await serverPromise;
  pair.close();
};

describe('IMAP Client transcripts and state machine', () => {
  it('APPENDs as a synchronising literal and reports where the message landed', async () => {
    const steps = parseTranscript('append-literal.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.append('Sent', stringToBytes('Subject: hi'), ['\\Seen']);
      expect(res).toEqual({ ok: true, value: { uidValidity: 1, uid: 42 } });
    });
  });

  it('reports no locator when the server issues no APPENDUID', async () => {
    const steps = parseTranscript('append-no-uidplus.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.append('Drafts', stringToBytes('Subject: hi'), ['\\Draft']);
      expect(res).toEqual({ ok: true, value: null });
    });
  });

  it('refuses UID EXPUNGE without UIDPLUS rather than erasing more than it was asked', async () => {
    const steps = parseTranscript('append-no-uidplus.txt');
    await runTranscriptSession(steps, async client => {
      await client.append('Drafts', stringToBytes('Subject: hi'), ['\\Draft']);
      const res = await client.uidExpunge('42');
      expect(res).toEqual({
        ok: false,
        reason: { kind: 'no', text: 'UID EXPUNGE needs UIDPLUS, which this server lacks' },
      });
    });
  });

  it('finds a message by a header, which is what makes an APPEND retry safe', async () => {
    const steps = parseTranscript('uid-search-header.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.uidSearch({
        key: 'HEADER',
        header: 'Message-ID',
        value: '<draft-7@x.co>',
      });
      expect(res).toEqual({ ok: true, value: [31, 33] });
    });
  });

  it('searches a key or several at once, as a UTF-8 literal when a value is not plain ASCII', async () => {
    const steps = parseTranscript('uid-search.txt');
    await runTranscriptSession(steps, async client => {
      const reply = { key: 'HEADER', header: 'Reply-To' } as const;
      const found = async (criterion: Parameters<typeof client.uidSearch>[0]) => {
        const res = await client.uidSearch(criterion);
        return res.ok ? res.value : res.reason;
      };
      expect(await found({ key: 'SUBJECT', value: 'invoice 4821' })).toEqual([3, 12]);
      expect(await found({ key: 'CC', value: 'a "b"' })).toEqual([]);
      expect(await found({ key: 'BCC', value: 'ann@example.com' })).toEqual([7]);
      expect(await found({ key: 'TEXT', value: 'Grüße' })).toEqual([9]);
      expect(await found({ ...reply, value: 'ann@example.com' })).toEqual([4]);
      expect(await found({ ...reply, value: 'Grüße' })).toEqual([5]);
      expect(await found({ key: 'UNSEEN' })).toEqual([1, 2]);
      expect(await found({ key: 'FLAGGED' })).toEqual([2]);
      expect(await found({ key: 'SINCE', date: Temporal.PlainDate.from('2026-02-01') })).toEqual([
        8,
      ]);
      expect(await found({ key: 'BEFORE', date: Temporal.PlainDate.from('2026-10-28') })).toEqual([
        6,
      ]);
      expect(
        await found([
          { key: 'UNSEEN' },
          { key: 'SINCE', date: Temporal.PlainDate.from('2026-02-01') },
          { key: 'FROM', value: 'stripe' },
        ]),
      ).toEqual([8]);
      expect(
        await found([
          { key: 'FLAGGED' },
          { key: 'SUBJECT', value: 'Grüße' },
          { key: 'TO', value: 'ann@example.com' },
        ]),
      ).toEqual([2, 9]);
    });
  });

  it('reads attachment names, and an unsolicited flags FETCH does not wipe them', async () => {
    const steps = parseTranscript('fetch-attachment-names.txt');
    await runTranscriptSession(steps, async client => {
      expect(await client.fetchAttachmentNames('7:8')).toEqual({
        ok: true,
        value: [
          { uid: 7, attachmentNames: ['invoice.pdf'] },
          { uid: 8, attachmentNames: [] },
        ],
      });
    });
  });

  it('UID MOVEs messages into another mailbox', async () => {
    const steps = parseTranscript('move.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.move('10,11', 'Archive');
      // No UIDPLUS, so nothing says where the messages went.
      expect(res).toEqual({ ok: true, value: null });
    });
  });

  it('UID MOVEs on an IMAP4rev2 server that does not spell out MOVE', async () => {
    const steps = parseTranscript('move-rev2.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.move('5', 'Archive');
      expect(res.ok).toBe(true);
    });
  });

  it('reads the COPYUID a MOVE answers in an untagged OK before its EXPUNGEs', async () => {
    const steps = parseTranscript('move-copyuid-untagged.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.move('10,11', 'Archive');
      if (!res.ok || res.value === null) throw new Error('expected a COPYUID');
      expect(res.value.uidValidity).toBe(1412345);
      expect([copiedUid(res.value, 10), copiedUid(res.value, 11)]).toEqual([500, 501]);
    });
  });

  it('reads the COPYUID a MOVE answers on its tagged OK, pairing uids in the order given', async () => {
    const steps = parseTranscript('move-copyuid-tagged.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.move('10,11', 'Archive');
      if (!res.ok || res.value === null) throw new Error('expected a COPYUID');
      expect(res.value.uidValidity).toBe(77);
      expect([copiedUid(res.value, 10), copiedUid(res.value, 11)]).toEqual([201, 200]);
    });
  });

  it('move refuses without the MOVE capability and sends nothing', async () => {
    const pair = createTestDuplexPair();
    let clientWrites = 0;
    const countingClient: ByteDuplex = {
      read: pair.client.read,
      write: async bytes => {
        clientWrites += 1;
        await pair.client.write(bytes);
      },
    };
    const client = createImapClient(countingClient);
    await pair.server.write(stringToBytes('* OK [CAPABILITY IMAP4rev1] Server ready.\r\n'));
    await client.greeting();

    const res = await client.move('1', 'Archive');
    expect(res).toEqual({
      ok: false,
      reason: { kind: 'no', text: 'MOVE is not supported by this server' },
    });
    expect(clientWrites).toBe(0);
    pair.close();
  });

  it('CREATEs a mailbox', async () => {
    const steps = parseTranscript('create.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.create('Archive');
      expect(res.ok).toBe(true);
    });
  });

  it('handles greeting-with-capability then AUTHENTICATE PLAIN with SASL-IR', async () => {
    const steps = parseTranscript('auth-sasl-ir.txt');
    await runTranscriptSession(steps, async client => {
      const greeting = await client.greeting();
      expect(greeting.ok).toBe(true);
      if (greeting.ok) {
        expect(greeting.value.capabilities).toContain('SASL-IR');
        expect(greeting.value.capabilities).toContain('AUTH=PLAIN');
      }

      const auth = await client.authenticate('user@example.com', 'secretpassword');
      expect(auth.ok).toBe(true);
    });
  });

  it('handles greeting-without-capability then CAPABILITY and two-step AUTHENTICATE PLAIN', async () => {
    const steps = parseTranscript('auth-plain-twostep.txt');
    await runTranscriptSession(steps, async client => {
      const greeting = await client.greeting();
      expect(greeting.ok).toBe(true);
      if (greeting.ok) {
        expect(greeting.value.capabilities).toBeNull();
      }

      const caps = await client.capability();
      expect(caps.ok).toBe(true);
      if (caps.ok) {
        expect(caps.value).toContain('AUTH=PLAIN');
      }

      const auth = await client.authenticate('user@example.com', 'secretpassword');
      expect(auth.ok).toBe(true);
    });
  });

  it('handles LOGIN fallback when AUTH=PLAIN is absent', async () => {
    const steps = parseTranscript('auth-login-fallback.txt');
    await runTranscriptSession(steps, async client => {
      const auth = await client.authenticate('user@example.com', 'secretpassword');
      expect(auth.ok).toBe(true);
    });
  });

  it('handles LIST with a literal mailbox name', async () => {
    const steps = parseTranscript('list-literal.txt');
    await runTranscriptSession(steps, async client => {
      const mailboxes = await client.list('', '*');
      expect(mailboxes.ok).toBe(true);
      if (mailboxes.ok) {
        expect(mailboxes.value).toHaveLength(3);
        expect(mailboxes.value[0]?.name).toBe('INBOX');
        expect(mailboxes.value[1]?.name).toBe('Archive/01');
        expect(mailboxes.value[2]?.name).toBe('Sent');
      }
    });
  });

  it('handles SELECT INBOX with PERMANENTFLAGS and UIDNEXT', async () => {
    const steps = parseTranscript('select-permanentflags.txt');
    await runTranscriptSession(steps, async client => {
      const select = await client.select('INBOX');
      expect(select.ok).toBe(true);
      if (select.ok) {
        expect(select.value.exists).toBe(15);
        expect(select.value.permanentFlags).toContain('\\*');
        expect(select.value.uidValidity).toBe(1692800000);
        expect(select.value.uidNext).toBe(1050);
        expect(select.value.readOnly).toBe(false);
      }
    });
  });

  it('carries References and X-GM-THRID in a summary, and refreshes flags alone', async () => {
    const steps = parseTranscript('fetch-gmail-references.txt');
    await runTranscriptSession(steps, async client => {
      await client.greeting();
      const fetchRes = await client.fetchSummaries('200:201');
      expect(fetchRes.ok).toBe(true);
      if (fetchRes.ok) {
        expect(fetchRes.value[0]?.gmailThreadId).toBe('1834682380345891234');
        expect(fetchRes.value[0]?.references).toEqual(['<root@example.com>', '<mid@example.com>']);
        expect(fetchRes.value[0]?.envelope?.inReplyTo).toBe('<mid@example.com>');
        expect(fetchRes.value[1]?.gmailThreadId).toBe('99');
        expect(fetchRes.value[1]?.references).toEqual([]);
      }
      const flagsRes = await client.fetchFlags('200:201');
      expect(flagsRes.ok).toBe(true);
      if (flagsRes.ok) {
        expect(flagsRes.value).toEqual([
          { uid: 200, flags: ['\\Seen', '\\Flagged'] },
          { uid: 201, flags: [] },
        ]);
      }
    });
  });

  it('fetches a window by sequence number, and every summary carries its seq beside its uid', async () => {
    const steps = parseTranscript('fetch-by-seq.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.fetchSummariesBySeq('1:3');
      expect(res.ok).toBe(true);
      if (res.ok) {
        // The uids are sparse (deletions), which is the whole reason the window is by sequence.
        expect(res.value.map(s => [s.seq, s.uid])).toEqual([
          [1, 100],
          [2, 104],
          [3, 109],
        ]);
        expect(res.value[0]?.envelope?.subject).toBe('Oldest');
      }
    });
  });

  it('delivers untagged * 7 EXISTS arriving mid-command to onUntagged and command result', async () => {
    const steps = parseTranscript('fetch-with-exists.txt');
    const receivedUntagged: ImapUntagged[] = [];

    await runTranscriptSession(
      steps,
      async client => {
        const fetchRes = await client.fetchSummaries('100:101');
        expect(fetchRes.ok).toBe(true);
        if (fetchRes.ok) {
          expect(fetchRes.value).toHaveLength(2);
          expect(fetchRes.value[0]?.uid).toBe(100);
          expect(fetchRes.value[0]?.envelope?.subject).toBe('Weekly Team Notes');
          expect(fetchRes.value[1]?.uid).toBe(101);
          expect(fetchRes.value[1]?.envelope?.subject).toBe('東京の大会記録');
        }

        const existsUntagged = receivedUntagged.find(u => u.kind === 'exists');
        expect(existsUntagged).toEqual({ kind: 'exists', count: 7 });
      },
      {
        onUntagged: untagged => {
          receivedUntagged.push(untagged);
        },
      },
    );
  });

  it('returns typed failure on NO reply', async () => {
    const steps = parseTranscript('reply-no.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.select('NonExistentMailbox');
      expect(res).toEqual({
        ok: false,
        reason: {
          kind: 'no',
          text: 'Mailbox does not exist.',
          code: { kind: 'other', code: 'NONEXISTENT', args: [] },
        },
      });
    });
  });

  it('returns kind: bye on mid-command BYE', async () => {
    const steps = parseTranscript('midcommand-bye.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.noop();
      expect(res).toEqual({
        ok: false,
        reason: { kind: 'bye', text: 'Server shutting down for scheduled maintenance.' },
      });
    });
  });

  it('accepts the expected BYE followed by tagged OK during logout', async () => {
    const steps = parseTranscript('logout.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.logout();
      expect(res).toEqual({ ok: true, value: undefined });
    });
  });

  it('preserves the BYE reason when a server closes before tagged logout completion', async () => {
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);
    const server = (async () => {
      await pair.server.write(stringToBytes('* OK [CAPABILITY IMAP4rev1] Server ready.\r\n'));
      const command = await pair.server.read();
      expect(command === null ? null : new TextDecoder().decode(command)).toBe('A0001 LOGOUT\r\n');
      await pair.server.write(stringToBytes('* BYE Server closing now.\r\n'));
      pair.close();
    })();

    await expect(client.logout()).resolves.toEqual({
      ok: false,
      reason: { kind: 'bye', text: 'Server closing now.' },
    });
    await server;
  });

  it.each([
    {
      reply: 'A0001 NO [TRYCREATE] Mailbox does not exist\r\n',
      reason: {
        kind: 'no',
        text: 'Mailbox does not exist',
        code: { kind: 'other', code: 'TRYCREATE', args: [] },
      },
    },
    {
      reply: 'A0001 NO [OVERQUOTA] Quota exceeded\r\n',
      reason: {
        kind: 'no',
        text: 'Quota exceeded',
        code: { kind: 'other', code: 'OVERQUOTA', args: [] },
      },
    },
    {
      reply: '* BYE [ALERT] Server going down\r\n',
      reason: { kind: 'bye', text: 'Server going down', code: { kind: 'alert' } },
    },
  ])('keeps the response code on a failure: $reply', async ({ reply, reason }) => {
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);
    const server = (async () => {
      await pair.server.write(stringToBytes('* OK [CAPABILITY IMAP4rev1] Server ready.\r\n'));
      const command = await pair.server.read();
      expect(command === null ? null : new TextDecoder().decode(command)).toBe('A0001 NOOP\r\n');
      await pair.server.write(stringToBytes(reply));
    })();

    await expect(client.noop()).resolves.toEqual({ ok: false, reason });
    await server;
    pair.close();
  });

  it('serialises concurrently requested commands', async () => {
    const steps = parseTranscript('concurrent-noop.txt');
    await runTranscriptSession(steps, async client => {
      const results = await Promise.all([client.noop(), client.noop()]);
      expect(results).toEqual([
        { ok: true, value: undefined },
        { ok: true, value: undefined },
      ]);
    });
  });

  it('returns kind: closed on transport EOF', async () => {
    const steps = parseTranscript('eof.txt');
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);

    await pair.server.write(stringToBytes(steps[0]?.raw ?? ''));
    const greeting = await client.greeting();
    expect(greeting.ok).toBe(true);

    pair.close();

    const noopRes = await client.noop();
    expect(noopRes.ok).toBe(false);
    if (!noopRes.ok) {
      expect(noopRes.reason.kind).toBe('closed');
    }
  });

  it('returns kind: protocol on malformed line and subsequent calls return closed', async () => {
    const steps = parseTranscript('malformed-protocol.txt');
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);

    await pair.server.write(stringToBytes(steps[0]?.raw ?? ''));
    await client.greeting();

    const serverPromise = (async () => {
      await pair.server.read();
      // RFC 9051 requires CRLF line endings.
      await pair.server.write(stringToBytes('* BARE LF\n'));
    })();

    const noopRes = await client.noop();
    expect(noopRes.ok).toBe(false);
    if (!noopRes.ok) {
      expect(noopRes.reason.kind).toBe('protocol');
    }

    const laterRes = await client.noop();
    expect(laterRes.ok).toBe(false);
    if (!laterRes.ok) {
      expect(laterRes.reason.kind).toBe('closed');
    }

    await serverPromise;
    pair.close();
  });

  it('handles fetchRaw returning exact message bytes including bare LF, closing parenthesis and asterisks', async () => {
    const steps = parseTranscript('fetch-raw-literal.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.fetchRaw(42);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.value).toEqual(stringToBytes('a\n)\n*\nb'));
      }
    });
  });

  it('fetches many messages whole in one command, by uid, skipping a FETCH with no body', async () => {
    const steps = parseTranscript('fetch-raw-many.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.fetchRawMessages('42,57:58');
      expect(res).toEqual({
        ok: true,
        value: [
          { uid: 42, bytes: stringToBytes('a\n)\n*\nb') },
          { uid: 57, bytes: stringToBytes('hello') },
        ],
      });
    });
  });

  it('fetchRaw ignores wrong UID, sub-sections and partial BODY[]<origin> responses', async () => {
    const respondWith = async (untaggedLines: string, requestedUid: number) => {
      const pair = createTestDuplexPair();
      const client = createImapClient(pair.client);
      await pair.server.write(stringToBytes('* OK Ready\r\n'));
      await client.greeting();
      const serverPromise = (async () => {
        await pair.server.read();
        await pair.server.write(stringToBytes(`${untaggedLines}A0001 OK FETCH done\r\n`));
      })();
      const result = await client.fetchRaw(requestedUid);
      await serverPromise;
      pair.close();
      return result;
    };

    const withDecoys = [
      '* 1 FETCH (UID 99 BODY[] {5}\r\nwrong)\r\n',
      '* 2 FETCH (BODY[] {6}\r\nnouid!)\r\n',
      '* 3 FETCH (UID 42 BODY[HEADER] {6}\r\nFrom:a)\r\n',
      '* 4 FETCH (UID 42 BODY[]<0> {4}\r\npart)\r\n',
      '* 5 FETCH (UID 42 BODY[]<0.4> {4}\r\npart)\r\n',
      '* 6 FETCH (UID 42 BODY[] {5}\r\nexact)\r\n',
    ].join('');
    expect(await respondWith(withDecoys, 42)).toEqual({
      ok: true,
      value: stringToBytes('exact'),
    });

    const onlyPartial = '* 4 FETCH (UID 42 BODY[]<0> {4}\r\npart)\r\n';
    expect(await respondWith(onlyPartial, 42)).toEqual({
      ok: false,
      reason: { kind: 'no', text: 'Raw message body not found' },
    });

    const onlyWrongUid = '* 1 FETCH (UID 99 BODY[] {5}\r\nwrong)\r\n';
    expect(await respondWith(onlyWrongUid, 42)).toEqual({
      ok: false,
      reason: { kind: 'no', text: 'Raw message body not found' },
    });

    const onlyHeader = '* 3 FETCH (UID 42 BODY[HEADER] {6}\r\nFrom:a)\r\n';
    expect(await respondWith(onlyHeader, 42)).toEqual({
      ok: false,
      reason: { kind: 'no', text: 'Raw message body not found' },
    });

    const malformedOrigin = '* 7 FETCH (UID 42 BODY[]<bad> {5}\r\nhello)\r\n';
    expect(await respondWith(malformedOrigin, 42)).toEqual({
      ok: false,
      reason: { kind: 'no', text: 'Raw message body not found' },
    });

    // Quoted BODY[] preserves raw wire octets without double-UTF-8-encoding.
    const pair = createTestDuplexPair();
    const quotedClient = createImapClient(pair.client);
    await pair.server.write(stringToBytes('* OK Ready\r\n'));
    await quotedClient.greeting();
    const quotedBytes = new Uint8Array([0x68, 0x69, 0xc3, 0xa9, 0xff]);
    const head = stringToBytes('* 1 FETCH (UID 42 BODY[] "');
    const tail = stringToBytes('")\r\nA0001 OK FETCH done\r\n');
    const frame = new Uint8Array(head.length + quotedBytes.length + tail.length);
    frame.set(head);
    frame.set(quotedBytes, head.length);
    frame.set(tail, head.length + quotedBytes.length);
    const serverPromise = (async () => {
      await pair.server.read();
      await pair.server.write(frame);
    })();
    expect(await quotedClient.fetchRaw(42)).toEqual({ ok: true, value: quotedBytes });
    await serverPromise;
    pair.close();
  });

  it('fetchRawMessages skips sub-sections and partial BODY[]<origin> responses', async () => {
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);
    await pair.server.write(stringToBytes('* OK Ready\r\n'));
    await client.greeting();
    const serverPromise = (async () => {
      await pair.server.read();
      await pair.server.write(
        stringToBytes(
          [
            '* 1 FETCH (UID 10 BODY[HEADER] {6}\r\nFrom:a)\r\n',
            '* 2 FETCH (UID 11 BODY[]<0> {4}\r\npart)\r\n',
            '* 3 FETCH (UID 12 BODY[] {5}\r\nwhole)\r\n',
            'A0001 OK FETCH done\r\n',
          ].join(''),
        ),
      );
    })();
    const result = await client.fetchRawMessages('10:12');
    await serverPromise;
    pair.close();
    expect(result).toEqual({
      ok: true,
      value: [{ uid: 12, bytes: stringToBytes('whole') }],
    });
  });

  it('handles LOGIN with non-ASCII password under LITERAL+ (one round trip)', async () => {
    const steps = parseTranscript('login-literal-plus.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.authenticate('user@example.com', 'péssword');
      expect(res.ok).toBe(true);
    });
  });

  it('handles LOGIN with non-ASCII password without LITERAL+ (continuation round trip)', async () => {
    const steps = parseTranscript('login-literal-continuation.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.authenticate('user@example.com', 'péssword');
      expect(res.ok).toBe(true);
    });
  });

  it('treats unexpected continuation + as protocol failure', async () => {
    const steps = parseTranscript('unexpected-continuation.txt');
    await runTranscriptSession(steps, async client => {
      const res = await client.noop();
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason.kind).toBe('protocol');
        if (res.reason.kind === 'protocol') {
          expect(res.reason.detail).toContain('Unexpected continuation');
        }
      }
    });
  });

  it('encodes SASL PLAIN in UTF-8 without btoa string errors', () => {
    const bytes = buildSaslPlainBytes('用户', 'pässwörd');
    const b64 = bytesToBase64(bytes);
    expect(b64).toBe('AOeUqOaItwBww6Rzc3fDtnJk');
  });

  it('reassembles a 5 MiB literal delivered in 4 KiB chunks into one FETCH body', async () => {
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);

    const FIVE_MIB = 5 * 1024 * 1024;
    const literalData = new Uint8Array(FIVE_MIB);
    for (let i = 0; i < FIVE_MIB; i++) {
      literalData[i] = i % 256;
    }

    const header = stringToBytes('* OK Server ready\r\n');
    await pair.server.write(header);
    const greet = await client.greeting();
    expect(greet.ok).toBe(true);

    const serverPromise = (async () => {
      await pair.server.read(); // FETCH

      const fetchHeader = stringToBytes(`* 1 FETCH (UID 100 BODY[] {${FIVE_MIB}}\r\n`);
      await pair.server.write(fetchHeader);

      const CHUNK_SIZE = 4096;
      for (let offset = 0; offset < FIVE_MIB; offset += CHUNK_SIZE) {
        const slice = literalData.subarray(offset, Math.min(offset + CHUNK_SIZE, FIVE_MIB));
        await pair.server.write(slice);
      }

      const fetchFooter = stringToBytes(')\r\nA0001 OK FETCH complete\r\n');
      await pair.server.write(fetchFooter);
    })();

    const rawRes = await client.fetchRaw(100);
    expect(rawRes.ok).toBe(true);
    if (rawRes.ok) {
      expect(rawRes.value.length).toBe(FIVE_MIB);
      expect(rawRes.value[0]).toBe(0);
      expect(rawRes.value[100]).toBe(100);
      expect(rawRes.value[FIVE_MIB - 1]).toBe((FIVE_MIB - 1) % 256);
    }

    await serverPromise;
    pair.close();
  });

  it('applies PERMANENTFLAGS, UIDVALIDITY, UIDNEXT from tagged SELECT completion', async () => {
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);

    await pair.server.write(stringToBytes('* OK Ready\r\n'));
    await client.greeting();

    const serverPromise = (async () => {
      await pair.server.read(); // SELECT
      await pair.server.write(
        stringToBytes(
          '* 20 EXISTS\r\n* FLAGS (\\Seen \\Answered)\r\n* OK [PERMANENTFLAGS (\\Seen \\* \\Draft)] Permanent flags\r\n* OK [UIDNEXT 789] Next UID\r\nA0001 OK [UIDVALIDITY 123456] Completed\r\n',
        ),
      );
    })();

    const selectRes = await client.select('INBOX');
    expect(selectRes.ok).toBe(true);
    if (selectRes.ok) {
      expect(selectRes.value.exists).toBe(20);
      expect(selectRes.value.permanentFlags).toEqual(['\\Seen', '\\*', '\\Draft']);
      expect(selectRes.value.uidValidity).toBe(123456);
      expect(selectRes.value.uidNext).toBe(789);
    }

    await serverPromise;
    pair.close();
  });

  it('returns protocol failure on tagged response with unmatched tag', async () => {
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);

    await pair.server.write(stringToBytes('* OK Ready\r\n'));
    await client.greeting();

    const serverPromise = (async () => {
      await pair.server.read(); // NOOP with tag A0001
      await pair.server.write(stringToBytes('A9999 OK Completed\r\n')); // Wrong tag!
    })();

    const noopRes = await client.noop();
    expect(noopRes.ok).toBe(false);
    if (!noopRes.ok) {
      expect(noopRes.reason.kind).toBe('protocol');
      if (noopRes.reason.kind === 'protocol') {
        expect(noopRes.reason.detail).toContain('unexpected tag');
      }
    }

    await serverPromise;
    pair.close();
  });

  it('refuses LOGIN without sending credentials when AUTH=PLAIN is absent and LOGINDISABLED is set', async () => {
    const pair = createTestDuplexPair();
    const clientWrites: string[] = [];
    const client = createImapClient({
      read: pair.client.read,
      write: async bytes => {
        clientWrites.push(new TextDecoder().decode(bytes));
        await pair.client.write(bytes);
      },
    });
    await pair.server.write(
      stringToBytes('* OK [CAPABILITY IMAP4rev1 LOGINDISABLED] Server ready.\r\n'),
    );

    const auth = await client.authenticate('user@example.com', 'secretpassword');
    expect(auth).toEqual({
      ok: false,
      reason: {
        kind: 'unsupported',
        detail: 'Server does not support AUTH=PLAIN and LOGIN is disabled',
      },
    });
    expect(clientWrites).toEqual([]);
    pair.close();
  });

  it('IDLE delivers untagged EXISTS/FETCH, and a queued NOOP runs only after done()', async () => {
    const steps = parseTranscript('idle-exists-done.txt');
    const receivedUntagged: ImapUntagged[] = [];
    const { promise: sawUntagged, resolve: releaseDone } = Promise.withResolvers<void>();

    await runTranscriptSession(
      steps,
      async client => {
        await client.greeting();
        expect(client.hasCapability('IDLE')).toBe(true);
        const idle = client.idle();
        const noopPromise = client.noop();
        await sawUntagged;
        const idleRes = await idle.done();
        expect(idleRes).toEqual({ ok: true, value: undefined });
        expect(await noopPromise).toEqual({ ok: true, value: undefined });
        expect(receivedUntagged).toEqual([
          { kind: 'exists', count: 5 },
          { kind: 'fetch', seq: 3, items: [{ kind: 'flags', flags: ['\\Seen'] }] },
        ]);
      },
      {
        onUntagged: untagged => {
          receivedUntagged.push(untagged);
          if (receivedUntagged.length >= 2) releaseDone();
        },
      },
    );
  });

  it('IDLE waits for the continuation response before writing DONE when done() is called early', async () => {
    const pair = createTestDuplexPair();
    const decoder = new TextDecoder();
    const events: string[] = [];
    const idleSent = Promise.withResolvers<void>();
    const client = createImapClient({
      read: pair.client.read,
      write: async bytes => {
        const text = decoder.decode(bytes);
        events.push(`C:${text}`);
        await pair.client.write(bytes);
        if (text === 'A0001 IDLE\r\n') idleSent.resolve();
      },
    });

    await pair.server.write(stringToBytes('* OK [CAPABILITY IMAP4rev1 IDLE] Server ready.\r\n'));
    await client.greeting();

    const idle = client.idle();
    await idleSent.promise;
    const donePromise = idle.done();

    // Flush microtasks; DONE must not have been written before '+' arrives.
    await Promise.resolve();
    expect(events).toEqual(['C:A0001 IDLE\r\n']);

    events.push('S:+ idling\r\n');
    await pair.server.write(stringToBytes('+ idling\r\n'));
    expect(decoder.decode((await pair.server.read()) ?? new Uint8Array())).toBe('A0001 IDLE\r\n');
    expect(decoder.decode((await pair.server.read()) ?? new Uint8Array())).toBe('DONE\r\n');

    await pair.server.write(stringToBytes('A0001 OK IDLE terminated\r\n'));
    expect(await donePromise).toEqual({ ok: true, value: undefined });
    expect(events).toEqual(['C:A0001 IDLE\r\n', 'S:+ idling\r\n', 'C:DONE\r\n']);
    pair.close();
  });

  it('IDLE BAD leaves the client usable for a following NOOP', async () => {
    const steps = parseTranscript('idle-unsupported.txt');
    await runTranscriptSession(steps, async client => {
      const idle = client.idle();
      const ended = await idle.ended;
      expect(ended.ok).toBe(false);
      if (!ended.ok) {
        expect(ended.reason).toEqual({ kind: 'bad', text: 'Unknown command' });
      }
      expect(await client.noop()).toEqual({ ok: true, value: undefined });
    });
  });

  it('IDLE BYE resolves ended with bye and closes the client', async () => {
    const steps = parseTranscript('idle-bye.txt');
    await runTranscriptSession(steps, async client => {
      const idle = client.idle();
      const ended = await idle.ended;
      expect(ended.ok).toBe(false);
      if (!ended.ok) {
        expect(ended.reason).toEqual({ kind: 'bye', text: 'Timeout' });
      }
      const later = await client.noop();
      expect(later.ok).toBe(false);
      if (!later.ok) expect(later.reason.kind).toBe('closed');
    });
  });
});

describe('copiedUid', () => {
  const copyOf = async (code: string) => {
    const pair = createTestDuplexPair();
    const client = createImapClient(pair.client);
    await pair.server.write(stringToBytes('* OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS] ready\r\n'));
    await client.greeting();
    const moving = client.move('1', 'Archive');
    await pair.server.read();
    await pair.server.write(stringToBytes(`A0001 OK [${code}] done\r\n`));
    const res = await moving;
    pair.close();
    if (!res.ok) throw new Error('move refused');
    return res.value;
  };

  it('maps across ranges and single uids, in order', async () => {
    const copy = await copyOf('COPYUID 9 3:5,9,11:12 20,30:33,40');
    if (copy === null) throw new Error('expected a COPYUID');
    expect([3, 4, 5, 9, 11, 12].map(uid => copiedUid(copy, uid))).toEqual([20, 30, 31, 32, 33, 40]);
    expect(copiedUid(copy, 6)).toBeNull();
  });

  it('reads a range written high to low as ascending (RFC 4315 §3)', async () => {
    const copy = await copyOf('COPYUID 9 12:10 200:202');
    if (copy === null) throw new Error('expected a COPYUID');
    expect([10, 11, 12].map(uid => copiedUid(copy, uid))).toEqual([200, 201, 202]);
  });

  it('answers the widest range a server can name without expanding it', async () => {
    const copy = await copyOf('COPYUID 9 1:4294967295 1:4294967295');
    if (copy === null) throw new Error('expected a COPYUID');
    expect(copiedUid(copy, 4294967295)).toBe(4294967295);
  });

  it('ignores a COPYUID whose sets differ in size, carry *, or are not uids', async () => {
    for (const code of [
      'COPYUID 9 1:4294967295 1:2',
      'COPYUID 9 1:* 5:*',
      'COPYUID 9 0 5',
      'COPYUID 9 4294967296 5',
      'COPYUID x 1 5',
      'COPYUID 9 1',
    ]) {
      expect(await copyOf(code)).toBeNull();
    }
  });
});
