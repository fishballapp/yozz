import type { FileReference } from './file-reference.ts';

/**
 * What a thread list reads of a draft. `DraftHandle` in `compose/` satisfies it, so a list can show
 * drafts without knowing how they are stored or sent.
 */
export type ListedDraft = {
  readonly draftKey: string;
  readonly draftId: string;
  readonly record: {
    readonly from: string;
    readonly to: string;
    readonly subject: string;
    readonly body: string;
    readonly threadId?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly updatedAt?: number | undefined;
    readonly attachments?: readonly FileReference[] | undefined;
  };
};
