import { Button as BaseButton } from '@base-ui/react/button';
import { Dialog } from '@base-ui/react/dialog';
import {
  ArrowSquareOutIcon,
  CaretLeftIcon,
  CaretRightIcon,
  DownloadSimpleIcon,
  type Icon,
  WarningIcon,
  XIcon,
} from '@phosphor-icons/react';
import * as att from '@yozz.app/mail/threads/attachment-content';
import type { Attachment } from '@yozz.app/mail/threads/thread';
import { cn } from 'cn';
import * as React from 'react';
import { IconBtn, TipBtn } from '../ui/ActionButtons';
import { Button, buttonClass } from '../ui/Button';
import { FileFacts } from '../ui/FileFacts';
import { formatBytes } from '../ui/format';
import { Modal } from '../ui/Modal';
import { Tooltip } from '../ui/Tooltip';
import { attachmentTag } from './attachments';
import { objectUrlFor, useSaveAttachment, useStoredFileDownload } from './save-attachment';

export type LoadStoredFile = (fileId: string) => Promise<Uint8Array<ArrayBuffer> | null>;
type FileEntry = {
  file: Attachment;
  preview: att.Preview | null;
  notes: readonly string[];
  tag: string;
  name: string;
  sizeLabel: string;
};

const CHIP_BTN =
  'flex h-11 max-w-full items-center gap-2.5 border border-rule bg-ink px-2.5 text-left font-mono text-2xs transition-colors hover:bg-ink-hover disabled:cursor-default disabled:hover:bg-ink lg:h-7';
const STEP_BTN = cn(
  buttonClass({ variant: 'ghost', size: 'icon' }),
  'size-11 data-disabled:pointer-events-none data-disabled:bg-transparent data-disabled:text-paper-faint lg:size-7',
);
const FAINT_ICON = 'shrink-0 text-paper-faint';

const downloadBtn = (
  { tag, name, sizeLabel }: FileEntry,
  notesId: string | undefined,
  disabled: boolean,
  onClick: () => void,
  extra?: React.ReactNode,
) => (
  <button
    type="button"
    disabled={disabled}
    aria-describedby={notesId}
    onClick={onClick}
    className={CHIP_BTN}
    aria-label={`Download ${name}, ${sizeLabel}`}
  >
    <FileFacts tag={tag} name={name} size={sizeLabel} nameClass="min-w-0 max-w-64" />
    {extra}
    <DownloadSimpleIcon size={12} className={FAINT_ICON} />
  </button>
);

const StoredFileChip = ({
  entry,
  fileId,
  notesId,
  loadFile,
  onSave,
}: {
  entry: FileEntry;
  fileId: string;
  notesId?: string;
  loadFile: LoadStoredFile;
  onSave: ReturnType<typeof useSaveAttachment>['save'];
}) => {
  const { status, trigger } = useStoredFileDownload(
    () => loadFile(fileId),
    content => onSave({ ...entry.file, content }),
  );
  const extra =
    status === 'idle' ? null : (
      <span className={status === 'downloading' ? FAINT_ICON : 'shrink-0 text-danger'}>
        {status === 'downloading' ? 'Downloading…' : 'Couldn’t download'}
      </span>
    );
  return downloadBtn(entry, notesId, status === 'downloading', () => void trigger(), extra);
};

const ImageStage = ({
  content,
  preview,
  name,
}: {
  content: Uint8Array<ArrayBuffer>;
  preview: Extract<att.Preview, { kind: 'image' }>;
  name: string;
}) => {
  const [url, setUrl] = React.useState<string | null>(null);
  React.useEffect(() => {
    const created = objectUrlFor(content, preview);
    setUrl(created);
    return () => URL.revokeObjectURL(created);
  }, [content, preview]);
  return (
    <div className="flex h-full items-center justify-center p-4 sm:p-6">
      {url && <img src={url} alt={name} className="max-h-full max-w-full object-contain" />}
    </div>
  );
};

const TextStage = ({ content }: { content: Uint8Array }) => (
  <pre
    dir="auto"
    className="h-full overflow-auto px-5 py-4 font-mono text-[13px] leading-[1.7] whitespace-pre-wrap text-paper -outline-offset-2 [overflow-wrap:anywhere]"
  >
    {React.useMemo(() => att.decodeText(content), [content])}
  </pre>
);

