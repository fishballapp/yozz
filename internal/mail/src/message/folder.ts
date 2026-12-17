/** The IMAP folders a sync reads. A closed set, so an id can carry one. */
export type Folder = 'inbox' | 'sent' | 'archive' | 'trash' | 'junk' | 'drafts';
export const FOLDERS: readonly Folder[] = ['inbox', 'sent', 'archive', 'trash', 'junk', 'drafts'];
