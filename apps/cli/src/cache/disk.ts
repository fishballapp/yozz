import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ImapMessageSummary } from '@yozz.app/imap';
import type { FetchedBody } from '@yozz.app/mail/threads/bodies';
import type { FolderCache, FolderPreview, MailCache } from '@yozz.app/mail/threads/cache';
import { FOLDERS, type Folder } from '@yozz.app/mail/threads/thread';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import { UsageError } from '../errors.ts';
import { decodeFile, encodeFile, encodeFrame, makeRecordSealer } from './frame-codec.ts';
import * as Records from './records.ts';

export type { FoundCopy } from './records.ts';

// One mailbox's mail cache, in its own directory, every byte sealed (`frame-codec.ts`):
//
//   <folder>.bin                             framed. The folder's record, then summaries and the
//                                            previews of bodies, patched on it
//   bodies/<folder>-<uidValidity>-<uid>.bin  framed. Up to 64 bodies, a frame each, tagged by uid; the
//                                            uid in the name is the first the file can hold
//   account.bin                              one record: when the mailbox last synced
//   found.bin                                one record: where searches found mail outside the window
//   snapshot.bin                             one record: the vault snapshot it last took in or wrote
//
// A legacy cache has one record in each folder file and one body in each body file, each still
// sealed under its file's name. Both are read; a body file is left as it is until it is written.
//
// A file that does not open, or no longer decodes, is deleted and read as absent, and the next sync
// rebuilds it. A file the disk will not read or write is the person's to fix: a `UsageError`, never
// a defect.
//
// `node:fs`, synchronously, not Effect's `FileSystem`: a command reads and writes a handful of small
// files in a row, and a trip through the thread pool for each is most of what that costs.
//
// ponytail: two `yozz` runs syncing one mailbox at once each write whole files, so the last one
// wins a folder and the other's newest mail is fetched again by the next sync. Un-park if a cache is
// ever seen to lose mail for good.

// The file keeps its old name, so a cache written before the rename still reads.
const SYNCED_AT_FILE = 'account.bin';
const FOUND_FILE = 'found.bin';
const SNAPSHOT_FILE = 'snapshot.bin';
const BODIES_DIRECTORY = 'bodies';

/** How many found copies a mailbox remembers, the newest found kept: a few searches' worth. */
const FOUND_KEPT = 2_000;

/** How many uids share a body file. Part of the format: it decides where a body is looked for. */
const BODIES_PER_FILE = 64;

/** How many frames a folder file grows to before it is written whole again. */
const FOLDER_FRAMES_MAX = 8;

/** What a folder file's frames hold, by tag: the whole record first, then patches on it. */
const WHOLE_FOLDER = 0;
const SUMMARIES_PATCH = 1;
const PREVIEW_PATCH = 2;

/** How many files stay open for appending at once. */
const OPEN_FILES_MAX = 8;

const CREATE_NEW = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
const APPEND = fs.constants.O_WRONLY | fs.constants.O_APPEND;

const EMPTY_FOLDER: Records.FolderRecord = { sync: null, summaries: [], previews: [] };

const errorCodeOf = (error: unknown) =>
  error instanceof Error && 'code' in error ? error.code : undefined;

/** For a clean-up whose own failure says nothing the failure it follows does not. */
const ignoringErrors = (cleanUp: () => void) => {
  try {
    cleanUp();
  } catch {}
};

