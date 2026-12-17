import { fail, ok, type Result } from '../connection.ts';
import {
  FOLDERS,
  type Folder,
  holdsFolder,
  isJunk,
  isServerCopy,
  type Message,
  type ThreadState,
} from './thread.ts';

/** What one bare word, phrase or operator looks in. */
export type TermField = 'any' | 'from' | 'to' | 'subject';
export type SearchTerm = { readonly field: TermField; readonly text: string };
type InValue = Folder | 'anywhere';
export type SearchQuery = {
  /** All must match within one message. */
  readonly terms: readonly SearchTerm[];
  /** Repeated, a union; so are `mailboxes`. */
  readonly in: readonly InValue[];
  readonly mailboxes: readonly string[];
  readonly isUnread: boolean;
  readonly isStarred: boolean;
  /** Strictly before each of these days. */
  readonly before: readonly Temporal.PlainDate[];
  /** On or after each of these days. */
  readonly after: readonly Temporal.PlainDate[];
};
export type SearchScope<T> = {
  readonly folders: readonly Folder[];
  /** Whose servers to ask: every one, or those `mailbox:` named. */
  readonly mailboxes: readonly T[];
  /** No `mailbox:` narrowed it, so what no login holds (a send-only address's) counts too. */
  readonly isEveryMailbox: boolean;
};

const EMAIL_ADDRESS = /^[^\s@]+@[^\s@]+$/u;
const CALENDAR_DAY = /^(\d{4})([/-])(\d{2})\2(\d{2})$/u;

const dayIn = (text: string): Temporal.PlainDate | null => {
  const match = CALENDAR_DAY.exec(text);
  if (!match) return null;
  const [, year, , month, day] = match;
  try {
    return Temporal.PlainDate.from(`${year}-${month}-${day}`);
  } catch (error) {
    // The right shape for a day no calendar has, such as 2026/02/30.
    if (error instanceof RangeError) return null;
    throw error;
  }
};

/** The query as its tokens are read into it, one at a time. */
type QueryDraft = {
  readonly terms: SearchTerm[];
  readonly in: InValue[];
  readonly mailboxes: string[];
  isUnread: boolean;
  isStarred: boolean;
  readonly before: Temporal.PlainDate[];
  readonly after: Temporal.PlainDate[];
};

/** Reads an operator's value into the query; false refuses it, which leaves the token plain text. */
type OperatorHandler = (query: QueryDraft, value: string) => boolean;

const termIn =
  (field: TermField): OperatorHandler =>
  (query, text) => {
    query.terms.push({ field, text });
    return true;
  };
const dayBound =
  (bound: 'before' | 'after'): OperatorHandler =>
  (query, text) => {
    const day = dayIn(text);
    if (day === null) return false;
    query[bound].push(day);
    return true;
  };

const IN_VALUES: readonly InValue[] = [...FOLDERS, 'anywhere'];

/** A Map, so that `constructor:x` finds no operator. Keys are lowercase. */
const OPERATORS: ReadonlyMap<string, OperatorHandler> = new Map<string, OperatorHandler>([
  ['from', termIn('from')],
  ['to', termIn('to')],
  ['subject', termIn('subject')],
  [
    'in',
    (query, value) => {
      const inValue = IN_VALUES.find(candidate => candidate === value.toLowerCase());
      if (inValue === undefined) return false;
      query.in.push(inValue);
      return true;
    },
  ],
  [
    'mailbox',
    (query, address) => {
      if (!EMAIL_ADDRESS.test(address)) return false;
      query.mailboxes.push(address);
      return true;
    },
  ],
  [
    'is',
    (query, value) => {
      const flag = value.toLowerCase();
      if (flag === 'unread') query.isUnread = true;
      if (flag === 'starred') query.isStarred = true;
      return flag === 'unread' || flag === 'starred';
    },
  ],
  ['before', dayBound('before')],
  ['after', dayBound('after')],
]);

