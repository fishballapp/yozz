import type { DetectedType, Preview } from '@yozz.app/mail/threads/attachment-content';
import type { Attachment } from '@yozz.app/mail/threads/thread';

export const ATTACHMENT_LABEL: Record<Attachment['kind'], string> = {
  pdf: 'PDF',
  image: 'IMG',
  archive: 'ZIP',
  sheet: 'XLS',
  other: 'FILE',
};

const DETECTED_LABEL: Record<DetectedType, string> = {
  'image/png': 'IMG',
  'image/jpeg': 'IMG',
  'image/gif': 'IMG',
  'image/webp': 'IMG',
  'image/avif': 'IMG',
  'application/pdf': 'PDF',
  'application/vnd.microsoft.portable-executable': 'EXE',
  'application/x-executable': 'ELF',
  'application/x-mach-binary': 'MACH-O',
  'application/x-ms-shortcut': 'LNK',
  'text/html': 'HTML',
  'image/svg+xml': 'SVG',
};

export const attachmentTag = (
  kind: Attachment['kind'],
  detected: DetectedType | null,
  preview: Preview | null,
) => {
  if (preview?.kind === 'text') return 'TXT';
  return detected !== null ? DETECTED_LABEL[detected] : ATTACHMENT_LABEL[kind];
};