/** The mail-cache promises reject with the CLI's own `UsageError`; anything else is a fault. */
export const usingCache = <A>(
  thunk: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, UsageError> =>
  Effect.tryPromise(thunk).pipe(
    Effect.catchTag('UnknownError', ({ cause }) =>
      cause instanceof UsageError ? Effect.fail(cause) : Effect.die(cause),
    ),
  );

// ── files ─────────────────────────────────────────────────────────────────────────────────────

/** The files under `root`, by name from there. Every failure is a `UsageError` naming `root`. */
const makeCacheFiles = (root: string) => {
  const unusable = (verb: 'read' | 'written', error: unknown) =>
    new UsageError({
      message: `The mail cache can't be ${verb} at ${root}: ${error instanceof Error ? error.message : String(error)}`,
    });
  const writing = <A>(write: () => A): A => {
    try {
      return write();
    } catch (error) {
      throw unusable('written', error);
    }
  };
  const pathOf = (name: string) => path.join(root, name);

  const readyDirectories = new Set<string>();
  const ensureDirectoryOf = (file: string) => {
    const directory = path.dirname(file);
    if (readyDirectories.has(directory)) return;
    writing(() => {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.chmodSync(directory, 0o700);
    });
    readyDirectories.add(directory);
  };

  /** The files known to have a header, so a frame can go on the end without reading them. */
  const framed = new Set<string>();

  // A sync appends to the same few files in bursts, so those stay open until the burst is over.
  const descriptors = new Map<string, number>();
  let isClosingScheduled = false;
  const close = (name: string) => {
    const descriptor = descriptors.get(name);
    if (descriptor === undefined) return;
    descriptors.delete(name);
    ignoringErrors(() => fs.closeSync(descriptor));
  };
  const closeAll = () => {
    isClosingScheduled = false;
    for (const name of [...descriptors.keys()]) close(name);
  };
  const keepOpen = (name: string, descriptor: number) => {
    const [oldest] = descriptors.keys();
    if (descriptors.size >= OPEN_FILES_MAX && oldest !== undefined) close(oldest);
    descriptors.set(name, descriptor);
    if (isClosingScheduled) return;
    isClosingScheduled = true;
    setTimeout(closeAll, 0).unref();
  };
  const openAndWrite = (name: string, bytes: Uint8Array, flags: number) => {
    const descriptor = fs.openSync(pathOf(name), flags, 0o600);
    try {
      fs.writeSync(descriptor, bytes);
    } catch (error) {
      ignoringErrors(() => fs.closeSync(descriptor));
      throw error;
    }
    keepOpen(name, descriptor);
  };

  const temporaryPrefix = randomBytes(8).toHex();
  let temporaryCount = 0;
  /** Writes the whole file beside its place and renames it in, so a reader sees the old or the new. */
  const replace = (name: string, bytes: Uint8Array) => {
    const file = pathOf(name);
    ensureDirectoryOf(file);
    temporaryCount += 1;
    const temporary = path.join(
      path.dirname(file),
      `.${path.basename(file)}.${temporaryPrefix}${temporaryCount}.tmp`,
    );
    writing(() => {
      try {
        fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, file);
      } catch (error) {
        ignoringErrors(() => fs.rmSync(temporary, { force: true }));
        throw error;
      }
    });
  };

  /** Writes a framed file that is not there yet, and leaves it open; `false` when it is there. */
  const createFramed = (name: string, tag: number, sealed: Uint8Array): boolean => {
    ensureDirectoryOf(pathOf(name));
    try {
      openAndWrite(name, encodeFile(tag, sealed), CREATE_NEW);
    } catch (error) {
      if (errorCodeOf(error) === 'EEXIST') return false;
      throw unusable('written', error);
    }
    framed.add(name);
    return true;
  };

  const read = (name: string): Buffer | null => {
    try {
      return fs.readFileSync(pathOf(name));
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return null;
      throw unusable('read', error);
    }
  };

  return {
    read,
    replace,
    remove: (name: string) => {
      close(name);
      framed.delete(name);
      writing(() => fs.rmSync(pathOf(name), { force: true }));
    },
    /** What the file holds by its frames; null when there is none. */
    readFramed: (name: string) => {
      const bytes = read(name);
      if (bytes === null) return null;
      const decoded = decodeFile(bytes);
      if (decoded.kind === 'framed') framed.add(name);
      return decoded;
    },
    isFramed: (name: string) => framed.has(name),
    isOpen: (name: string) => descriptors.has(name),
    /** Makes the file one frame, whatever it held. */
    replaceFramed: (name: string, tag: number, sealed: Uint8Array) => {
      close(name);
      if (!framed.has(name) && createFramed(name, tag, sealed)) return;
      replace(name, encodeFile(tag, sealed));
      framed.add(name);
    },
    createFramed,
    /** Puts one more frame on the end of a file that has its header. */
    appendFrame: (name: string, tag: number, sealed: Uint8Array) => {
      const frame = encodeFrame(tag, sealed);
      const descriptor = descriptors.get(name);
      if (descriptor === undefined) return writing(() => openAndWrite(name, frame, APPEND));
      try {
        fs.writeSync(descriptor, frame);
      } catch (error) {
        close(name);
        throw unusable('written', error);
      }
    },
    clear: () => {
      closeAll();
      writing(() => fs.rmSync(root, { recursive: true, force: true }));
      readyDirectories.clear();
      framed.clear();
    },
  };
};

