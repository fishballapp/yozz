import type { ImapAddress, ImapEnvelope, ImapMessageSummary } from '@yozz.app/imap';
import type { FolderPreview, FolderSync } from '@yozz.app/mail/threads/cache';

/** Sentinel `uid` storing a folder's packed JSON blob in IndexedDB. */
export const PACKED_UID = -1;

const PACKED_V2 = 2 as const;
const EMPTY_STRINGS: readonly string[] = [];
const SEEN_FLAGS: readonly string[] = ['\\Seen'];
const EMPTY_ADDRESSES: readonly ImapAddress[] = [];

/** Interned address: indices into the string table (`-1` means `null`). */
export type PackedAddress = readonly [nameIdx: number, mailboxIdx: number, hostIdx: number];

/**
 * Compact tuple representation of an `ImapEnvelope`.
 * String-table indices use `-1` for `null`; address-list indices use `-1` for `[]`;
 * `subjectRawOrSame` is `1` when `subjectRaw === subject`.
 */
export type PackedEnvelope = readonly [
  dateIdx: number,
  subject: string | null,
  subjectRawOrSame: string | null | 1,
  fromIdx: number,
  senderIdx: number,
  replyToIdx: number,
  toIdx: number,
  ccIdx: number,
  bccIdx: number,
  inReplyToIdx: number,
  messageId: string | null,
];

/** `0` = no flags, `1` = `['\\Seen']`, otherwise the full flag list. */
export type PackedFlags = 0 | 1 | readonly string[];

export type PackedSummaryRow = readonly [
  seq: number,
  uid: number,
  flags: PackedFlags,
  internalDateIdx: number,
  size: number | null,
  envelope: 0 | PackedEnvelope,
  references: 0 | readonly string[],
  gmailThreadId: string | null,
  attachmentNames: 0 | readonly string[],
];

type TupleSlotIndex<Tuple extends readonly unknown[]> =
  Exclude<keyof Tuple, keyof (readonly unknown[])> extends `${infer Index extends number}`
    ? Index
    : never;

type AssertExactTupleParity<
  SlotMap extends Record<string, number>,
  Tuple extends readonly unknown[],
> = [TupleSlotIndex<Tuple>] extends [SlotMap[keyof SlotMap]]
  ? [SlotMap[keyof SlotMap]] extends [TupleSlotIndex<Tuple>]
    ? true
    : never
  : never;

/**
 * Compile-time bijection tying every key of `ImapAddress`, `ImapEnvelope`, and `ImapMessageSummary`
 * to its exact `PackedV2` tuple slot. Adding, renaming, or dropping a field on any of those types
 * fails type-checking until packing and unpacking are updated in lockstep.
 */
export const PACKED_V2_SLOTS = {
  address: {
    name: 0,
    mailbox: 1,
    host: 2,
  } as const satisfies Record<keyof ImapAddress, TupleSlotIndex<PackedAddress>>,
  envelope: {
    date: 0,
    subject: 1,
    subjectRaw: 2,
    from: 3,
    sender: 4,
    replyTo: 5,
    to: 6,
    cc: 7,
    bcc: 8,
    inReplyTo: 9,
    messageId: 10,
  } as const satisfies Record<keyof ImapEnvelope, TupleSlotIndex<PackedEnvelope>>,
  summary: {
    seq: 0,
    uid: 1,
    flags: 2,
    internalDate: 3,
    size: 4,
    envelope: 5,
    references: 6,
    gmailThreadId: 7,
    attachmentNames: 8,
  } as const satisfies Record<keyof ImapMessageSummary, TupleSlotIndex<PackedSummaryRow>>,
} as const;

export const PACKED_V2_SLOT_PARITY = [true, true, true] as const satisfies readonly [
  AssertExactTupleParity<typeof PACKED_V2_SLOTS.address, PackedAddress>,
  AssertExactTupleParity<typeof PACKED_V2_SLOTS.envelope, PackedEnvelope>,
  AssertExactTupleParity<typeof PACKED_V2_SLOTS.summary, PackedSummaryRow>,
];

