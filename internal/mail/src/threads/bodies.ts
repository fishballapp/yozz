import { DEFAULT_MAX_LITERAL_BYTES } from '@yozz.app/imap';
import PostalMime, { type Email } from 'postal-mime';
import {
  bail,
  errFail,
  type MailConnectionFailure,
  ok,
  type Result,
  type RunTask,
  runSafe,
  unwrap,
} from '../connection.ts';
import { attachmentKindOf } from './attachments.ts';
import { MAX_CACHED_BODY_BYTES } from './body-state.ts';
import { type TxtLookup, verifySender } from './dkim.ts';
import { tryFastMime } from './fast-mime.ts';
import { htmlHasWordsTextLacks, htmlToText } from './html-text.ts';
import { isPathologicalHtml } from './html-tree.ts';
import { inlineCidImages } from './inline-images.ts';
import {
  type Attachment,
  type Folder,
  type Location,
  renumberedText,
  toParagraphs,
} from './thread.ts';
import { type Unsubscribe, unsubscribeOf } from './unsubscribe.ts';

export { htmlHasWordsTextLacks, htmlToText } from './html-text.ts';

export type FetchedBody = {
  readonly paragraphs: string[];
  /** `paragraphs` is the sender's `text/plain` part, not a reduction of the HTML. */
  readonly hasTextPart: boolean;
  /** The sender's text part is shown but the HTML part has words it lacks (`htmlHasWordsTextLacks`). */
  readonly htmlSaysMore: boolean;
  /** `cid:` images inlined as `data:` URIs. Sanitized at render, not here. */
  readonly html?: string;
  /** A CID allocation ceiling left one or more inline images unavailable. */
  readonly inlineImagesTruncated: boolean;
  readonly attachments: Attachment[];
  /**
   * What the message's `List-Unsubscribe` offers, or null when it offers nothing we act on. Always
   * present, so a body cached before it was kept is refetched rather than read as "no offer".
   */
  readonly unsubscribe: Unsubscribe | null;
  /**
   * The From address a DKIM signature vouches for and the domain that signed it, or null. A property
   * of the message, not of the mailbox that received the copy; `senderCheckOf` compares `from` with
   * the address the reader shows. Always a settled answer: a body that is still being checked is an
   * `OpenedBody`, and only becomes a `FetchedBody` (the one the cache keeps) once the check is in.
   */
  readonly dkim: { readonly from: string; readonly domain: string } | null;
};

/** What a sender check came to. */
export type SenderOutcome = {
  readonly dkim: FetchedBody['dkim'];
  /**
   * False when a key lookup got no answer (`lookup-failed`): the sender may well be signed, so the
   * body shows as not verified for now and is never kept, and the next open checks it again.
   */
  readonly isFinal: boolean;
};

/** A body readable at once, with its sender check still on its way. `check` never rejects. */
export type OpenedBody = {
  readonly body: Omit<FetchedBody, 'dkim'>;
  readonly check: Promise<SenderOutcome>;
};

// RFC822.SIZE is checked before BODY.PEEK[], then the received byte count again before parsing.
const MAX_RAW_MESSAGE_BYTES = DEFAULT_MAX_LITERAL_BYTES;
const TOO_LARGE = 'Message is too large to open safely';
/** Markup beyond this becomes the bounded text fallback. */
const MAX_HTML_BODY_CODE_UNITS = 2 * 1024 * 1024;

type DecodedMessage = {
  readonly text?: string | undefined;
  readonly html?: string | undefined;
  readonly listUnsubscribe: string | undefined;
  readonly parts: Email['attachments'];
};

const decodeMessage = async (raw: Uint8Array): Promise<DecodedMessage> => {
  const fastBody = tryFastMime(raw);
  if (fastBody !== null) return { ...fastBody, parts: [] };
  const { text, html, headers, attachments } = await PostalMime.parse(raw);
  return {
    text,
    html,
    // The first header wins: RFC 2369 allows one, and a duplicate is the sender's mistake.
    listUnsubscribe: headers.find(({ key }) => key === 'list-unsubscribe')?.value,
    parts: attachments,
  };
};

const attachmentOf = ({ filename, mimeType, content }: Email['attachments'][number]) => {
  // `content` is a string only under `attachmentEncoding: 'base64'`, never set here. `slice()`
  // makes the `ArrayBuffer`-backed copy `Blob` can take.
  const bytes =
    typeof content === 'string'
      ? new TextEncoder().encode(content)
      : new Uint8Array(content).slice();
  return {
    name: filename ?? 'attachment',
    size: bytes.byteLength,
    kind: attachmentKindOf(mimeType),
    mimeType,
    content: bytes,
  };
};

const isBlank = (text: string | undefined) => text === undefined || !/\S/.test(text);

