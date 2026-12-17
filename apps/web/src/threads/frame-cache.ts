import type { MailFrame } from '@yozz.app/mail/threads/html';

// ponytail: bounded by count, not bytes; un-park if image-heavy sessions OOM.
const MAX_FRAMES = 32;
const frames = new Map<string, MailFrame>();

export const cachedFrameOf = (html: string, build: () => MailFrame): MailFrame => {
  const frame = frames.get(html) ?? build();
  frames.delete(html);
  frames.set(html, frame);
  const [oldest] = frames.keys();
  if (frames.size > MAX_FRAMES && oldest !== undefined) frames.delete(oldest);
  return frame;
};

export const clearCachedFrames = (): void => frames.clear();
