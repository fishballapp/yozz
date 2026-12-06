import PostalMime from 'postal-mime';
import { describe, expect, it } from 'vitest';
import type { AddressRecord } from '../addresses/record.ts';
import type { RunTask } from '../connection.ts';
import { stubImapClient } from '../testing/fake-imap-client.ts';
import { fakeRecordStore } from '../testing/fake-record-store.ts';
import { VaultApiError } from '../vault/api.ts';
import type { FileReference } from './draft-record.ts';
import {
  assembleMessage,
  buildOutgoing,
  claimOf,
  envelopeRecipients,
  isUnconfirmedSubmission,
  storeSentCopy,
  withBccLine,
} from './send.ts';
import { sentRecordFrom, storeSentRecord } from './sent-vault.ts';

/**
 * The envelope is where Bcc exists. Nothing in the message bytes names a blind recipient, so if
 * this list drops one the mail is simply never delivered to them and nothing anywhere says so.
 */
describe('envelopeRecipients', () => {
  it('delivers to To, then Cc, then Bcc', () => {
    expect(
      envelopeRecipients({
        to: ['kate@example.com'],
        cc: ['sam@example.com', 'kim@example.com'],
        bcc: ['legal@example.com'],
      }),
    ).toEqual(['kate@example.com', 'sam@example.com', 'kim@example.com', 'legal@example.com']);
  });

  it('names an address once however it was cased and wherever it repeats', () => {
    expect(
      envelopeRecipients({
        to: ['Kate@Example.com'],
        cc: ['kate@example.com', 'sam@example.com'],
        bcc: ['SAM@EXAMPLE.COM'],
      }),
      // The first spelling wins: it is the one the headers show.
    ).toEqual(['Kate@Example.com', 'sam@example.com']);
  });

  it('is the To list alone when there are no copies', () => {
    expect(envelopeRecipients({ to: ['kate@example.com'], cc: [], bcc: [] })).toEqual([
      'kate@example.com',
    ]);
  });
});

const IDENTITY: AddressRecord = {
  address: 'jason@fishball.ltd',
  smtp: { host: 'smtp.fishball.ltd', port: 465, username: 'jason', password: 'secret' },
};

const draftFields = {
  from: IDENTITY.address,
  to: 'kate@example.com',
  cc: '',
  bcc: '',
  subject: 'Notes',
  body: 'Hello',
};

const receipt: FileReference = {
  id: 'file-1',
  name: 'receipt.pdf',
  size: 3,
  mimeType: 'application/pdf',
  kind: 'pdf',
};

describe('claimOf', () => {
  it('freezes the message without its files, naming where each goes', () => {
    const claim = claimOf(IDENTITY, 'key', { ...draftFields, attachments: [receipt] }, 7);
    if (!claim.ok) throw new Error('refused');
    const { message, state, claimedAt, target } = claim.value;
    expect({ state, claimedAt, target }).toEqual({
      state: 'submitting',
      claimedAt: 7,
      target: 'vault',
    });
    expect(message?.splices).toEqual([{ at: expect.any(Number), fileId: 'file-1' }]);
    const head = new TextDecoder().decode(Uint8Array.fromBase64(message?.head ?? ''));
    expect(head).toContain('filename="receipt.pdf"');
    expect(head).not.toContain('AQID');
  });

  it('refuses text too long for the record, before anything is written', () => {
    const claim = claimOf(IDENTITY, 'key', { ...draftFields, body: 'x '.repeat(200_000) }, 7);
    expect(claim).toEqual({
      ok: false,
      error: {
        kind: 'error',
        detail: 'This message’s text is too long to send. Shorten it or trim the quoted thread.',
      },
    });
  });

  it('never refuses for the size of the files, which are not in the record', () => {
    const big = { ...receipt, size: 24 * 1024 * 1024 };
    expect(claimOf(IDENTITY, 'key', { ...draftFields, attachments: [big] }, 7).ok).toBe(true);
  });

  it('refuses attachments over 25 MiB in all', () => {
    const big = { ...receipt, size: 25 * 1024 * 1024 + 1 };
    expect(claimOf(IDENTITY, 'key', { ...draftFields, attachments: [big] }, 7).ok).toBe(false);
  });
});

