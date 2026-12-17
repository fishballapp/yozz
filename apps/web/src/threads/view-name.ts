import { isNamedView, type ViewId } from '@yozz.app/mail/threads/views';

const NAMES = {
  unified: 'Inbox',
  starred: 'Starred',
  drafts: 'Drafts',
  sent: 'Sent',
  archive: 'Archive',
  trash: 'Trash',
  junk: 'Junk',
} as const;

export const nameOfView = (view: ViewId): string => (isNamedView(view) ? NAMES[view] : view);
