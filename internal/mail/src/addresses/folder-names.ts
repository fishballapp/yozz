import type { ImapClient, ImapMailbox } from '@yozz.app/imap';
import { errFail, imapFail, type MailConnectionFailure, ok, type Result } from '../connection.ts';
import type { Folder } from '../message/folder.ts';

type MovableFolder = Extract<Folder, 'archive' | 'trash'>;

const ROLES: readonly (readonly [Exclude<Folder, 'inbox'>, string, ReadonlySet<string>])[] = [
  ['sent', '\\sent', new Set(['sent', 'sent items', 'sent messages', 'sent mail'])],
  ['archive', '\\archive', new Set(['archive', 'archives'])],
  ['trash', '\\trash', new Set(['trash', 'deleted', 'deleted items', 'deleted messages', 'bin'])],
  [
    'junk',
    '\\junk',
    new Set(['junk', 'spam', 'junk email', 'junk e-mail', 'bulk mail', 'bulk', '[gmail]/spam']),
  ],
  ['drafts', '\\drafts', new Set(['drafts', '[gmail]/drafts', 'draft'])],
];
const CREATED_NAME: Record<MovableFolder, string> = { archive: 'Archive', trash: 'Trash' };
export const NO_JUNK_FOLDER = 'this mailbox has no Junk folder';

/** The server's own SPECIAL-USE mark first, whatever the folder is called, then a usual name. */
const findRole = (
  listed: readonly ImapMailbox[],
  specialUse: string,
  usualNames: ReadonlySet<string>,
) =>
  listed.find(({ attributes }) =>
    attributes.some(attribute => attribute.toLowerCase() === specialUse),
  ) ?? listed.find(({ name }) => usualNames.has(name.toLowerCase()));

export const resolveFolders = async (
  client: ImapClient,
): Promise<Result<Partial<Record<Folder, string>>, MailConnectionFailure>> => {
  const listed = await client.list('', '*');
  if (!listed.ok) return imapFail(listed.reason);
  const value: Partial<Record<Folder, string>> = { inbox: 'INBOX' };
  for (const [role, specialUse, usualNames] of ROLES) {
    const found = findRole(listed.value, specialUse, usualNames);
    if (found) value[role] = found.name;
  }
  return ok(value);
};

export const ensureFolderName = async (
  client: ImapClient,
  folder: MovableFolder,
): Promise<Result<string, MailConnectionFailure>> => {
  const folders = await resolveFolders(client);
  if (!folders.ok) return folders;
  if (folders.value[folder] !== undefined) return ok(folders.value[folder]);
  const name = CREATED_NAME[folder];
  const created = await client.create(name);
  if (created.ok) return ok(name);
  // Another client may have created it since the listing, which refuses ours.
  const relisted = await resolveFolders(client);
  const found = relisted.ok ? relisted.value[folder] : undefined;
  return found !== undefined ? ok(found) : imapFail(created.reason);
};

export const junkFolderName = async (
  client: ImapClient,
): Promise<Result<string, MailConnectionFailure>> => {
  const folders = await resolveFolders(client);
  if (!folders.ok) return folders;
  return folders.value.junk !== undefined ? ok(folders.value.junk) : errFail(NO_JUNK_FOLDER);
};