/** `key:value`, `key:"quoted value"`, `"a phrase"` (an unclosed quote runs to the end), or a word. */
const TOKEN = /([^\s":]+):"([^"]*)"?|"([^"]*)"?|(\S+)/gu;

const readToken = (
  query: QueryDraft,
  [token, quotedKey, quotedValue, phrase, word = '']: RegExpExecArray,
) => {
  if (phrase !== undefined) {
    if (phrase.trim()) query.terms.push({ field: 'any', text: phrase });
    return;
  }
  const colonIndex = word.indexOf(':');
  const key = quotedKey ?? word.slice(0, Math.max(colonIndex, 0));
  const value = quotedValue ?? word.slice(colonIndex + 1);
  const isOperator = value.trim() !== '' && OPERATORS.get(key.toLowerCase())?.(query, value);
  if (isOperator) return;
  query.terms.push({ field: 'any', text: quotedKey === undefined ? token : `${key}:${value}` });
};

/** The query language. Total: whatever is not an operator with a value it can take is plain text. */
export const parseQuery = (text: string): SearchQuery => {
  const query: QueryDraft = {
    terms: [],
    in: [],
    mailboxes: [],
    isUnread: false,
    isStarred: false,
    before: [],
    after: [],
  };
  for (const token of text.matchAll(TOKEN)) readToken(query, token);
  return query;
};

/** Something to look for, not only somewhere to look. */
export const hasCriteria = ({ terms, isUnread, isStarred, before, after }: SearchQuery) =>
  terms.length > 0 || isUnread || isStarred || before.length > 0 || after.length > 0;

type Addressed = { readonly address: string };

const foldersAsked = ({ in: inValues }: SearchQuery): readonly Folder[] => {
  if (inValues.length === 0) {
    return FOLDERS.filter(folder => folder !== 'trash' && folder !== 'junk');
  }
  return inValues.includes('anywhere')
    ? FOLDERS
    : FOLDERS.filter(folder => inValues.includes(folder));
};

/**
 * Where a query looks: with no `in:`, every folder but Trash and Junk. An address with no mailbox is
 * an error, since an empty answer would read as having no such mail.
 */
export const resolveScope = <T extends Addressed>(
  query: SearchQuery,
  inbound: readonly T[],
): Result<SearchScope<T>, { readonly message: string }> => {
  const inboundKeys = new Set(inbound.map(({ address }) => address.toLowerCase()));
  const unknown = query.mailboxes.find(address => !inboundKeys.has(address.toLowerCase()));
  if (unknown !== undefined) {
    return fail({
      message: `${unknown} has no mailbox: it is an alias, send-only or not yours, so nothing is held under it. To find mail sent to it, use to:${unknown}`,
    });
  }
  const namedKeys = new Set(query.mailboxes.map(address => address.toLowerCase()));
  const isEveryMailbox = namedKeys.size === 0;
  return ok({
    folders: foldersAsked(query),
    mailboxes: isEveryMailbox
      ? inbound
      : inbound.filter(({ address }) => namedKeys.has(address.toLowerCase())),
    isEveryMailbox,
  });
};

/** The view a row found in `folders` opens under: that folder's when there is just one. */
export const viewOfFolders = (folders: readonly Folder[]) => {
  const [onlyFolder] = folders;
  if (onlyFolder === undefined || folders.length > 1 || onlyFolder === 'inbox') return 'unified';
  return onlyFolder;
};

/** A copy of it, or the draft it is, sits where the scope looks. */
export const isMessageInScope = <T extends Addressed>({
  folders,
  mailboxes,
  isEveryMailbox,
}: SearchScope<T>) => {
  const mailboxKeys = new Set(mailboxes.map(({ address }) => address.toLowerCase()));
  const isOurs = (address: string) => isEveryMailbox || mailboxKeys.has(address.toLowerCase());
  return ({ isDraft, fromAddress, locations = [] }: Message): boolean =>
    isDraft
      ? folders.includes('drafts') && isOurs(fromAddress)
      : locations.some(({ mailbox, folder }) => folders.includes(folder) && isOurs(mailbox));
};

/**
 * Asked of the folders a conversation occupies, where a client's pending move has already put them.
 * Across every mailbox, or in the named ones alone: a thread can be archived in one and live in
 * another. A draft has no mailbox, so it goes by the address it would be sent from.
 */
export const isThreadInScope = <T extends Addressed>(scope: SearchScope<T>) => {
  const { folders, mailboxes, isEveryMailbox } = scope;
  const isInMessageScope = isMessageInScope(scope);
  const isAskingDrafts = folders.includes('drafts');
  return ({ folders: threadFolders, foldersByMailbox, messages }: ThreadState): boolean => {
    const holdsAnyAsked = (heldFolders: readonly Folder[]) =>
      folders.some(folder =>
        // Junk asks of the whole conversation even in one mailbox: a Delete from there must not reach
        // a copy another mailbox kept.
        folder === 'junk'
          ? heldFolders.includes('junk') && isJunk({ folders: threadFolders })
          : holdsFolder(heldFolders, folder),
      );
    if (isEveryMailbox) return holdsAnyAsked(threadFolders);
    const isInAskedMailbox = mailboxes.some(({ address }) =>
      holdsAnyAsked(foldersByMailbox[address] ?? []),
    );
    if (isInAskedMailbox) return true;
    return isAskingDrafts && messages.some(message => message.isDraft && isInMessageScope(message));
  };
};

/** What no server can answer for: a draft, or sent mail the vault holds because no mailbox does. */
export const isHeldInVault = ({ isDraft, locations = [] }: Message) =>
  isDraft === true || locations.some(location => !isServerCopy(location));