// ── records ───────────────────────────────────────────────────────────────────────────────────

const withSummaries = (
  folder: Records.FolderRecord,
  patch: readonly ImapMessageSummary[],
): Records.FolderRecord => {
  if (folder.summaries.length === 0) return { ...folder, summaries: [...patch] };
  const byUid = new Map(folder.summaries.map(summary => [summary.uid, summary]));
  for (const summary of patch) byUid.set(summary.uid, summary);
  return { ...folder, summaries: [...byUid.values()] };
};

const withPreview = (
  folder: Records.FolderRecord,
  preview: FolderPreview,
): Records.FolderRecord => {
  const index = folder.previews.findIndex(({ uid }) => uid === preview.uid);
  return {
    ...folder,
    previews: index === -1 ? [...folder.previews, preview] : folder.previews.with(index, preview),
  };
};

/** A folder with a patch frame's record put on it, by the frame's tag; null for another shape. */
const PATCHES: Readonly<
  Record<number, (folder: Records.FolderRecord, value: unknown) => Records.FolderRecord | null>
> = {
  [SUMMARIES_PATCH]: (folder, value) => {
    const summaries = Records.decodeSummaries(value);
    return summaries === null ? null : withSummaries(folder, summaries);
  },
  [PREVIEW_PATCH]: (folder, value) => {
    const preview = Records.decodePreview(value);
    return preview === null ? null : withPreview(folder, preview);
  },
};

/** The first uid of those sharing a body file with `uid`. */
const firstUidOfBodyFile = (uid: number) => uid - ((uid - 1) % BODIES_PER_FILE);