describe('assembleMessage', () => {
  const frozen = (attachments: readonly FileReference[]) => {
    const claim = claimOf(IDENTITY, 'key', { ...draftFields, attachments: [...attachments] }, 7);
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    return claim.value.message;
  };
  const second = { ...receipt, id: 'file-2', name: 'notes.txt' };

  it('rebuilds the same bytes every time, whichever device reads the files', async () => {
    const message = frozen([receipt, second]);
    const read = async (fileId: string) =>
      fileId === 'file-1' ? new Uint8Array([1, 2, 3]) : new Uint8Array([4, 5, 6]);
    const first = await assembleMessage(message, read, () => '');
    const again = await assembleMessage(message, read, () => '');
    if (!first.ok || !again.ok) throw new Error('not assembled');
    expect(first.value).toEqual(again.value);
    const raw = new TextDecoder().decode(first.value);
    expect(raw.indexOf('AQID')).toBeLessThan(raw.indexOf('BAUG'));
    expect(raw).toContain(
      'filename="receipt.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nAQID\r\n',
    );
  });

  it('says which file could not be read', async () => {
    const assembled = await assembleMessage(
      frozen([receipt]),
      async () => null,
      () => 'receipt.pdf',
    );
    expect(assembled).toEqual({
      ok: false,
      error: {
        kind: 'error',
        detail: 'Couldn’t download receipt.pdf',
      },
    });
  });
});

const BLIND = ['legal@example.com', 'sam@example.com'];
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** The security line: the bytes SMTP carries never name a blind recipient. */
describe('a blind copy in the frozen message', () => {
  const blind = { ...draftFields, bcc: BLIND.join(', '), attachments: [receipt] };

  it('is frozen with the claim, and is no part of the head', () => {
    const claim = claimOf(IDENTITY, 'key', blind, 7);
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    expect(claim.value.message.bcc).toEqual(BLIND);
    const head = text(Uint8Array.fromBase64(claim.value.message.head));
    // A header, not the letters: the MIME boundary is random hex, which can spell them.
    expect(head).not.toMatch(/^bcc:/im);
    for (const address of BLIND) expect(head).not.toContain(address);
  });

  it('is left out of a claim with nobody blind-copied', () => {
    const claim = claimOf(IDENTITY, 'key', draftFields, 7);
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    expect(claim.value.message).not.toHaveProperty('bcc');
  });

  it('never reaches the bytes a resend submits', async () => {
    const claim = claimOf(IDENTITY, 'key', blind, 7);
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    const assembled = await assembleMessage(
      claim.value.message,
      async () => new Uint8Array([1, 2, 3]),
      () => 'receipt.pdf',
    );
    if (!assembled.ok) throw new Error('not assembled');
    const submitted = text(assembled.value);
    expect(submitted).not.toMatch(/^bcc:/im);
    for (const address of BLIND) expect(submitted).not.toContain(address);
  });

  it('is on the vault record of a message with no mailbox', () => {
    const claim = claimOf(IDENTITY, 'key', blind, 7);
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    const record = sentRecordFrom(
      { ...blind, contentVersion: 1 },
      claim.value.messageId,
      claim.value.message,
      9,
    );
    expect(record.bcc).toBe('legal@example.com, sam@example.com');
  });

  it('is absent from the vault record of a message nobody was blind-copied on', () => {
    const claim = claimOf(IDENTITY, 'key', draftFields, 7);
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    const record = sentRecordFrom(
      { ...draftFields, contentVersion: 1 },
      claim.value.messageId,
      claim.value.message,
      9,
    );
    expect(record).not.toHaveProperty('bcc');
  });
});

