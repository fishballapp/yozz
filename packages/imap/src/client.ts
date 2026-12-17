import { stringToBytes } from './bytes.ts';
import {
  buildAppendCommand,
  buildCommand,
  buildLoginCommand,
  buildSaslPlainBytes,
  buildUidExpungeCommand,
  buildUidSearchCommand,
  type OutgoingCommand,
  quoteMailbox,
  STORE_ITEMS,
  type UidSearchCriteria,
} from './commands.ts';
import {
  type CommandOptions,
  type CompletedCommand,
  ImapConnection,
  type ImapGreeting,
} from './connection.ts';
import { type CopyUid, copyUidOf } from './copy-uid.ts';
import { type ImapMessageSummary, type ImapRawMessage, rawMessagesOf } from './fetch-projection.ts';
import { type ImapIdle, startIdle } from './idle.ts';
import type { ImapMailbox, ImapTagged, ImapUntagged } from './response.ts';
import type { ImapResponseCode, ImapResult } from './result.ts';
import { DEFAULT_MAX_LITERAL_BYTES } from './tokenizer.ts';
import type { ByteDuplex } from './transport.ts';

export { type CopyUid, copiedUid } from './copy-uid.ts';

export type ImapMessageFlags = { readonly uid: number; readonly flags: readonly string[] };
export type ImapMessageAttachmentNames = {
  readonly uid: number;
  readonly attachmentNames: readonly string[];
};
export type ImapSelected = {
  readonly name: string;
  readonly exists: number;
  readonly uidValidity: number | null;
  readonly uidNext: number | null;
  readonly flags: readonly string[];
  readonly permanentFlags: readonly string[];
  readonly readOnly: boolean;
};
export type ImapClientOptions = {
  readonly onUntagged?: (response: ImapUntagged) => void;
  readonly maxLiteralBytes?: number;
};
export type AppendUid = { readonly uidValidity: number; readonly uid: number };
export type ImapClient = {
  readonly greeting: () => Promise<ImapResult<ImapGreeting>>;
  readonly capability: () => Promise<ImapResult<readonly string[]>>;
  readonly capabilities: () => readonly string[];
  readonly hasCapability: (name: string) => boolean;
  readonly authenticate: (username: string, password: string) => Promise<ImapResult<void>>;
  readonly list: (
    reference: string,
    pattern: string,
  ) => Promise<ImapResult<readonly ImapMailbox[]>>;
  readonly select: (
    mailbox: string,
    options?: { readonly readOnly?: boolean },
  ) => Promise<ImapResult<ImapSelected>>;
  readonly fetchSummaries: (uidSet: string) => Promise<ImapResult<readonly ImapMessageSummary[]>>;
  readonly fetchSummariesBySeq: (
    seqSet: string,
  ) => Promise<ImapResult<readonly ImapMessageSummary[]>>;
  readonly fetchFlags: (uidSet: string) => Promise<ImapResult<readonly ImapMessageFlags[]>>;
  readonly fetchAttachmentNames: (
    uidSet: string,
  ) => Promise<ImapResult<readonly ImapMessageAttachmentNames[]>>;
  readonly fetchRaw: (uid: number) => Promise<ImapResult<Uint8Array>>;
  readonly fetchRawMessages: (uidSet: string) => Promise<ImapResult<readonly ImapRawMessage[]>>;
  readonly storeFlags: (
    uidSet: string,
    mode: 'add' | 'remove' | 'set',
    flags: readonly string[],
  ) => Promise<ImapResult<void>>;
  readonly append: (
    mailbox: string,
    message: Uint8Array,
    flags: readonly string[],
    internalDate?: Temporal.ZonedDateTime,
  ) => Promise<ImapResult<AppendUid | null>>;
  readonly expunge: () => Promise<ImapResult<void>>;
  readonly uidExpunge: (uidSet: string) => Promise<ImapResult<void>>;
  readonly uidSearch: (criteria: UidSearchCriteria) => Promise<ImapResult<readonly number[]>>;
  readonly move: (uidSet: string, mailbox: string) => Promise<ImapResult<CopyUid | null>>;
  readonly create: (mailbox: string) => Promise<ImapResult<void>>;
  readonly noop: () => Promise<ImapResult<void>>;
  readonly idle: () => ImapIdle;
  readonly logout: () => Promise<ImapResult<void>>;
};

const SUMMARY_ITEMS =
  'FLAGS ENVELOPE INTERNALDATE RFC822.SIZE UID BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (REFERENCES)]';

/** A later code wins: servers answer SELECT with some untagged, and some on its completion. */
const selectedOf = (
  name: string,
  isReadOnly: boolean,
  { untagged, tagged }: CompletedCommand,
): ImapSelected => {
  const selected = {
    name,
    exists: 0,
    uidValidity: null as number | null,
    uidNext: null as number | null,
    flags: [] as readonly string[],
    permanentFlags: [] as readonly string[],
    readOnly: isReadOnly,
  };
  const applyCode = (code: ImapResponseCode | null) => {
    switch (code?.kind) {
      case 'uidValidity':
        selected.uidValidity = code.value;
        break;
      case 'uidNext':
        selected.uidNext = code.value;
        break;
      case 'permanentFlags':
        selected.permanentFlags = code.flags;
        break;
      case 'readOnly':
      case 'readWrite':
        selected.readOnly = code.kind === 'readOnly';
        break;
    }
  };
  for (const response of untagged) {
    if (response.kind === 'exists') selected.exists = response.count;
    if (response.kind === 'flags') selected.flags = response.flags;
    if (response.kind === 'status') applyCode(response.code);
  }
  applyCode(tagged.code);
  return selected;
};

