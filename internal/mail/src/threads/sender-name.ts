import type { Message } from './thread.ts';

const LIST_REWRITE = /^(["']?)[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\1 via [A-Za-z0-9]/u;
const holdsAt = (text: string) =>
  text.includes('@') || (/[^\x20-\x7e]/.test(text) && text.normalize('NFKC').includes('@'));

export const nameHoldsAnAddress = (fromName: string): boolean => {
  if (!holdsAt(fromName)) return false;
  const rewrite = LIST_REWRITE.exec(fromName);
  return rewrite === null || holdsAt(fromName.slice(rewrite[0].length));
};

export const senderLabelOf = ({
  fromName,
  fromAddress,
}: Pick<Message, 'fromName' | 'fromAddress'>): string =>
  fromAddress !== '' && nameHoldsAnAddress(fromName) ? fromAddress : fromName;
