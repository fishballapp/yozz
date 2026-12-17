import { attachmentKindOf } from '@yozz.app/mail/threads/attachments';
import type { Attachment } from '@yozz.app/mail/threads/thread';

export type SendReport =
  | { readonly state: 'sent' }
  | { readonly state: 'ended' }
  | { readonly state: 'sent-with-caveat' | 'unsettled'; readonly detail: string }
  | { readonly state: 'refused'; readonly detail: string; readonly draftKey: string };

export const readAttachments = (files: readonly File[]): Promise<Attachment[]> =>
  Promise.all(
    files.map(async file => ({
      name: file.name,
      size: file.size,
      kind: attachmentKindOf(file.type),
      mimeType: file.type === '' ? undefined : file.type,
      content: new Uint8Array(await file.arrayBuffer()),
    })),
  );
