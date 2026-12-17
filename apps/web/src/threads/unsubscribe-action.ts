import { type Message, offeredUnsubscribe, type ThreadState } from '@yozz.app/mail/threads/thread';
import { mailtoDraftOf } from '@yozz.app/mail/threads/unsubscribe';

export type UnsubscribeAction =
  | { readonly kind: 'open-link'; readonly href: string }
  | { readonly kind: 'write-draft' };

export const unsubscribeActionOf = (
  message: Pick<Message, 'unsubscribe' | 'isDraft'>,
  thread: Pick<ThreadState, 'folders'>,
): UnsubscribeAction | null => {
  const offer = offeredUnsubscribe(message, thread);
  if (offer?.https !== undefined) return { kind: 'open-link', href: offer.https };
  return offer?.mailto !== undefined && mailtoDraftOf(offer.mailto) !== null
    ? { kind: 'write-draft' }
    : null;
};