/** The message's own content: everything `FetchedBody` holds but the check of who sent it. */
const contentOf = async (raw: Uint8Array): Promise<OpenedBody['body']> => {
  const { text, html, listUnsubscribe, parts } = await decodeMessage(raw);
  // The text part stays even when HTML renders: it is the snippet and the fallback.
  const senderText = text === undefined || isBlank(text) ? null : text;
  // A blank, oversized or pathologically nested HTML part falls through to text. CID expansion has its own ceiling.
  const isHtmlPresent = html !== undefined && !isBlank(html);
  const isHtmlPathological = isHtmlPresent && isPathologicalHtml(html);
  const isHtmlShown =
    isHtmlPresent && html.length <= MAX_HTML_BODY_CODE_UNITS && !isHtmlPathological;
  const inlined = isHtmlShown ? inlineCidImages(html, parts) : null;
  return {
    paragraphs: toParagraphs(
      senderText ?? htmlToText(html?.slice(0, MAX_HTML_BODY_CODE_UNITS) ?? ''),
    ),
    hasTextPart: senderText !== null,
    htmlSaysMore:
      senderText !== null &&
      (isHtmlPathological || (isHtmlShown && htmlHasWordsTextLacks(senderText, html))),
    ...(inlined && { html: inlined.html }),
    inlineImagesTruncated: inlined?.isTruncated ?? false,
    // A `cid:`-referenced part is an HTML body's image, not an attachment.
    attachments: parts.filter(({ related }) => related !== true).map(attachmentOf),
    unsubscribe: unsubscribeOf(listUnsubscribe),
  };
};

const checkSender = async (raw: Uint8Array, lookupTxt: TxtLookup): Promise<SenderOutcome> => {
  const verdict = await verifySender(raw, lookupTxt);
  return {
    dkim: verdict.status === 'verified' ? { from: verdict.from, domain: verdict.domain } : null,
    isFinal: !(verdict.status === 'unverified' && verdict.reason === 'lookup-failed'),
  };
};

/**
 * The body as soon as it is parsed, and the sender check beside it, started first so the two
 * overlap. A caller that shows the body must show the check as pending until `dkim` settles.
 */
export const openBody = async (raw: Uint8Array, lookupTxt: TxtLookup): Promise<OpenedBody> => {
  if (raw.byteLength > MAX_RAW_MESSAGE_BYTES) throw new Error(TOO_LARGE);
  // `verifySender` is total, so this promise never rejects, even when the parse below throws.
  const check = checkSender(raw, lookupTxt);
  return { body: await contentOf(raw), check };
};

/**
 * The whole body, check included: for a caller that reads once and cannot show a check pending.
 * `isFinal` says whether the body may be kept.
 */
export const parseBody = async (raw: Uint8Array, lookupTxt: TxtLookup) => {
  const { body, check } = await openBody(raw, lookupTxt);
  const { dkim, isFinal } = await check;
  return { body: { ...body, dkim }, isFinal };
};

const openRaw = async (
  raw: Uint8Array,
  lookupTxt: TxtLookup,
): Promise<Result<OpenedBody, MailConnectionFailure>> => {
  try {
    return ok(await openBody(raw, lookupTxt));
  } catch (error) {
    return errFail(error instanceof Error ? error.message : String(error));
  }
};

/** Why a message of this size is not fetched, or null when it may be. */
const sizeRefusalOf = (expectedRawSize: number | undefined): string | null => {
  if (expectedRawSize === undefined) return null;
  if (!Number.isSafeInteger(expectedRawSize) || expectedRawSize < 0) {
    return 'Message size is unavailable';
  }
  return expectedRawSize > MAX_RAW_MESSAGE_BYTES ? TOO_LARGE : null;
};

const fetchRawFromFolder = async (
  run: RunTask,
  folderName: string,
  uid: number,
  expectedRawSize: number | undefined,
  {
    expectedUidValidity,
    isFreshSelect = false,
  }: {
    readonly expectedUidValidity?: { readonly folder: Folder; readonly value: number };
    readonly isFreshSelect?: boolean | undefined;
  } = {},
): Promise<Result<Uint8Array<ArrayBuffer>, MailConnectionFailure>> => {
  const sizeRefusal = sizeRefusalOf(expectedRawSize);
  if (sizeRefusal !== null) return errFail(sizeRefusal);
  const raw = await runSafe(
    run,
    { priority: 'user', effect: 'read', retry: true },
    async client => {
      const selected = unwrap(
        isFreshSelect
          ? await client.ensureSelected(folderName, { isFresh: true })
          : await client.ensureSelected(folderName),
      );
      if (expectedUidValidity && selected.uidValidity !== expectedUidValidity.value) {
        bail({ kind: 'error', detail: renumberedText(expectedUidValidity.folder) });
      }
      return unwrap(await client.fetchRaw(uid));
    },
  );
  if (!raw.ok) return raw;
  // `slice()` gives an `ArrayBuffer`-backed copy that `Blob` can take directly.
  return raw.value.byteLength > MAX_RAW_MESSAGE_BYTES ? errFail(TOO_LARGE) : ok(raw.value.slice());
};

