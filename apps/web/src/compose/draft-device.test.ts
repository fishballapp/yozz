import type { ComposeDraft } from '@yozz.app/mail/compose/draft';
import { describe, expect, it } from 'vitest';
import { clearDraft, loadDraft, saveDraft } from './draft-device';

const draft: ComposeDraft = {
  startedAsReply: true,
  identityId: 'me@x',
  to: 'a@x',
  cc: '',
  bcc: '',
  subject: 'Re: hi',
  body: 'typed so far',
  inReplyTo: '<1@x>',
  attachments: [],
};

/** Enough of `Storage` for the store: what a browser gives it, over a Map. */
const memoryStorage = (): Storage => {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: key => void map.delete(key),
    clear: () => map.clear(),
  };
};

describe('draft store', () => {
  it('restores the draft for the same intent, without the attachment bytes', () => {
    const storage = memoryStorage();
    saveDraft('u1', 'reply:me@x/inbox/1', draft, storage);
    expect(loadDraft('u1', 'reply:me@x/inbox/1', storage)).toEqual({ ...draft, attachments: [] });
  });

  it('keeps the files R2 holds by reference, a reload losing neither them nor any bytes', () => {
    const storage = memoryStorage();
    const stored = {
      id: 'file-1',
      name: 'f.pdf',
      size: 3,
      kind: 'pdf',
      upload: 'uploaded',
    } as const;
    saveDraft(
      'u1',
      'new',
      {
        ...draft,
        attachments: [
          { ...stored, content: new Uint8Array([1, 2, 3]) },
          // Nothing names an upload still running: R2 may never hold it.
          { ...stored, id: 'file-2', name: 'g.pdf', upload: 'uploading' },
        ],
      },
      storage,
    );
    expect(loadDraft('u1', 'new', storage)?.attachments).toEqual([stored]);
    const serialized = storage.getItem('yozz:draft:u1');
    expect(serialized).not.toBeNull();
    expect(serialized).not.toContain('content');
    expect(serialized).not.toContain('file-2');
  });

  it('restores which record the draft already is, so a reload cannot mint a second one', () => {
    const storage = memoryStorage();
    const saved: ComposeDraft = { ...draft, draftKey: 'k-1', draftId: 'k-1@3' };
    saveDraft('u1', 'new', saved, storage);
    // Without these two the autosave reads a draft with no id, takes its create branch, and files
    // the same message again — once per reload, for as long as you keep reloading.
    expect(loadDraft('u1', 'new', storage)).toMatchObject({ draftKey: 'k-1', draftId: 'k-1@3' });
  });

  it('drops a record that does not parse instead of throwing', () => {
    const storage = memoryStorage();
    storage.setItem('yozz:draft:u1', '{not json');
    expect(loadDraft('u1', 'new', storage)).toBeNull();
    expect(storage.getItem('yozz:draft:u1')).toBeNull();
  });

  it('gives nothing for another intent, another user, or after a clear', () => {
    const storage = memoryStorage();
    saveDraft('u1', 'reply:me@x/inbox/1', draft, storage);
    expect(loadDraft('u1', 'new', storage)).toBeNull();
    expect(loadDraft('u2', 'reply:me@x/inbox/1', storage)).toBeNull();
    clearDraft('u1', storage);
    expect(loadDraft('u1', 'reply:me@x/inbox/1', storage)).toBeNull();
  });
});
