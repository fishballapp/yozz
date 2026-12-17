import { asciiToString } from './bytes.ts';
import type { ImapEnvelope, ImapFetchItem, ImapUntagged } from './response.ts';

export type ImapMessageSummary = {
  readonly seq: number;
  readonly uid: number;
  readonly flags: readonly string[];
  readonly internalDate: string | null;
  readonly size: number | null;
  readonly envelope: ImapEnvelope | null;
  readonly references: readonly string[];
  readonly gmailThreadId: string | null;
  readonly attachmentNames: readonly string[];
};
export type ImapRawMessage = { readonly uid: number; readonly bytes: Uint8Array };

/** A summary while its FETCH items are still being read into it. */
export type SummaryDraft = {
  -readonly [Field in keyof ImapMessageSummary]: ImapMessageSummary[Field];
};

const NO_STRINGS: readonly string[] = [];

/** What a summary says about every item the server left out of its FETCH response. */
export const emptySummary = (seq: number): SummaryDraft => ({
  seq,
  uid: 0,
  flags: NO_STRINGS,
  internalDate: null,
  size: null,
  envelope: null,
  references: NO_STRINGS,
  gmailThreadId: null,
  attachmentNames: NO_STRINGS,
});

const parseReferencesHeader = (headerBytes: Uint8Array | null): readonly string[] => {
  if (headerBytes === null) return NO_STRINGS;
  const referencesLine = asciiToString(headerBytes)
    .replace(/\r?\n[ \t]+/g, ' ')
    .split(/\r?\n/)
    .find(line => /^references:/i.test(line));
  return referencesLine?.match(/<[^<>\s]+>/g) ?? NO_STRINGS;
};

const applyFetchItem = (summary: SummaryDraft, item: ImapFetchItem): void => {
  switch (item.kind) {
    case 'uid':
      summary.uid = item.uid;
      break;
    case 'flags':
      summary.flags = item.flags;
      break;
    case 'internalDate':
      summary.internalDate = item.date;
      break;
    case 'size':
      summary.size = item.size;
      break;
    case 'envelope':
      summary.envelope = item.envelope;
      break;
    case 'gmailThreadId':
      summary.gmailThreadId = item.id;
      break;
    case 'bodyStructure':
      summary.attachmentNames = item.attachmentNames;
      break;
    case 'body':
      if (item.section.toUpperCase().startsWith('HEADER.FIELDS')) {
        summary.references = parseReferencesHeader(item.bytes);
      }
      break;
  }
};

export const summaryOfFetch = ({
  seq,
  items,
}: Extract<ImapUntagged, { readonly kind: 'fetch' }>): ImapMessageSummary => {
  const summary = emptySummary(seq);
  for (const item of items) applyFetchItem(summary, item);
  return summary;
};

/** The messages a `BODY[]` fetch answered whole; a sub-section or a partial `BODY[]<0>` is not one. */
export const rawMessagesOf = (untagged: readonly ImapUntagged[]): readonly ImapRawMessage[] =>
  untagged.flatMap(response => {
    if (response.kind !== 'fetch') return [];
    const uid = response.items.findLast(item => item.kind === 'uid')?.uid;
    const bytes = response.items
      .flatMap(item =>
        item.kind === 'body' &&
        item.section === '' &&
        item.origin === undefined &&
        item.bytes !== null
          ? [item.bytes]
          : [],
      )
      .at(-1);
    return uid !== undefined && bytes !== undefined ? [{ uid, bytes }] : [];
  });