/** Version 2 packed summaries payload persisted under `PACKED_UID`. */
export type PackedV2 = readonly [
  version: typeof PACKED_V2,
  strings: readonly string[],
  addressLists: readonly (readonly PackedAddress[])[],
  rows: readonly PackedSummaryRow[],
];

/** Shape shared by packed and legacy per-UID rows read from IndexedDB. */
export type PackedRowPayload = {
  readonly uid: number;
  readonly packed?: string;
  readonly summary?: ImapMessageSummary;
  readonly paragraphs?: readonly string[];
};

export const normalizeSync = ({
  name,
  uidValidity,
  lastUid,
  complete,
  hasAttachmentNames,
}: Partial<Pick<FolderSync, 'complete' | 'hasAttachmentNames'>> &
  Pick<FolderSync, 'name' | 'uidValidity' | 'lastUid'>): FolderSync => ({
  name,
  uidValidity,
  lastUid,
  complete: complete ?? false,
  ...(hasAttachmentNames === true && { hasAttachmentNames: true }),
});

export const normalizeSummary = (summary: ImapMessageSummary): ImapMessageSummary =>
  summary.attachmentNames !== undefined ? summary : { ...summary, attachmentNames: EMPTY_STRINGS };

const packFlags = (flags: readonly string[]): PackedFlags => {
  if (flags.length === 0) return 0;
  return flags.length === 1 && flags[0] === '\\Seen' ? 1 : flags;
};

const unpackFlags = (flags: PackedFlags): readonly string[] => {
  if (flags === 1) return SEEN_FLAGS;
  return flags === 0 ? EMPTY_STRINGS : flags;
};

const unpackEnvelope = (
  [
    dateIdx,
    subject,
    subjectRawOrSame,
    fromIdx,
    senderIdx,
    replyToIdx,
    toIdx,
    ccIdx,
    bccIdx,
    inReplyToIdx,
    messageId,
  ]: PackedEnvelope,
  stringAt: (index: number) => string | null,
  addressListAt: (index: number) => readonly ImapAddress[],
): ImapEnvelope => ({
  date: stringAt(dateIdx),
  subject,
  subjectRaw: subjectRawOrSame === 1 ? subject : subjectRawOrSame,
  from: addressListAt(fromIdx),
  sender: addressListAt(senderIdx),
  replyTo: addressListAt(replyToIdx),
  to: addressListAt(toIdx),
  cc: addressListAt(ccIdx),
  bcc: addressListAt(bccIdx),
  inReplyTo: stringAt(inReplyToIdx),
  messageId,
});

export const packSummaries = (summaries: readonly ImapMessageSummary[]): string => {
  const stringTable: string[] = [];
  const stringIndexByValue = new Map<string, number>();
  const internString = (value: string | null): number => {
    if (value === null) return -1;
    let index = stringIndexByValue.get(value);
    if (index === undefined) {
      index = stringTable.length;
      stringTable.push(value);
      stringIndexByValue.set(value, index);
    }
    return index;
  };

  const addressLists: PackedAddress[][] = [];
  const addressListIndexByKey = new Map<string, number>();
  const internAddressList = (addresses: readonly ImapAddress[]): number => {
    if (addresses.length === 0) return -1;
    let key = '';
    for (const address of addresses) {
      key += `${address.name ?? ''}\0${address.mailbox ?? ''}\0${address.host ?? ''}\x01`;
    }
    let index = addressListIndexByKey.get(key);
    if (index === undefined) {
      index = addressLists.length;
      addressLists.push(
        addresses.map(address => [
          internString(address.name),
          internString(address.mailbox),
          internString(address.host),
        ]),
      );
      addressListIndexByKey.set(key, index);
    }
    return index;
  };

  const packedRows: PackedSummaryRow[] = summaries.map(
    ({
      seq,
      uid,
      flags,
      internalDate,
      size,
      envelope,
      references,
      gmailThreadId,
      attachmentNames,
    }) => [
      seq,
      uid,
      packFlags(flags),
      internString(internalDate),
      size,
      envelope === null
        ? 0
        : [
            internString(envelope.date),
            envelope.subject,
            envelope.subjectRaw === envelope.subject ? 1 : envelope.subjectRaw,
            internAddressList(envelope.from),
            internAddressList(envelope.sender),
            internAddressList(envelope.replyTo),
            internAddressList(envelope.to),
            internAddressList(envelope.cc),
            internAddressList(envelope.bcc),
            internString(envelope.inReplyTo),
            envelope.messageId,
          ],
      references.length === 0 ? 0 : references,
      gmailThreadId,
      attachmentNames.length === 0 ? 0 : attachmentNames,
    ],
  );

  const payload: PackedV2 = [PACKED_V2, stringTable, addressLists, packedRows];
  return JSON.stringify(payload);
};

