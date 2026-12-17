import { type ComposeDraft, draftFileOf, fileReferenceOf } from '@yozz.app/mail/compose/draft';
import { fileReferenceSchema } from '@yozz.app/mail/compose/draft-record';
import { z } from 'zod';
import type { ComposeIntent } from './intent';

const str = z.string();
const opt = str.optional();
const storedDraftSchema = z.object({
  intent: str,
  draft: z.object({
    startedAsReply: z.boolean(),
    identityId: str,
    to: str,
    cc: str,
    bcc: str,
    subject: str,
    body: str,
    inReplyTo: opt,
    references: z.array(str).optional(),
    attachments: z.array(fileReferenceSchema).optional(),
    draftKey: opt,
    draftId: opt,
  }),
});
const keyOf = (userId: string) => `yozz:draft:${userId}`;

export const saveDraft = (
  userId: string,
  intent: ComposeIntent,
  draft: ComposeDraft,
  storage = localStorage,
) => {
  const attachments = draft.attachments
    .filter(({ upload }) => upload === 'uploaded')
    .map(fileReferenceOf);
  storage.setItem(keyOf(userId), JSON.stringify({ intent, draft: { ...draft, attachments } }));
};

export const loadDraft = (
  userId: string,
  intent: ComposeIntent,
  storage = localStorage,
): ComposeDraft | null => {
  const raw = storage.getItem(keyOf(userId));
  if (raw === null) return null;
  try {
    const parsed = storedDraftSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.intent !== intent) return null;
    return {
      ...parsed.data.draft,
      attachments: (parsed.data.draft.attachments ?? []).map(draftFileOf),
    };
  } catch {
    storage.removeItem(keyOf(userId));
    return null;
  }
};

export const clearDraft = (userId: string, storage = localStorage) =>
  storage.removeItem(keyOf(userId));