describe('withBccLine', () => {
  const BYTES = new TextEncoder().encode('From: a@x\r\n\r\nbody');

  it('hands back the very same bytes when nobody was blind-copied', () => {
    expect(withBccLine(BYTES, undefined)).toBe(BYTES);
    expect(withBccLine(BYTES, [])).toBe(BYTES);
  });

  it('puts one Bcc header in front of the message, which is otherwise untouched', () => {
    expect(text(withBccLine(BYTES, BLIND))).toBe(
      'Bcc: legal@example.com, sam@example.com\r\nFrom: a@x\r\n\r\nbody',
    );
  });

  it('folds a long list under 78 columns, and unfolds to the same list', () => {
    const many = Array.from({ length: 300 }, (_, index) => `person-${index}@example.com`);
    const copy = text(withBccLine(BYTES, many));
    const header = copy.slice(0, copy.indexOf('\r\nFrom:'));
    expect(header.startsWith('Bcc: ')).toBe(true);
    for (const line of header.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
    expect(header.replace(/\r\n /g, ' ')).toBe(`Bcc: ${many.join(', ')}`);
  });

  it('stays 7-bit for an address that is not ASCII', () => {
    const copy = withBccLine(BYTES, ['jörg@example.com']);
    expect(copy.every(byte => byte < 0x80)).toBe(true);
    expect(text(copy)).toMatch(/^Bcc: =\?utf-8\?B\?/);
  });

  it('leaves every file where its splice puts it: the header goes in front of the assembled bytes', async () => {
    const claim = claimOf(
      IDENTITY,
      'key',
      { ...draftFields, bcc: BLIND.join(','), attachments: [receipt] },
      7,
    );
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    const file = new Uint8Array([1, 2, 3]);
    const assembled = await assembleMessage(
      claim.value.message,
      async () => file,
      () => 'receipt.pdf',
    );
    if (!assembled.ok) throw new Error('not assembled');
    const copy = withBccLine(assembled.value, claim.value.message.bcc);
    const prefix = 'Bcc: legal@example.com, sam@example.com\r\n'.length;
    expect(copy.subarray(prefix)).toEqual(assembled.value);
    // The attachment's base64 body sits under its own headers, as in what SMTP carried.
    expect(text(copy)).toContain('Content-Transfer-Encoding: base64\r\n\r\nAQID\r\n');
  });
});

describe('sentRecordFrom', () => {
  it('finds the Date header in the head, however long the recipients made it', () => {
    const to = Array.from({ length: 300 }, (_, index) => `person-${index}@example.com`).join(', ');
    const claim = claimOf(IDENTITY, 'key', { ...draftFields, to }, 7);
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    const record = sentRecordFrom(
      { ...draftFields, to, contentVersion: 1 },
      claim.value.messageId,
      claim.value.message,
      9,
    );
    expect(record.date).toMatch(
      /^[A-Z][a-z]{2}, \d+ [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d [+-]\d{4}$/,
    );
  });

  it('never reads a Date out of the body', () => {
    const record = sentRecordFrom(
      { ...draftFields, contentVersion: 1 },
      '<m@x>',
      {
        head: new TextEncoder().encode('From: a@x\r\n\r\nDate: not a header\r\n').toBase64(),
        splices: [],
      },
      9,
    );
    expect(record.date).toBe('');
  });

  it('keeps the message and the files it names', () => {
    const message = { head: '', splices: [{ at: 0, fileId: 'file-1' }] };
    const record = sentRecordFrom(
      { ...draftFields, contentVersion: 1, attachments: [receipt] },
      '<m@x>',
      message,
      9,
    );
    expect(record).toMatchObject({ message, attachments: [receipt] });
  });
});

describe('storeSentRecord', () => {
  const record = {
    messageId: '<m@x>',
    at: 9,
    date: 'Sun, 23 Aug 2026 09:00:00 +0000',
    from: IDENTITY.address,
    to: 'kate@example.com',
    cc: '',
    subject: 'Notes',
    body: 'First copy',
  };

  it('treats a retry conflict for the same Message-ID as success without overwriting', async () => {
    const { store } = fakeRecordStore();
    await storeSentRecord(store, record);
    await expect(
      storeSentRecord(store, { ...record, body: 'Retry copy' }),
    ).resolves.toBeUndefined();
    const stored = await store.get('sent', record.messageId);
    expect(JSON.parse(stored?.plaintext ?? '{}')).toMatchObject({ body: 'First copy' });
  });

  it('rethrows non-conflict store errors so the caller keeps the draft copy-pending', async () => {
    const { store } = fakeRecordStore();
    const offline = {
      ...store,
      put: async () => {
        throw new VaultApiError('NETWORK_ERROR', 'offline');
      },
    };
    await expect(storeSentRecord(offline, record)).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      message: 'offline',
    });
  });
});