const messageFlagsOf = (response: ImapUntagged): readonly ImapMessageFlags[] => {
  if (response.kind !== 'fetch') return [];
  const uid = response.items.find(item => item.kind === 'uid')?.uid ?? 0;
  const flags = response.items.find(item => item.kind === 'flags')?.flags ?? [];
  return uid === 0 ? [] : [{ uid, flags }];
};

const messageAttachmentNamesOf = (
  response: ImapUntagged,
): readonly ImapMessageAttachmentNames[] => {
  if (response.kind !== 'fetch') return [];
  const uid = response.items.find(item => item.kind === 'uid')?.uid;
  const attachmentNames = response.items.find(
    item => item.kind === 'bodyStructure',
  )?.attachmentNames;
  return uid === undefined || attachmentNames === undefined ? [] : [{ uid, attachmentNames }];
};

/** RFC 4315 §3: null unless the server says where the message landed. */
const appendUidOf = ({ code }: ImapTagged): AppendUid | null => {
  if (code?.kind !== 'other' || code.code !== 'APPENDUID') return null;
  const [uidValidity, uid] = code.args.map(Number);
  return uidValidity !== undefined &&
    uid !== undefined &&
    Number.isInteger(uidValidity) &&
    Number.isInteger(uid)
    ? { uidValidity, uid }
    : null;
};

/** Signs in with the first of AUTH=PLAIN and LOGIN that the server allows. */
const sendCredentials = async (
  connection: ImapConnection,
  username: string,
  password: string,
): Promise<ImapResult<CompletedCommand>> => {
  if (connection.hasCapability('AUTH=PLAIN') || connection.hasCapability('AUTHENTICATE=PLAIN')) {
    const payload = buildSaslPlainBytes(username, password).toBase64();
    return connection.hasCapability('SASL-IR')
      ? connection.execute(tag => buildCommand(`${tag} AUTHENTICATE PLAIN ${payload}`))
      : connection.execute(tag => buildCommand(`${tag} AUTHENTICATE PLAIN`), {
          onContinuation: () => connection.write(stringToBytes(`${payload}\r\n`)),
        });
  }
  if (!connection.hasCapability('LOGINDISABLED')) {
    return connection.execute(tag => buildLoginCommand(tag, username, password));
  }
  return {
    ok: false,
    reason: {
      kind: 'unsupported',
      detail: 'Server does not support AUTH=PLAIN and LOGIN is disabled',
    },
  };
};