const isPackedV2 = (value: unknown): value is PackedV2 =>
  Array.isArray(value) && value[0] === PACKED_V2;

export const unpackSummaries = (packed: string): ImapMessageSummary[] => {
  const parsed: unknown = JSON.parse(packed);
  if (!isPackedV2(parsed)) {
    return (parsed as readonly ImapMessageSummary[]).map(normalizeSummary);
  }
  const [, stringTable, rawAddressLists, rows] = parsed;
  const stringAt = (index: number): string | null =>
    index < 0 ? null : (stringTable[index] ?? null);
  const addressLists = rawAddressLists.map(entries =>
    entries.map(([nameIdx, mailboxIdx, hostIdx]) => ({
      name: stringAt(nameIdx),
      mailbox: stringAt(mailboxIdx),
      host: stringAt(hostIdx),
    })),
  );
  const addressListAt = (index: number): readonly ImapAddress[] =>
    index < 0 ? EMPTY_ADDRESSES : (addressLists[index] ?? EMPTY_ADDRESSES);

  return rows.map(
    ([
      seq,
      uid,
      flags,
      internalDateIdx,
      size,
      envelope,
      references,
      gmailThreadId,
      attachmentNames,
    ]) => ({
      seq,
      uid,
      flags: unpackFlags(flags),
      internalDate: stringAt(internalDateIdx),
      size,
      envelope: envelope === 0 ? null : unpackEnvelope(envelope, stringAt, addressListAt),
      references: references === 0 ? EMPTY_STRINGS : references,
      gmailThreadId,
      attachmentNames: attachmentNames === 0 ? EMPTY_STRINGS : attachmentNames,
    }),
  );
};

const decodeRows = <T extends { readonly uid: number }>(
  rows: readonly PackedRowPayload[],
  unpack: (packed: string) => T[],
  decodeLegacy: (row: PackedRowPayload) => T | null,
): T[] => {
  if (rows.length === 1 && rows[0]?.uid === PACKED_UID && rows[0].packed !== undefined) {
    return unpack(rows[0].packed);
  }
  const byUid = new Map<number, T>();
  for (const row of rows) {
    if (row.uid === PACKED_UID && row.packed !== undefined) {
      for (const item of unpack(row.packed)) byUid.set(item.uid, item);
    } else {
      const item = decodeLegacy(row);
      if (item !== null) byUid.set(row.uid, item);
    }
  }
  return [...byUid.values()];
};

export const decodeSummaries = (rows: readonly PackedRowPayload[]): ImapMessageSummary[] =>
  decodeRows(rows, unpackSummaries, row =>
    row.summary !== undefined ? normalizeSummary(row.summary) : null,
  );

export const packPreviews = (previews: readonly FolderPreview[]): string =>
  JSON.stringify(previews);

export const decodePreviews = (rows: readonly PackedRowPayload[]): FolderPreview[] =>
  decodeRows<FolderPreview>(
    rows,
    packed => JSON.parse(packed) as FolderPreview[],
    row => (row.paragraphs !== undefined ? { uid: row.uid, paragraphs: row.paragraphs } : null),
  );
