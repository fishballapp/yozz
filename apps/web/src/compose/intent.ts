import type { ComposeDraft } from '@yozz.app/mail/compose/draft';
import type { SeedRequest } from '@yozz.app/mail/compose/seed';
import { newestInbound, type Thread } from '@yozz.app/mail/threads/thread';
import { z } from 'zod';

const nonEmpty = z.string().min(1);
export const composeIntentSchema = z.union([
  z.literal('new'),
  z.templateLiteral(['reply:', nonEmpty]),
  z.templateLiteral(['reply-all:', nonEmpty]),
  z.templateLiteral(['forward:', nonEmpty]),
  z.templateLiteral(['unsubscribe:', nonEmpty]),
  z.templateLiteral(['draft:', nonEmpty]),
]);
export type ComposeIntent = z.infer<typeof composeIntentSchema>;
export const DISCARD_WARNING = "It's deleted for good. Nothing is sent.";

export const keepCompose = ({ compose }: { compose?: ComposeIntent }) => ({ compose });
export const withCompose =
  (intent: ComposeIntent) =>
  <T extends { compose?: ComposeIntent }>(prev: T) => ({
    ...prev,
    compose: intent,
  });
export const withoutCompose = <T extends { compose?: ComposeIntent }>(prev: T) => ({
  ...prev,
  compose: undefined,
});

const SEED_KINDS = [
  'reply',
  'reply-all',
  'forward',
  'unsubscribe',
] as const satisfies readonly SeedRequest['kind'][];
export const seedRequestOf = (intent: ComposeIntent): SeedRequest | null => {
  const kind = SEED_KINDS.find(candidate => intent.startsWith(`${candidate}:`));
  return kind === undefined ? null : { kind, messageId: intent.slice(kind.length + 1) };
};
export const draftKeyOfIntent = (intent: ComposeIntent) =>
  intent.startsWith('draft:') ? intent.slice(6) : null;
export const answersMessage = (intent: ComposeIntent) => {
  const kind = seedRequestOf(intent)?.kind;
  return kind === 'reply' || kind === 'reply-all' || kind === 'forward';
};

export const composeTitleOf = (
  intent: ComposeIntent,
  threads: readonly Thread[],
  owned: readonly string[],
) => {
  const req = seedRequestOf(intent);
  if (req?.kind === 'reply-all') return 'Reply all';
  if (req?.kind === 'forward') return 'Forward';
  if (req?.kind !== 'reply') return 'New message';
  const thread = threads.find(candidate =>
    candidate.messages.some(message => message.id === req.messageId),
  );
  const inbound = thread && newestInbound(thread, owned);
  const isExternal =
    inbound && !owned.some(addr => addr.toLowerCase() === inbound.fromAddress.toLowerCase());
  return isExternal ? `Reply to ${inbound.fromName}` : 'Reply';
};

export const isUntouched = (draft: ComposeDraft, opened: ComposeDraft) =>
  draft.attachments.map(({ id }) => id).join(' ') ===
    opened.attachments.map(({ id }) => id).join(' ') &&
  (['to', 'cc', 'bcc', 'subject', 'body'] as const).every(field => draft[field] === opened[field]);