/** Every client builds the composer's message: the markdown as text, its rendering as a whole HTML document. */
describe('buildOutgoing', () => {
  it('sends the markdown beside its rendered HTML', () => {
    const built = buildOutgoing(
      {
        address: 'jason@fishball.ltd',
        smtp: { host: 'smtp.fishball.ltd', port: 465, username: 'jason', password: 'secret' },
      },
      {
        to: ['kate@example.com'],
        cc: [],
        bcc: [],
        subject: 'Notes',
        text: 'Thanks, **paid**.',
        messageId: '<1@fishball.ltd>',
        attachments: [],
      },
    );
    if (!built.ok) throw new Error('not built');
    expect(built.value.splices).toEqual([]);
    const message = new TextDecoder().decode(built.value.head);
    expect(message).toContain('Thanks, **paid**.');
    expect(message).toContain('Content-Type: text/html');
    expect(message).toContain('<!DOCTYPE html><html>');
    expect(message).toContain('<strong>paid</strong>');
    expect(message).toContain('font-family:Arial,Helvetica,sans-serif');
  });
});

describe('isUnconfirmedSubmission', () => {
  it('is true only for a lost answer to the end of the message', () => {
    expect(
      isUnconfirmedSubmission({ kind: 'smtp', reason: { kind: 'unconfirmed', detail: 'closed' } }),
    ).toBe(true);
    expect(
      isUnconfirmedSubmission({ kind: 'smtp', reason: { kind: 'too-large', limitBytes: 20 } }),
    ).toBe(false);
  });
});

describe('storeSentCopy', () => {
  const closed = { ok: false, reason: { kind: 'closed' } } as const;
  const BYTES = new TextEncoder().encode('message');

  /** Both clients' rule: a task that may be re-run gets one more go after a lost connection. */
  const world = (over: Parameters<typeof stubImapClient>[0]) => {
    const calls = { append: 0 };
    const client = {
      ...stubImapClient({
        list: async () => ({
          ok: true,
          value: [{ name: 'Sent', delimiter: '/', attributes: ['\\Sent'] }],
        }),
        append: async () => {
          calls.append += 1;
          return { ok: true, value: { uidValidity: 1, uid: 7 } };
        },
        ...over,
      }),
      ensureSelected: async () => closed,
    };
    const run: RunTask = async task => {
      const first = await task.run(client);
      return !first.ok && first.error.kind === 'imap' && task.retry ? task.run(client) : first;
    };
    return { run, calls };
  };

  it('appends when the Sent folder has no copy, and reports where it landed', async () => {
    const { run, calls } = world({});
    expect(await storeSentCopy(run, BYTES, '<m@x>')).toEqual({
      ok: true,
      value: { uidValidity: 1, uid: 7 },
    });
    expect(calls.append).toBe(1);
  });

  it('finds its own earlier copy instead of appending', async () => {
    const { run, calls } = world({ uidSearch: async () => ({ ok: true, value: [3, 9] }) });
    expect(await storeSentCopy(run, BYTES, '<m@x>')).toEqual({
      ok: true,
      value: { uidValidity: 1, uid: 9 },
    });
    expect(calls.append).toBe(0);
  });

  it('uploads once when its connection is lost mid-APPEND: the server may still store it', async () => {
    const calls = { append: 0 };
    const { run } = world({
      append: async () => {
        calls.append += 1;
        return closed;
      },
    });
    expect(await storeSentCopy(run, BYTES, '<m@x>')).toEqual({
      ok: false,
      error: { kind: 'imap', reason: { kind: 'closed' } },
    });
    expect(calls.append).toBe(1);
  });

  it('searches again when the search lost its connection, rather than appending blind', async () => {
    let searches = 0;
    const { run, calls } = world({
      uidSearch: async () => {
        searches += 1;
        return searches === 1 ? closed : { ok: true, value: [4] };
      },
    });
    expect(await storeSentCopy(run, BYTES, '<m@x>')).toMatchObject({ ok: true });
    expect(searches).toBe(2);
    expect(calls.append).toBe(0);
  });

  it('still stores the copy on a server that refuses the search', async () => {
    const { run, calls } = world({
      uidSearch: async () => ({ ok: false, reason: { kind: 'no', text: 'not indexed' } }),
    });
    expect(await storeSentCopy(run, BYTES, '<m@x>')).toMatchObject({ ok: true });
    expect(calls.append).toBe(1);
  });
});