export const createImapClient = (
  transport: ByteDuplex,
  options?: ImapClientOptions,
): ImapClient => {
  const connection = new ImapConnection({
    transport,
    maxLiteralBytes: options?.maxLiteralBytes ?? DEFAULT_MAX_LITERAL_BYTES,
    onUntagged: options?.onUntagged,
  });

  const run = <T>(
    build: (tag: string) => OutgoingCommand,
    map: (completed: CompletedCommand) => T,
    commandOptions?: CommandOptions,
  ): Promise<ImapResult<T>> =>
    connection.enqueue(async () => {
      const completed = await connection.execute(build, commandOptions);
      return completed.ok ? { ok: true, value: map(completed.value) } : completed;
    });

  const runVoid = (build: (tag: string) => OutgoingCommand): Promise<ImapResult<void>> =>
    run(build, () => undefined);

  /** Refuses, sending nothing, when the server has none of `capabilities`. */
  const runWithCapability = <T>(
    {
      capabilities,
      refusal,
    }: { readonly capabilities: readonly string[]; readonly refusal: string },
    build: (tag: string) => OutgoingCommand,
    map: (completed: CompletedCommand) => T,
  ): Promise<ImapResult<T>> =>
    connection.enqueue(async () => {
      const greeting = await connection.greeting;
      if (!greeting.ok) return greeting;
      if (!capabilities.some(name => connection.hasCapability(name))) {
        return { ok: false, reason: { kind: 'no', text: refusal } };
      }
      const completed = await connection.execute(build);
      return completed.ok ? { ok: true, value: map(completed.value) } : completed;
    });

  const fetchSummaries = (verb: 'FETCH' | 'UID FETCH', set: string) => {
    const summaries: ImapMessageSummary[] = [];
    return run(
      tag => {
        const gmailItem = connection.hasCapability('X-GM-EXT-1') ? ' X-GM-THRID' : '';
        return buildCommand(`${tag} ${verb} ${set} (${SUMMARY_ITEMS}${gmailItem})`);
      },
      () => summaries,
      { summaries },
    );
  };

  return {
    greeting: () => connection.greeting,
    capability: () =>
      run(
        tag => buildCommand(`${tag} CAPABILITY`),
        () => connection.capabilities,
      ),
    capabilities: () => connection.capabilities,
    hasCapability: name => connection.hasCapability(name),

    authenticate: (username, password) =>
      connection.enqueue(async () => {
        const greeting = await connection.greeting;
        if (!greeting.ok) return greeting;
        const askCapabilities = () => connection.execute(tag => buildCommand(`${tag} CAPABILITY`));
        if (connection.capabilities.length === 0) {
          const asked = await askCapabilities();
          if (!asked.ok) return asked;
        }
        const signedIn = await sendCredentials(connection, username, password);
        if (!signedIn.ok) return signedIn;
        // Signing in can change what the server offers, and not every server says so unasked.
        if (!signedIn.value.hasSeenCapability) {
          const asked = await askCapabilities();
          if (!asked.ok) return asked;
        }
        return { ok: true, value: undefined };
      }),

    list: (reference, pattern) =>
      run(
        tag => buildCommand(`${tag} LIST ${quoteMailbox(reference)} ${quoteMailbox(pattern)}`),
        ({ untagged }) =>
          untagged.flatMap(response => (response.kind === 'list' ? [response.mailbox] : [])),
      ),

    select: (mailbox, { readOnly: isReadOnly = false } = {}) =>
      run(
        tag => buildCommand(`${tag} ${isReadOnly ? 'EXAMINE' : 'SELECT'} ${quoteMailbox(mailbox)}`),
        completed => selectedOf(mailbox, isReadOnly, completed),
      ),

    fetchSummaries: uidSet => fetchSummaries('UID FETCH', uidSet),
    fetchSummariesBySeq: seqSet => fetchSummaries('FETCH', seqSet),

    fetchAttachmentNames: uidSet =>
      run(
        tag => buildCommand(`${tag} UID FETCH ${uidSet} (UID BODYSTRUCTURE)`),
        ({ untagged }) => untagged.flatMap(messageAttachmentNamesOf),
      ),

    fetchFlags: uidSet =>
      run(
        tag => buildCommand(`${tag} UID FETCH ${uidSet} (FLAGS UID)`),
        ({ untagged }) => untagged.flatMap(messageFlagsOf),
      ),

    fetchRaw: uid =>
      connection.enqueue(async () => {
        const completed = await connection.execute(tag =>
          buildCommand(`${tag} UID FETCH ${uid} (BODY.PEEK[])`),
        );
        if (!completed.ok) return completed;
        const message = rawMessagesOf(completed.value.untagged).find(raw => raw.uid === uid);
        return message === undefined
          ? { ok: false, reason: { kind: 'no', text: 'Raw message body not found' } }
          : { ok: true, value: message.bytes };
      }),

    fetchRawMessages: uidSet =>
      run(
        tag => buildCommand(`${tag} UID FETCH ${uidSet} (BODY.PEEK[])`),
        ({ untagged }) => rawMessagesOf(untagged),
      ),

    storeFlags: (uidSet, mode, flags) =>
      runVoid(tag =>
        buildCommand(`${tag} UID STORE ${uidSet} ${STORE_ITEMS[mode]} (${flags.join(' ')})`),
      ),

    append: (mailbox, message, flags, internalDate) =>
      run(
        tag => buildAppendCommand(tag, mailbox, flags, message, internalDate),
        ({ tagged }) => appendUidOf(tagged),
      ),

    expunge: () => runVoid(tag => buildCommand(`${tag} EXPUNGE`)),

    uidExpunge: uidSet =>
      runWithCapability(
        {
          capabilities: ['UIDPLUS'],
          refusal: 'UID EXPUNGE needs UIDPLUS, which this server lacks',
        },
        tag => buildUidExpungeCommand(tag, uidSet),
        () => undefined,
      ),

    uidSearch: criteria =>
      run(
        tag => buildUidSearchCommand(tag, criteria),
        ({ untagged }) =>
          untagged
            .flatMap(response => (response.kind === 'search' ? response.uids : []))
            .toSorted((a, b) => a - b),
      ),

    move: (uidSet, mailbox) =>
      runWithCapability(
        { capabilities: ['MOVE', 'IMAP4REV2'], refusal: 'MOVE is not supported by this server' },
        tag => buildCommand(`${tag} UID MOVE ${uidSet} ${quoteMailbox(mailbox)}`),
        ({ untagged, tagged }) => copyUidOf(untagged, tagged),
      ),

    create: mailbox => runVoid(tag => buildCommand(`${tag} CREATE ${quoteMailbox(mailbox)}`)),
    noop: () => runVoid(tag => buildCommand(`${tag} NOOP`)),

    idle: () => startIdle(connection),

    logout: () =>
      connection.enqueue(async () => {
        const completed = await connection.execute(tag => buildCommand(`${tag} LOGOUT`), {
          isByeExpected: true,
        });
        connection.logOut();
        return completed.ok ? { ok: true, value: undefined } : completed;
      }),
  };
};
