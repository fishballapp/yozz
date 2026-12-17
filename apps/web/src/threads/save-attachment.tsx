import {
  attachmentFactsOf,
  noteText,
  type Preview,
  savedName,
} from '@yozz.app/mail/threads/attachment-content';
import type { Attachment } from '@yozz.app/mail/threads/thread';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '../ui/ConfirmDialog';

type Held = Attachment & { readonly content: Uint8Array<ArrayBuffer> };

export const objectUrlFor = (
  content: Uint8Array<ArrayBuffer>,
  preview: Extract<Preview, { kind: 'image' | 'pdf' }>,
) =>
  URL.createObjectURL(
    new Blob([content], { type: preview.kind === 'pdf' ? 'application/pdf' : preview.mimeType }),
  );

export const download = ({ content, name }: Attachment) => {
  if (content === undefined) return;
  const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }));
  Object.assign(document.createElement('a'), { href: url, download: savedName(name) }).click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
};

export const useIsMounted = () => {
  const ref = useRef(false);
  useEffect(() => {
    ref.current = true;
    return () => {
      ref.current = false;
    };
  }, []);
  return () => ref.current;
};

export const useStoredFileDownload = (
  load: () => Promise<Uint8Array<ArrayBuffer> | null>,
  onLoaded: (content: Uint8Array<ArrayBuffer>) => void,
) => {
  const [status, setStatus] = useState<'idle' | 'downloading' | 'failed'>('idle');
  const isMounted = useIsMounted();
  const trigger = async () => {
    setStatus('downloading');
    try {
      const content = await load();
      if (!isMounted()) return;
      if (content === null) throw new Error('Stored file is gone');
      setStatus('idle');
      onLoaded(content);
    } catch {
      if (isMounted()) setStatus('failed');
    }
  };
  return { status, trigger };
};

export const useSaveAttachment = (): { save: (file: Held) => void; dialog: ReactNode } => {
  const [asked, setAsked] = useState<{ file: Held; notes: readonly string[] } | null>(null);
  const save = (file: Held) => {
    const notes = attachmentFactsOf(file).notes.map(noteText);
    if (notes.length === 0) return download(file);
    setAsked(current => current ?? { file, notes });
  };
  const dialog = asked && (
    <ConfirmDialog
      open
      onOpenChange={isOpen => !isOpen && setAsked(null)}
      title={`Download ${savedName(asked.file.name)}?`}
      description={asked.notes.join(' ')}
      confirmLabel="Download"
      confirmVariant="primary"
      busyLabel="Downloading…"
      onConfirm={async () => download(asked.file)}
    />
  );
  return { save, dialog };
};