/** Fetch one message on the mailbox's live connection and open it: the body now, its check to follow. */
export const fetchOpenBody = async (
  run: RunTask,
  /** The IMAP folder name the uid belongs to, from the folder's sync mark. */
  folderName: string,
  uid: number,
  expectedRawSize: number | undefined,
  lookupTxt: TxtLookup,
) => {
  const raw = await fetchRawFromFolder(run, folderName, uid, expectedRawSize);
  // Opened after the task: the connection is not held while DNS answers.
  return raw.ok ? openRaw(raw.value, lookupTxt) : raw;
};

/** The cache this was fetched for: what it is told of the copy's folder, and where a body is kept. */
type BodyFolderCache = {
  readonly getSync: () => Promise<{ readonly name: string; readonly uidValidity: number } | null>;
  readonly putBody: (uid: number, body: FetchedBody) => Promise<void>;
};

export const isCacheableBodySize = (rawByteLength: number, expectedRawSize: number | undefined) =>
  rawByteLength <= MAX_CACHED_BODY_BYTES &&
  (expectedRawSize ?? rawByteLength) <= MAX_CACHED_BODY_BYTES;

/**
 * Fetches the untouched raw RFC 5322 bytes (`BODY.PEEK[]`) of one server copy under both its cached
 * folder mark and the live `SELECT` `UIDVALIDITY` (rejecting null or mismatched validity): a stale
 * uid may now name other mail.
 */
export const fetchRawAt = async (
  run: RunTask,
  folderCache: Pick<BodyFolderCache, 'getSync'>,
  copy: Omit<Location, 'mailbox'>,
  expectedRawSize: number | undefined = copy.rawSize,
  { isFreshSelect }: { readonly isFreshSelect?: boolean } = {},
) => {
  const { folder, uidValidity, uid } = copy;
  const syncMark = await folderCache.getSync();
  if (syncMark === null) return errFail(`${folder} has not synced`);
  if (syncMark.uidValidity !== uidValidity) return errFail(renumberedText(folder));
  return fetchRawFromFolder(run, syncMark.name, uid, expectedRawSize, {
    expectedUidValidity: { folder, value: uidValidity },
    isFreshSelect,
  });
};

/**
 * `fetchBodyAt` for a reader that shows the body at once. The cache keeps a body with its check
 * settled and final, never half of one, so it is written when `check` lands; a tab closed before
 * then, or a lookup that got no answer, leaves nothing, and the next open fetches the message again.
 */
export const fetchOpenBodyAt = async (
  run: RunTask,
  folderCache: BodyFolderCache,
  copy: Omit<Location, 'mailbox'>,
  expectedRawSize: number | undefined,
  lookupTxt: TxtLookup,
  /** The cache this was fetched for has been cleared since (a lock, an address removed): keep nothing. */
  isStale: () => boolean = () => false,
) => {
  const sizeHint = copy.rawSize ?? expectedRawSize;
  const raw = await fetchRawAt(run, folderCache, copy, sizeHint);
  if (!raw.ok) return raw;
  const opened = await openRaw(raw.value, lookupTxt);
  if (opened.ok && isCacheableBodySize(raw.value.byteLength, sizeHint)) {
    const { body, check } = opened.value;
    void (async () => {
      const { dkim, isFinal } = await check;
      // Best effort, and judged when the check lands: the cache may have been cleared meanwhile.
      if (isFinal && !isStale()) {
        await folderCache.putBody(copy.uid, { ...body, dkim }).catch(() => {});
      }
    })();
  }
  return opened;
};

/** The body of one copy, whole: waits for the sender check `fetchOpenBodyAt` leaves pending. */
export const fetchBodyAt = async (
  run: RunTask,
  folderCache: BodyFolderCache,
  copy: Omit<Location, 'mailbox'>,
  expectedRawSize: number | undefined,
  lookupTxt: TxtLookup,
  isStale: () => boolean = () => false,
): Promise<Result<FetchedBody, MailConnectionFailure>> => {
  const opened = await fetchOpenBodyAt(run, folderCache, copy, expectedRawSize, lookupTxt, isStale);
  if (!opened.ok) return opened;
  const { body, check } = opened.value;
  const { dkim } = await check;
  return ok({ ...body, dkim });
};