describe('outgoing .eml and message/rfc822 MIME normalization', () => {
  const buildHead = (attachments: readonly FileReference[]) => {
    const built = buildOutgoing(IDENTITY, {
      to: ['abuse@example.com'],
      cc: [],
      bcc: [],
      subject: 'Report',
      text: 'Attached.',
      messageId: '<report@fishball.ltd>',
      attachments,
    });
    if (!built.ok) throw new Error('expected outgoing message');
    return text(built.value.head);
  };

  it('normalizes message/rfc822 (ignoring case and parameters) and .eml filenames to application/octet-stream', () => {
    const head = buildHead([
      { id: '1', name: 'spam.eml', size: 10, mimeType: 'message/rfc822', kind: 'other' },
      {
        id: '2',
        name: 'raw.msg',
        size: 10,
        mimeType: 'MESSAGE/RFC822; charset=utf-8',
        kind: 'other',
      },
      { id: '3', name: 'copy.EML... ', size: 10, mimeType: 'text/plain', kind: 'other' },
      {
        id: '6',
        name: 'commented.bin',
        size: 10,
        mimeType: 'message/rfc822 (forwarded; copy)',
        kind: 'other',
      },
      {
        id: '7',
        name: 'spaced.bin',
        size: 10,
        mimeType: '(outer (nested)) MESSAGE / RFC822; name="("',
        kind: 'other',
      },
      { id: '4', name: 'utf8.msg', size: 10, mimeType: 'message/global', kind: 'other' },
      { id: '5', name: 'invoice.pdf', size: 10, mimeType: 'application/pdf', kind: 'pdf' },
    ]);
    expect(head).not.toMatch(/Content-Type:\s*message\/rfc822/i);
    expect(head).not.toMatch(/Content-Type:.*RFC822/i);
    expect(head).toContain(
      'Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="spam.eml"\r\nContent-Transfer-Encoding: base64',
    );
    expect(head).toContain(
      'Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="raw.msg"\r\nContent-Transfer-Encoding: base64',
    );
    expect(head).toContain(
      'Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="copy.EML... "\r\nContent-Transfer-Encoding: base64',
    );
    expect(head).toContain(
      'Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="commented.bin"\r\nContent-Transfer-Encoding: base64',
    );
    expect(head).toContain(
      'Content-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="spaced.bin"\r\nContent-Transfer-Encoding: base64',
    );
    expect(head).toContain('Content-Type: message/global\r\n');
    expect(head).toContain('Content-Type: application/pdf\r\n');
  });

  it('round-trips arbitrary raw RFC 5322 bytes (bare LF, 999-octet line, NUL, 0xff) bit-for-bit through PostalMime', async () => {
    const encoder = new TextEncoder();
    const prefix = encoder.encode(
      `From: sender@example.org\r\nTo: jason@fishball.ltd\nSubject: Edge\r\n\r\n${'a'.repeat(999)}\r\n`,
    );
    const tail = new Uint8Array([0x00, 0xff, 0x0d, 0x0a]);
    const original = new Uint8Array(prefix.length + tail.length);
    original.set(prefix);
    original.set(tail, prefix.length);

    const claim = claimOf(
      IDENTITY,
      'key',
      {
        ...draftFields,
        attachments: [
          {
            id: 'eml-1',
            name: 'Edge.eml',
            size: original.byteLength,
            mimeType: 'message/rfc822',
            kind: 'other',
          },
        ],
      },
      7,
    );
    if (!claim.ok || claim.value.message === undefined) throw new Error('refused');
    const assembled = await assembleMessage(
      claim.value.message,
      async () => original,
      () => 'Edge.eml',
    );
    if (!assembled.ok) throw new Error('not assembled');
    const parsed = await PostalMime.parse(assembled.value);
    expect(parsed.attachments).toHaveLength(1);
    const attached = parsed.attachments[0]!;
    expect(attached.filename).toBe('Edge.eml');
    expect(attached.disposition).toBe('attachment');
    expect(attached.mimeType).toBe('application/octet-stream');
    expect(new Uint8Array(attached.content as ArrayBuffer)).toEqual(original);
  });
});