export const AttachmentList = ({
  attachments,
  loadFile,
}: {
  attachments: readonly Attachment[];
  loadFile?: LoadStoredFile;
}) => {
  const entries = React.useMemo<readonly FileEntry[]>(
    () =>
      attachments.map(file => {
        const { detectedType, notes } = att.attachmentFactsOf(file);
        const preview = att.previewOf(file);
        return {
          file,
          preview,
          notes: notes.map(att.noteText),
          tag: attachmentTag(file.kind, detectedType, preview),
          name: att.savedName(file.name),
          sizeLabel: formatBytes(file.size),
        };
      }),
    [attachments],
  );
  const pdfUrlsRef = React.useRef(new Map<Uint8Array, string>());
  React.useEffect(() => {
    const opened = pdfUrlsRef.current;
    return () => {
      for (const url of opened.values()) URL.revokeObjectURL(url);
      opened.clear();
    };
  }, []);
  const openPdf = (
    content: Uint8Array<ArrayBuffer>,
    preview: Extract<att.Preview, { kind: 'pdf' }>,
  ) => {
    const url = pdfUrlsRef.current.get(content) ?? objectUrlFor(content, preview);
    pdfUrlsRef.current.set(content, url);
    window.open(url, '_blank', 'noopener');
  };

  const [viewed, setViewed] = React.useState<number | null>(null);
  const [isViewerOpen, setIsViewerOpen] = React.useState(false);
  const notesPrefix = React.useId();
  const { save, dialog } = useSaveAttachment();
  const saveAt = (index: number) => {
    const file = attachments[index];
    if (file?.content !== undefined) save({ ...file, content: file.content });
  };
  const step = (by: -1 | 1) => {
    if (viewed === null) return;
    const next = viewed + by;
    if (next >= 0 && next < entries.length) setViewed(next);
  };

  const renderChip = (entry: FileEntry, index: number, notesId?: string) => {
    const { file, preview, tag, name, sizeLabel } = entry;
    if (file.fileId !== undefined && loadFile !== undefined) {
      return (
        <StoredFileChip
          entry={entry}
          fileId={file.fileId}
          notesId={notesId}
          loadFile={loadFile}
          onSave={save}
        />
      );
    }
    if (preview === null) {
      return downloadBtn(entry, notesId, file.content === undefined, () => saveAt(index));
    }
    const isPdf = preview.kind === 'pdf';
    return (
      <div className="flex h-11 max-w-full divide-x divide-rule border border-rule bg-ink font-mono text-2xs lg:h-7">
        <button
          type="button"
          aria-describedby={notesId}
          aria-label={`${isPdf ? `Open ${name} in a new tab` : `Preview ${name}`}, ${sizeLabel}`}
          className="flex min-w-0 items-center gap-2.5 px-2.5 text-left -outline-offset-2 transition-colors hover:bg-ink-hover"
          onClick={() => {
            if (isPdf && file.content !== undefined) return openPdf(file.content, preview);
            setViewed(index);
            setIsViewerOpen(true);
          }}
        >
          <FileFacts tag={tag} name={name} size={sizeLabel} nameClass="min-w-0 max-w-64" />
          {isPdf && <ArrowSquareOutIcon size={12} className={FAINT_ICON} />}
        </button>
        <TipBtn
          tip={`Download ${name}`}
          icon={DownloadSimpleIcon}
          iconSize={12}
          aria-describedby={notesId}
          onClick={() => saveAt(index)}
          className="flex w-11 shrink-0 items-center justify-center text-paper-faint -outline-offset-2 transition-colors hover:bg-ink-hover hover:text-paper lg:w-7"
        />
      </div>
    );
  };

  const active = viewed === null ? undefined : entries[viewed];
  const notice = (
    text: string,
    label: string,
    Mark: Icon,
    onClick: () => void,
    disabled?: boolean,
  ) => (
    <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="max-w-sm text-base text-paper-dim">{text}</p>
      <Button variant="secondary" disabled={disabled} onClick={onClick}>
        <Mark size={13} />
        {label}
      </Button>
    </div>
  );
  const stage = (() => {
    if (!active) return null;
    const {
      file: { content },
      preview,
      name,
    } = active;
    if (content === undefined || preview === null) {
      return notice(
        'YOZZ previews images, plain text and PDFs. Download this file to open it.',
        'Download',
        DownloadSimpleIcon,
        () => viewed !== null && saveAt(viewed),
        content === undefined,
      );
    }
    if (preview.kind === 'image') {
      return <ImageStage key={viewed} content={content} preview={preview} name={name} />;
    }
    if (preview.kind === 'text') return <TextStage key={viewed} content={content} />;
    return notice(
      "A PDF opens in your browser's own viewer, in a new tab.",
      'Open in a new tab',
      ArrowSquareOutIcon,
      () => openPdf(content, preview),
    );
  })();

  const stepBtn = (label: string, disabled: boolean, by: -1 | 1, Mark: Icon) => (
    <Tooltip label={label}>
      <BaseButton
        focusableWhenDisabled
        disabled={disabled}
        onClick={() => step(by)}
        aria-label={label}
        className={STEP_BTN}
      >
        <Mark size={15} />
      </BaseButton>
    </Tooltip>
  );

  return (
    <>
      <ul className="mt-4 flex flex-wrap gap-2">
        {entries.map((entry, index) => {
          const notesId = entry.notes.length === 0 ? undefined : `${notesPrefix}-notes-${index}`;
          return (
            <li key={`${index}-${entry.file.name}`} className="max-w-full">
              {renderChip(entry, index, notesId)}
              {notesId && (
                <div id={notesId} className="mt-1 flex flex-col gap-0.5 text-2xs text-paper-dim">
                  {entry.notes.map(note => (
                    <p key={note} className="flex items-start gap-1.5">
                      <WarningIcon size={11} className="mt-0.5 shrink-0 text-danger" aria-hidden />
                      {note}
                    </p>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <Modal
        open={isViewerOpen}
        onOpenChange={open => !open && setIsViewerOpen(false)}
        onOpenChangeComplete={open => !open && setViewed(null)}
        viewportClass="fixed inset-0 z-50 flex sm:p-6 lg:p-10"
        popupClass="h-dvh sm:h-full sm:border sm:border-rule"
        popupProps={{
          onKeyDown: e => {
            if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            if (e.key === 'ArrowLeft') step(-1);
            if (e.key === 'ArrowRight') step(1);
          },
        }}
      >
        <div className="flex h-11 shrink-0 items-center gap-3 border-b border-rule-soft pr-1 pl-4">
          <div className="flex min-w-0 flex-1 items-baseline gap-2.5 font-mono text-2xs">
            {active && (
              <>
                <span className="hidden text-paper-faint sm:inline">{active.tag}</span>
                <Dialog.Title
                  dir="auto"
                  className="min-w-0 truncate font-sans text-base text-paper"
                >
                  {active.name}
                </Dialog.Title>
                <span className="hidden shrink-0 text-paper-faint sm:inline">
                  {active.sizeLabel}
                </span>
              </>
            )}
          </div>
          <div className="flex shrink-0 items-center">
            {entries.length > 1 && viewed !== null && (
              <>
                {stepBtn('Previous attachment', viewed === 0, -1, CaretLeftIcon)}
                <span className="px-1 font-mono text-2xs text-paper-faint" aria-live="polite">
                  <span className="sr-only">Attachment </span>
                  {viewed + 1}
                  <span aria-hidden> / </span>
                  <span className="sr-only"> of </span>
                  {entries.length}
                </span>
                {stepBtn('Next attachment', viewed === entries.length - 1, 1, CaretRightIcon)}
                <span aria-hidden className="mx-1.5 h-5 w-px bg-rule" />
              </>
            )}
            {active && viewed !== null && (
              <IconBtn
                icon={DownloadSimpleIcon}
                label={`Download ${active.name}`}
                onClick={() => saveAt(viewed)}
                disabled={active.file.content === undefined}
              />
            )}
            <Dialog.Close render={<IconBtn icon={XIcon} label="Close preview" />} />
          </div>
        </div>
        <div className="min-h-0 flex-1 bg-ink-sunken">{stage}</div>
        {isViewerOpen && dialog}
      </Modal>
      {!isViewerOpen && dialog}
    </>
  );
};
