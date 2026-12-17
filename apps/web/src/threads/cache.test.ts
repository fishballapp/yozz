import 'fake-indexeddb/auto';
import type { ImapMessageSummary } from '@yozz.app/imap';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { STORES } from '../vault/device-db';
import { clearMailCache, createMailCache } from './cache';
import {
  decodePreviews,
  decodeSummaries,
  PACKED_UID,
  type PackedV2,
  packSummaries,
  unpackSummaries,
} from './cache-codec';

const summary = (uid: number): ImapMessageSummary => ({
  seq: uid,
  uid,
  flags: ['\\Seen'],
  internalDate: '23-Aug-2026 09:00:00 +0000',
  size: 100,
  envelope: null,
  references: ['<a@x>'],
  gmailThreadId: null,
  attachmentNames: [],
});

describe('mail cache', () => {
  it('keeps summaries, bodies and the sync mark per user, mailbox and folder', async () => {
    const idb = new IDBFactory();
    const mailbox = createMailCache('u1', 'me@x', idb);
    const inbox = mailbox.folder('inbox');
    const sent = mailbox.folder('sent');
    const other = createMailCache('u1', 'other@x', idb).folder('inbox');
    expect(await inbox.getSync()).toBeNull();
    await inbox.putSync({ name: 'INBOX', uidValidity: 7, lastUid: 3, complete: false });
    await inbox.putSummaries([summary(1), summary(3)]);
    // The same uid in another folder is another message.
    await sent.putSummaries([summary(3)]);
    await other.putSummaries([summary(2)]);
    await inbox.putBody(3, {
      paragraphs: ['hi'],
      hasTextPart: true,
      htmlSaysMore: false,
      inlineImagesTruncated: false,
      attachments: [],
      unsubscribe: null,
      dkim: null,
    });

    expect(await inbox.getSync()).toEqual({
      name: 'INBOX',
      uidValidity: 7,
      lastUid: 3,
      complete: false,
    });
    expect((await inbox.listSummaries()).map(s => s.uid)).toEqual([1, 3]);
    expect((await sent.listSummaries()).map(s => s.uid)).toEqual([3]);
    expect((await inbox.getBody(3))?.paragraphs).toEqual(['hi']);
    expect(await sent.getBody(3)).toBeNull();
    expect(await inbox.getBody(1)).toBeNull();
    expect(await inbox.listPreviews()).toEqual([{ uid: 3, paragraphs: ['hi'] }]);
    expect(await sent.listPreviews()).toEqual([]);

    await inbox.deleteSummaries([1]);
    expect((await inbox.listSummaries()).map(s => s.uid)).toEqual([3]);

    await mailbox.clear();
    expect(await inbox.getSync()).toBeNull();
    expect(await inbox.listSummaries()).toEqual([]);
    expect(await sent.listSummaries()).toEqual([]);
    expect(await inbox.getBody(3)).toBeNull();
    expect(await inbox.listPreviews()).toEqual([]);
    expect((await other.listSummaries()).map(s => s.uid)).toEqual([2]);
  });

  it('reads a row from before summaries carried names, and keeps the upgrade’s mark', async () => {
    const inbox = createMailCache('u1', 'me@x', new IDBFactory()).folder('inbox');
    const { attachmentNames: _, ...old } = summary(1);
    await inbox.putSummaries([old as ImapMessageSummary]);
    expect((await inbox.listSummaries())[0]?.attachmentNames).toEqual([]);

    const mark = { name: 'INBOX', uidValidity: 7, lastUid: 3, complete: false };
    await inbox.putSync(mark);
    expect(await inbox.getSync()).toEqual(mark);
    await inbox.putSync({ ...mark, hasAttachmentNames: true });
    expect(await inbox.getSync()).toEqual({ ...mark, hasAttachmentNames: true });
  });

  it('takes the database from a tab still on version 13, and keeps the summaries that tab wrote', async () => {
    const idb = new IDBFactory();
    const scope = { userId: 'u1', account: 'me@x', folder: 'inbox' };
    const mark = { name: 'INBOX', uidValidity: 7, lastUid: 2, complete: true };
    const olderTab = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = idb.open('yozz-device-state', 13);
      request.onupgradeneeded = () => {
        for (const { name, keyPath } of Object.values(STORES)) {
          request.result.createObjectStore(name, {
            keyPath: typeof keyPath === 'string' ? keyPath : [...keyPath],
          });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        const tx = db.transaction([STORES.mailSync.name, STORES.mailSummaries.name], 'readwrite');
        tx.objectStore(STORES.mailSync.name).put({ ...scope, ...mark });
        for (const uid of [1, 2]) {
          tx.objectStore(STORES.mailSummaries.name).put({ ...scope, uid, summary: summary(uid) });
        }
        tx.oncomplete = () => resolve(db);
      };
      request.onerror = () => reject(request.error);
    });

    const inbox = createMailCache('u1', 'me@x', idb).folder('inbox');
    expect(await inbox.listSummaries()).toEqual([summary(1), summary(2)]);
    expect(await inbox.getSync()).toEqual(mark);
    // Left open, it would read none of the packed rows and show an empty list beside that mark.
    expect(() => olderTab.transaction(STORES.mailSummaries.name)).toThrow();

    await inbox.putSummaries([summary(3)]);
    expect((await inbox.listSummaries()).map(({ uid }) => uid)).toEqual([1, 2, 3]);
  });

  it('a lock clears one user and leaves the other', async () => {
    const idb = new IDBFactory();
    const mine = createMailCache('u1', 'me@x', idb).folder('inbox');
    const theirs = createMailCache('u2', 'me@x', idb).folder('inbox');
    await mine.putSummaries([summary(1)]);
    await mine.putSync({ name: 'INBOX', uidValidity: 1, lastUid: 1, complete: false });
    await theirs.putSummaries([summary(1)]);
    await clearMailCache('u1', idb);
    expect(await mine.listSummaries()).toEqual([]);
    expect(await mine.getSync()).toBeNull();
    expect((await theirs.listSummaries()).map(s => s.uid)).toEqual([1]);
  });

  it('keeps the snapshot digest per user and mailbox, gone with a clear or a lock', async () => {
    const idb = new IDBFactory();
    const mine = createMailCache('u1', 'me@x', idb);
    const other = createMailCache('u1', 'other@x', idb);
    const theirs = createMailCache('u2', 'me@x', idb);
    expect(await mine.getSnapshotDigest()).toBeNull();
    await mine.putSnapshotDigest('d1');
    await other.putSnapshotDigest('d2');
    await theirs.putSnapshotDigest('d3');
    await mine.putSnapshotDigest('d4');
    expect(await mine.getSnapshotDigest()).toBe('d4');
    expect(await other.getSnapshotDigest()).toBe('d2');

    await mine.clear();
    expect(await mine.getSnapshotDigest()).toBeNull();
    expect(await other.getSnapshotDigest()).toBe('d2');

    await clearMailCache('u1', idb);
    expect(await other.getSnapshotDigest()).toBeNull();
    expect(await theirs.getSnapshotDigest()).toBe('d3');
  });

  it('rewrites the summaries it names in place, and invents none it does not hold', async () => {
    const idb = new IDBFactory();
    const inbox = createMailCache('u1', 'me@x', idb).folder('inbox');
    const sent = createMailCache('u1', 'me@x', idb).folder('sent');
    await inbox.putSummaries([summary(1), summary(2)]);
    await sent.putSummaries([summary(1)]);

    await inbox.updateSummaries([1, 9], s => ({ ...s, flags: [] }));

    expect((await inbox.listSummaries()).map(s => [s.uid, s.flags])).toEqual([
      [1, []],
      [2, ['\\Seen']],
    ]);
    // The same uid in another folder is another message.
    expect((await sent.listSummaries())[0]?.flags).toEqual(['\\Seen']);
  });

  it("lists a folder's cached body uids", async () => {
    const idb = new IDBFactory();
    const mailbox = createMailCache('u1', 'me@x', idb);
    const inbox = mailbox.folder('inbox');
    const body = {
      paragraphs: ['hi'],
      hasTextPart: true,
      htmlSaysMore: false,
      inlineImagesTruncated: false,
      attachments: [],
      unsubscribe: null,
      dkim: null,
    };
    expect(await inbox.listBodyUids()).toEqual(new Set());
    await inbox.putBody(10, body);
    await inbox.putBody(20, body);
    await mailbox.folder('sent').putBody(30, body);
    await createMailCache('u1', 'other@x', idb).folder('inbox').putBody(40, body);
    expect(await inbox.listBodyUids()).toEqual(new Set([10, 20]));
  });

  it('holds one connection that steps aside for a deletion elsewhere, then reopens', async () => {
    const idb = new IDBFactory();
    const inbox = createMailCache('u1', 'me@x', idb).folder('inbox');
    await inbox.putSync({ name: 'INBOX', uidValidity: 1, lastUid: 1, complete: false });
    // A connection still open would block this delete rather than fail it.
    await new Promise<void>((resolve, reject) => {
      const req = idb.deleteDatabase('yozz-device-state');
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('blocked by an open connection'));
    });
    expect(await inbox.getSync()).toBeNull();
  });

  it('round-trips full envelopes, interned addresses, flags, and legacy rows through the codec', () => {
    const sharedAddress = [{ name: 'Ada Lovelace', mailbox: 'ada', host: 'example.org' }] as const;
    const summaries: readonly ImapMessageSummary[] = [
      {
        seq: 1,
        uid: 10,
        flags: [],
        internalDate: '23-Aug-2026 09:00:00 +0000',
        size: 512,
        envelope: {
          date: 'Sun, 23 Aug 2026 09:00:00 +0000',
          subject: 'Hello',
          subjectRaw: 'Hello',
          from: [...sharedAddress],
          sender: [...sharedAddress],
          replyTo: [],
          to: [{ name: null, mailbox: 'me', host: 'x' }],
          cc: [],
          bcc: [],
          inReplyTo: '<prev@example.org>',
          messageId: '<m10@example.org>',
        },
        references: ['<prev@example.org>'],
        gmailThreadId: '18000000000001',
        attachmentNames: ['notes.pdf'],
      },
      {
        seq: 2,
        uid: 11,
        flags: ['\\Seen', '\\Flagged'],
        internalDate: '23-Aug-2026 09:00:00 +0000',
        size: null,
        envelope: {
          date: 'Sun, 23 Aug 2026 09:00:00 +0000',
          subject: 'Café',
          subjectRaw: '=?UTF-8?Q?Caf=C3=A9?=',
          from: [...sharedAddress],
          sender: [],
          replyTo: [],
          to: [],
          cc: [],
          bcc: [],
          inReplyTo: null,
          messageId: '<m11@example.org>',
        },
        references: [],
        gmailThreadId: null,
        attachmentNames: [],
      },
      summary(12),
    ];

    const packed = packSummaries(summaries);
    const parsed = JSON.parse(packed) as PackedV2;
    expect(parsed[0]).toBe(2);
    // Shared internalDate + date + Ada address are interned once.
    expect(parsed[2]).toHaveLength(2);
    const unpacked = unpackSummaries(packed);
    expect(unpacked).toEqual(summaries);
    expect(Object.keys(unpacked[0]!).toSorted()).toEqual(Object.keys(summaries[0]!).toSorted());
    expect(Object.keys(unpacked[0]!.envelope!).toSorted()).toEqual(
      Object.keys(summaries[0]!.envelope!).toSorted(),
    );
    expect(Object.keys(unpacked[0]!.envelope!.from[0]!).toSorted()).toEqual(
      Object.keys(summaries[0]!.envelope!.from[0]!).toSorted(),
    );

    // Legacy v1 JSON array (missing attachmentNames) decodes and normalizes cleanly.
    const { attachmentNames: _, ...legacyV1 } = summary(5);
    expect(unpackSummaries(JSON.stringify([legacyV1]))).toEqual([summary(5)]);

    // Mixed packed + legacy per-UID rows merge by UID cleanly.
    expect(
      decodeSummaries([
        { uid: PACKED_UID, packed },
        { uid: 5, summary: legacyV1 as ImapMessageSummary },
      ]).map(item => item.uid),
    ).toEqual([10, 11, 12, 5]);

    expect(
      decodePreviews([
        { uid: PACKED_UID, packed: JSON.stringify([{ uid: 10, paragraphs: ['one'] }]) },
        { uid: 11, paragraphs: ['two'] },
      ]),
    ).toEqual([
      { uid: 10, paragraphs: ['one'] },
      { uid: 11, paragraphs: ['two'] },
    ]);
  });

  it('hydrates a mailbox in one batched readMailbox snapshot and deduplicates concurrent reads', async () => {
    const idb = new IDBFactory();
    const mailbox = createMailCache('u1', 'me@x', idb);
    const inbox = mailbox.folder('inbox');
    const sent = mailbox.folder('sent');

    await inbox.putSync({ name: 'INBOX', uidValidity: 7, lastUid: 3, complete: true });
    await sent.putSync({ name: 'Sent', uidValidity: 9, lastUid: 5, complete: false });
    await inbox.putSummaries([summary(1), summary(3)]);
    await sent.putSummaries([summary(5)]);
    await inbox.putBody(3, {
      paragraphs: ['hi there'],
      hasTextPart: true,
      htmlSaysMore: false,
      inlineImagesTruncated: false,
      attachments: [],
      unsubscribe: null,
      dkim: null,
    });

    const firstRead = mailbox.readMailbox?.();
    const secondRead = mailbox.readMailbox?.();
    expect(firstRead).toBe(secondRead);

    const snapshot = await firstRead;
    expect(snapshot).toEqual({
      syncs: {
        inbox: { name: 'INBOX', uidValidity: 7, lastUid: 3, complete: true },
        sent: { name: 'Sent', uidValidity: 9, lastUid: 5, complete: false },
      },
      summaries: {
        inbox: [summary(1), summary(3)],
        sent: [summary(5)],
      },
      previews: {
        inbox: [{ uid: 3, paragraphs: ['hi there'] }],
      },
    });

    // After a mutation, a new read observes the updated state.
    await inbox.putSummaries([summary(4)]);
    const refreshed = await mailbox.readMailbox?.();
    expect(refreshed?.summaries.inbox?.map(item => item.uid)).toEqual([1, 3, 4]);
  });
});