/** One mailbox's cache under `dir`, sealed with `key`. */
export const mailboxCache = ({
  dir,
  key,
  mailbox,
}: Readonly<{ dir: string; key: CryptoKey; mailbox: string }>) =>
  Effect.sync(() => {
    const files = makeCacheFiles(dir);
    const { seal, unseal } = makeRecordSealer({ key, mailbox });

    /** A file of this mailbox's failed to open this run, so what the cache holds is not what synced. */
    let isDamaged = false;

    const openRecord = async <A>(
      name: string,
      sealed: Uint8Array,
      decode: (value: unknown) => A | null,
    ): Promise<A | null> => {
      const text = await unseal(name, sealed);
      if (text === null) return null;
      try {
        return decode(JSON.parse(text));
      } catch {
        return null;
      }
    };
    /** What a file that is one record holds, or null when it is missing or was dropped as unreadable. */
    const readRecord = async <A>(
      name: string,
      decode: (value: unknown) => A | null,
    ): Promise<A | null> => {
      const sealed = files.read(name);
      if (sealed === null) return null;
      const record = await openRecord(name, sealed, decode);
      if (record === null) files.remove(name);
      return record;
    };
    const writeRecord = async (name: string, text: string) =>
      files.replace(name, await seal(name, text));

    /** The frames of each body file read or written this run, sealed, by uid. */
    const bodyFrames = new Map<string, Map<number, Uint8Array>>();

    const folderCache = (folder: Folder) => {
      const folderFile = `${folder}.bin`;
      /** The folder as this run last read or wrote it; a lazy cache is the point. */
      let held: Records.FolderRecord | null = null;
      let loading: Promise<Records.FolderRecord> | null = null;
      /** How many frames the folder file has. */
      let frameCount = 0;
      let lastWrite: Promise<unknown> = Promise.resolve();

      /** The folder of a framed or legacy file; null when any part of it does not open. */
      const openFolder = async (
        file: NonNullable<ReturnType<typeof files.readFramed>>,
      ): Promise<Records.FolderRecord | null> => {
        if (file.kind === 'damaged') return null;
        if (file.kind === 'legacy') {
          return openRecord(folderFile, file.sealed, Records.decodeFolder);
        }
        const [whole, ...patches] = file.frames;
        if (whole === undefined) return null;
        let opened = await openRecord(folderFile, whole.sealed, Records.decodeFolder);
        for (const { tag, sealed } of patches) {
          const folderSoFar = opened;
          const applyPatch = PATCHES[tag];
          if (folderSoFar === null || applyPatch === undefined) return null;
          opened = await openRecord(folderFile, sealed, value => applyPatch(folderSoFar, value));
        }
        if (opened !== null) frameCount = file.frames.length;
        return opened;
      };
      const loadFolder = async (): Promise<Records.FolderRecord> => {
        const file = files.readFramed(folderFile);
        if (file === null) return EMPTY_FOLDER;
        const opened = await openFolder(file);
        if (opened !== null) return opened;
        // Any other file is only fetched again; this one held what the sync read.
        isDamaged = true;
        files.remove(folderFile);
        return EMPTY_FOLDER;
      };
      const current = (): Promise<Records.FolderRecord> => {
        if (held !== null) return Promise.resolve(held);
        if (loading === null) {
          loading = loadFolder()
            .then(loaded => {
              held = loaded;
              return loaded;
            })
            .finally(() => {
              loading = null;
            });
        }
        return loading;
      };

      /** One write at a time, each seeing what the one before it left. */
      const inTurn = (write: () => Promise<void>): Promise<void> => {
        const written = lastWrite.then(write);
        lastWrite = written.catch(() => {});
        return written;
      };
      const writeWhole = async (next: Records.FolderRecord) => {
        const sealed = await seal(folderFile, JSON.stringify(next));
        files.replaceFramed(folderFile, WHOLE_FOLDER, sealed);
        frameCount = 1;
        held = next;
      };
      /** Puts a patch on the end of the folder's file, which then holds `next`. */
      const appendPatch = async (tag: number, patch: unknown, next: Records.FolderRecord) => {
        files.appendFrame(folderFile, tag, await seal(folderFile, JSON.stringify(patch)));
        frameCount += 1;
        held = next;
      };
      const canAppendPatch = () => frameCount > 0 && frameCount < FOLDER_FRAMES_MAX;
      const update = (change: (folder: Records.FolderRecord) => Records.FolderRecord) =>
        inTurn(async () => writeWhole(change(await current())));

      /** The name a body is sealed under, and its file's in a legacy cache. */
      const bodyName = (uidValidity: number, uid: number) =>
        path.join(BODIES_DIRECTORY, `${folder}-${uidValidity}-${uid}.bin`);
      /** The frames of a body file, or the one body of a legacy one; null when there is none. */
      const loadBodyFile = (file: string) => {
        const decoded = files.readFramed(file);
        if (decoded === null) return null;
        if (decoded.kind === 'legacy') return decoded;
        if (decoded.kind === 'damaged') {
          files.remove(file);
          return null;
        }
        const frames = new Map<number, Uint8Array>(
          decoded.frames.map(({ tag: uid, sealed }) => [uid, sealed]),
        );
        bodyFrames.set(file, frames);
        return { kind: 'framed' as const, frames };
      };

      const readBody = async (uidValidity: number, uid: number): Promise<FetchedBody | null> => {
        const name = bodyName(uidValidity, uid);
        const firstUid = firstUidOfBodyFile(uid);
        const file = bodyName(uidValidity, firstUid);
        const frames = (() => {
          const known = bodyFrames.get(file);
          if (known !== undefined) return known;
          const loaded = loadBodyFile(file);
          return loaded?.kind === 'framed' ? loaded.frames : null;
        })();
        const sealed = frames?.get(uid);
        if (frames !== null && sealed !== undefined) {
          const body = await openRecord(name, sealed, Records.decodeBody);
          if (body === null) frames.delete(uid);
          return body;
        }
        // A legacy cache has it in a file of its own, which for the first uid is the shared one's name.
        if (frames !== null && uid === firstUid) return null;
        return readRecord(name, Records.decodeBody);
      };
      const writeBody = async (uidValidity: number, uid: number, body: FetchedBody) => {
        const file = bodyName(uidValidity, firstUidOfBodyFile(uid));
        const sealed = await seal(bodyName(uidValidity, uid), Records.encodeBody(body));
        const isCreated = !files.isFramed(file) && files.createFramed(file, uid, sealed);
        if (!isCreated) {
          const isFramed = files.isFramed(file) || loadBodyFile(file)?.kind === 'framed';
          // A legacy file's one body gives way, and is fetched again.
          const write = isFramed ? files.appendFrame : files.replaceFramed;
          write(file, uid, sealed);
        }
        const frames = bodyFrames.get(file) ?? new Map<number, Uint8Array>();
        bodyFrames.set(file, frames);
        frames.set(uid, sealed);
      };

      const cache: FolderCache = {
        getSync: async () => (await current()).sync,
        putSync: sync =>
          update(({ sync: previous, summaries, previews }) => ({
            sync,
            summaries,
            // A uid names a body only under the UIDVALIDITY it was read under.
            previews:
              previous !== null && previous.uidValidity !== sync.uidValidity ? [] : previews,
          })),
        listSummaries: async () => (await current()).summaries,
        putSummaries: patch =>
          inTurn(async () => {
            const next = withSummaries(await current(), patch);
            // Only while a sync is writing this file: a patch is cheap to add and dear to read, so a
            // file that has rested is written whole.
            const isWorthPatching = patch.length > 0 && files.isOpen(folderFile);
            if (!isWorthPatching || !canAppendPatch()) return writeWhole(next);
            return appendPatch(SUMMARIES_PATCH, patch, next);
          }),
        deleteSummaries: uids => {
          const gone = new Set(uids);
          return update(record => ({
            ...record,
            summaries: record.summaries.filter(({ uid }) => !gone.has(uid)),
          }));
        },
        updateSummaries: (uids, change) => {
          const changing = new Set(uids);
          return update(record => ({
            ...record,
            summaries: record.summaries.map(summary =>
              changing.has(summary.uid) ? change(summary) : summary,
            ),
          }));
        },
        getBody: async uid => {
          const { sync } = await current();
          return sync === null ? null : readBody(sync.uidValidity, uid);
        },
        // From the previews: a body file also holds its mail's attachments, which would all be read.
        listBodyUids: async () => new Set((await current()).previews.map(({ uid }) => uid)),
        listPreviews: async () => (await current()).previews,
        putBody: async (uid, body) => {
          const { sync } = await current();
          // A folder with no mark has nothing a uid could be read under.
          if (sync === null) return;
          await writeBody(sync.uidValidity, uid, body);
          await inTurn(async () => {
            const preview: FolderPreview = { uid, paragraphs: body.paragraphs };
            const next = withPreview(await current(), preview);
            if (!canAppendPatch()) return writeWhole(next);
            return appendPatch(PREVIEW_PATCH, preview, next);
          });
        },
      };
      // A sync holds on to this object across a clear, so the clear empties it rather than replacing it.
      const forget = () => {
        held = null;
        frameCount = 0;
      };
      return { cache, forget };
    };

    const folders = new Map<Folder, ReturnType<typeof folderCache>>();
    const mail: MailCache = {
      folder: folder => {
        const existing = folders.get(folder);
        if (existing !== undefined) return existing.cache;
        const created = folderCache(folder);
        folders.set(folder, created);
        return created.cache;
      },
      getSnapshotDigest: () => readRecord(SNAPSHOT_FILE, Records.decodeSnapshotDigest),
      putSnapshotDigest: digest => writeRecord(SNAPSHOT_FILE, Records.encodeSnapshotDigest(digest)),
      clear: async () => {
        files.clear();
        bodyFrames.clear();
        for (const { forget } of folders.values()) forget();
      },
    };

    const readFoundCopies = async () =>
      (await readRecord(FOUND_FILE, Records.decodeFoundCopies)) ?? [];
    const writeFoundCopies = (found: readonly Records.FoundCopy[]) =>
      writeRecord(FOUND_FILE, Records.encodeFoundCopies(found));

    return {
      mail,
      /**
       * When the mailbox's last sync that landed started; none when a folder's file did not open,
       * which the next sync rebuilds. A body that does not open is only fetched again.
       */
      syncedAt: usingCache(async () => {
        const [syncedAt] = await Promise.all([
          readRecord(SYNCED_AT_FILE, Records.decodeSyncedAt),
          // Opens every folder's file, so a damaged one is known by now.
          ...FOLDERS.map(folder => mail.folder(folder).getSync()),
        ]);
        return isDamaged || syncedAt === null ? Option.none<number>() : Option.some(syncedAt);
      }),
      /** A sync landed: what the cache holds is what it read. */
      setSyncedAt: (syncedAt: number) =>
        usingCache(async () => {
          await writeRecord(SYNCED_AT_FILE, Records.encodeSyncedAt(syncedAt));
          isDamaged = false;
        }),
      /** What the cache holds may not be where the mail is: the next read syncs first. */
      markStale: usingCache(async () => files.remove(SYNCED_AT_FILE)),
      /**
       * Where searches found mail outside the cached window, so following one up fetches it by uid
       * instead of searching for it again. A copy found again replaces the one before it.
       */
      found: {
        remember: (copies: readonly Records.FoundCopy[]) =>
          usingCache(async () => {
            if (copies.length === 0) return;
            const keyOf = ({ messageId, folder }: Records.FoundCopy) => `${folder}\n${messageId}`;
            const replaced = new Set(copies.map(keyOf));
            const kept = (await readFoundCopies()).filter(copy => !replaced.has(keyOf(copy)));
            await writeFoundCopies([...kept, ...copies].slice(-FOUND_KEPT));
          }),
        /**
         * Copies a move took from where a search found them: filed where it says they went, or
         * forgotten when it does not say. Answers whether any was found here.
         */
        refile: (
          moves: readonly Readonly<{
            from: Omit<Records.FoundCopy, 'messageId'>;
            to: Omit<Records.FoundCopy, 'messageId'> | null;
          }>[],
        ) =>
          usingCache(async () => {
            const moveOf = ({ folder, uidValidity, uid }: Records.FoundCopy) =>
              moves.find(
                ({ from }) =>
                  from.folder === folder && from.uidValidity === uidValidity && from.uid === uid,
              );
            const found = await readFoundCopies();
            if (!found.some(copy => moveOf(copy) !== undefined)) return false;
            await writeFoundCopies(
              found.flatMap(copy => {
                const move = moveOf(copy);
                if (move === undefined) return [copy];
                return move.to === null ? [] : [{ ...move.to, messageId: copy.messageId }];
              }),
            );
            return true;
          }),
        of: (messageIds: ReadonlySet<string>) =>
          usingCache(async () =>
            (await readFoundCopies()).filter(({ messageId }) => messageIds.has(messageId)),
          ),
      },
    };
  });

export type MailboxCache = Effect.Success<ReturnType<typeof mailboxCache>>;
