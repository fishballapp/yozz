import { resolveFolders } from '../addresses/folder-names.ts';
import { imapFail, type MailClient, ok, type RunTask } from '../connection.ts';
import type { RecordStore } from '../vault/record-store.ts';
import { readMirror, writeMirror } from './draft-mirror-record.ts';
import type { DraftRecord } from './draft-record.ts';
import type { DraftHandle } from './draft-version.ts';

/**
 * A Message-ID derived from the draft key, so a later mirror finds every copy. Not a header of our
 * own: Forward Email indexes only the headers IMAP names.
 */
export const draftMirrorMessageId = (draftKey: string, mailbox: string) =>
  `<yozz-draft-${draftKey}@${mailbox.slice(mailbox.indexOf('@') + 1)}>`;

/** Null for a new message from a send-only address, which no mailbox can mirror. */
export const mirrorMailboxOf = (record: DraftRecord, isInbound: (address: string) => boolean) =>
  isInbound(record.from) ? record.from : (record.ownerAccount ?? null);

/**
 * Erases every copy of this draft but `uidToKeep`, found by a search rather than the stored locator,
 * so each mirror cleans up after the last one. `false` means the server refused something.
 */
const eraseCopies = async (client: MailClient, messageId: string, uidToKeep: number | null) => {
  const found = await client.uidSearch({ key: 'HEADER', header: 'Message-ID', value: messageId });
  if (!found.ok) return false;
  const staleUids = found.value.filter(uid => uid !== uidToKeep);
  if (staleUids.length === 0) return true;
  const uidSet = staleUids.join(',');
  return (
    (await client.storeFlags(uidSet, 'add', ['\\Deleted'])).ok &&
    (await client.uidExpunge(uidSet)).ok
  );
};

/**
 * The IMAP copy of a vault draft, a courtesy to the user's other clients and never read back as
 * authority. `UID EXPUNGE` needs UIDPLUS; without it the mailbox gets no mirror.
 */
export const mirrorDraft = async (
  run: RunTask,
  store: RecordStore,
  handle: DraftHandle,
  bytes: Uint8Array,
  mailbox: string,
): Promise<void> => {
  const { draftKey, record } = handle;
  const existing = await readMirror(store, draftKey);
  if (existing && existing.mirror.mirroredVersion >= record.contentVersion) return;
  const written = await run({
    priority: 'background',
    effect: 'write',
    // An APPEND re-run would duplicate the copy; the next save mirrors the newer version anyway.
    retry: false,
    run: async client => {
      if (!client.hasCapability('UIDPLUS')) return ok(null);
      const folders = await resolveFolders(client);
      if (!folders.ok) return folders;
      const draftsFolder = folders.value.drafts;
      if (!draftsFolder) return ok(null);
      const selected = await client.select(draftsFolder);
      if (!selected.ok) return imapFail(selected.reason);
      // Append, then erase: a crash between the two leaves a duplicate rather than no draft.
      const appended = await client.append(draftsFolder, bytes, ['\\Seen', '\\Draft']);
      if (!appended.ok) return imapFail(appended.reason);
      if (!appended.value) return ok(null);
      // Best effort: a copy left behind is found by the next mirror's search.
      await eraseCopies(client, draftMirrorMessageId(draftKey, mailbox), appended.value.uid);
      return ok({ account: mailbox, folder: draftsFolder, ...appended.value });
    },
  });
  if (!written.ok) return;
  await writeMirror(
    store,
    draftKey,
    {
      mirroredVersion: record.contentVersion,
      ...(written.value && { locator: written.value }),
    },
    existing ? { expect: 'revision', revision: existing.revision } : { expect: 'absent' },
  );
};

/** The mirror record keeps its locator until the server confirms the erase, so a later run retries. */
export const expungeMirror = async (
  run: RunTask,
  store: RecordStore,
  draftKey: string,
): Promise<void> => {
  const existing = await readMirror(store, draftKey);
  const locator = existing?.mirror.locator;
  if (!existing || !locator) return;
  const erased = await run({
    priority: 'background',
    effect: 'write',
    retry: true,
    run: async client => {
      if (!client.hasCapability('UIDPLUS')) return ok(false);
      const selected = await client.select(locator.folder);
      if (!selected.ok) return imapFail(selected.reason);
      // A renumbered folder hands the same uid to different mail.
      if (selected.value.uidValidity !== locator.uidValidity) return ok(false);
      return ok(await eraseCopies(client, draftMirrorMessageId(draftKey, locator.account), null));
    },
  });
  if (!erased.ok || !erased.value) return;
  await writeMirror(
    store,
    draftKey,
    { mirroredVersion: existing.mirror.mirroredVersion },
    { expect: 'revision', revision: existing.revision },
  );
};
