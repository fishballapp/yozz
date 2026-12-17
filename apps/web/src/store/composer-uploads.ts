import type { DraftFile } from '@yozz.app/mail/compose/draft';
import type { Attachment } from '@yozz.app/mail/threads/thread';
import { VaultApiError } from '@yozz.app/mail/vault/api';
import { type RefObject, useState } from 'react';
import {
  type ComposerEditor,
  type ComposerInputs,
  type ComposerOpening,
  useLatestRef,
} from './composer-editor';

/**
 * A draft's files on their way to R2. Every upload is tracked on the opening that started it, where
 * a Send and the closing flush wait on it, so closing the composer cancels none of them. A file no
 * record names in the end is left to collection.
 */

type UploadInputs = Pick<ComposerInputs, 'session' | 'activity' | 'demo'>;

/** `files` with every upload under way settled: what a write may state, whenever the state last rendered. */
export const withUploadsSettled = (
  { uploads }: ComposerOpening,
  files: readonly DraftFile[],
): Promise<DraftFile[]> =>
  Promise.all(
    files.map(async file => {
      const upload = await uploads.get(file.id);
      return upload === undefined ? file : { ...file, upload };
    }),
  );

/** A file as an intent seeds it: a file already in R2 is named again rather than copied. */
export const draftFileOfSeed = (
  file: Attachment,
  { isDemoSend }: { readonly isDemoSend: boolean },
): DraftFile => {
  if (file.fileId !== undefined) {
    const { fileId, content: _content, ...rest } = file;
    return { ...rest, id: fileId, upload: 'uploaded' };
  }
  const upload = (() => {
    if (isDemoSend) return 'uploaded';
    return file.content === undefined ? 'failed' : 'uploading';
  })();
  return { ...file, id: crypto.randomUUID(), upload };
};

const createAttachmentUploads = (
  editor: ComposerEditor,
  inputsRef: Readonly<RefObject<UploadInputs>>,
) => {
  const upload = async ({ id, content }: DraftFile): Promise<DraftFile['upload']> => {
    const { session, activity } = inputsRef.current;
    if (session === null || content === undefined) return 'failed';
    // Something the person asked for, whose bytes a reload would lose. Counted across a lock too.
    const endActivity = activity.begin({ effect: 'write', priority: 'user' });
    try {
      await session.files.put(id, content);
      return 'uploaded';
    } catch (error) {
      return error instanceof VaultApiError && error.code === 'STORAGE_FULL'
        ? 'storage-full'
        : 'failed';
    } finally {
      endActivity();
    }
  };

  /** Uploads one file of an opening, and says how it went on its chip while that opening is on screen. */
  const startUpload = async (opening: ComposerOpening, file: DraftFile) => {
    const isCurrent = editor.watchSession();
    const uploading = upload(file);
    opening.uploads.set(file.id, uploading);
    const outcome = await uploading;
    if (!isCurrent() || !editor.isOpen(opening)) return;
    editor.editDraft(current => ({
      ...current,
      attachments: current.attachments.map(attachment =>
        attachment.id === file.id ? { ...attachment, upload: outcome } : attachment,
      ),
    }));
  };

  const startUploads = (opening: ComposerOpening, files: readonly DraftFile[]) => {
    for (const file of files) {
      if (file.upload === 'uploading') void startUpload(opening, file);
    }
  };

  return {
    startUploads,

    attach: (added: readonly Attachment[]) => {
      const opening = editor.currentOpening();
      if (opening === null) return;
      const files = added.map(file =>
        draftFileOfSeed(file, { isDemoSend: inputsRef.current.demo }),
      );
      const addedNames = new Set(added.map(({ name }) => name));
      editor.editDraft(current => ({
        ...current,
        // The same filename twice is a re-pick.
        attachments: [...current.attachments.filter(({ name }) => !addedNames.has(name)), ...files],
      }));
      startUploads(opening, files);
    },

    /**
     * The record that named the file may come back with another device's version, so R2 keeps it;
     * once nothing names it, collection takes it.
     */
    detach: (fileId: string) =>
      editor.editDraft(current => ({
        ...current,
        attachments: current.attachments.filter(({ id }) => id !== fileId),
      })),

    retryUpload: (fileId: string) => {
      const opening = editor.currentOpening();
      const failed = editor.currentDraft()?.attachments.find(({ id }) => id === fileId);
      if (opening === null || failed === undefined) return;
      const retried: DraftFile = { ...failed, id: crypto.randomUUID(), upload: 'uploading' };
      editor.editDraft(current => ({
        ...current,
        attachments: current.attachments.map(file => (file.id === fileId ? retried : file)),
      }));
      startUploads(opening, [retried]);
    },
  };
};

export const useAttachmentUploads = (editor: ComposerEditor, inputs: UploadInputs) => {
  const inputsRef = useLatestRef(inputs);
  const [uploads] = useState(() => createAttachmentUploads(editor, inputsRef));
  return uploads;
};
