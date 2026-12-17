/**
 * Pure: message ids in, groups out. JMAP's rule (RFC 8621 §3) under union-find, with Gmail's
 * `X-GM-THRID` as one extra edge scoped to its mailbox. See docs/knowledge/email-threading.md and
 * DECISIONS.md, "Threading is union-find over JMAP's rule".
 */

export type ThreadableMessage = {
  /** Any id unique across the input; a group is named by the first of its members in input order. */
  readonly id: string;
  readonly messageId: string | null;
  readonly inReplyTo: string | null;
  readonly references: readonly string[];
  readonly subject: string | null;
  readonly gmailThreadId: string | null;
  /** A THRID is Gmail's number inside one mailbox, so two mailboxes can hand out the same one. */
  readonly gmailMailbox?: string;
  /** `baseSubject(subject)`, from a caller that already has it. */
  readonly precomputedBaseSubject?: string;
};

const SPACE = 0x20;
const LEFT_ANGLE = 0x3c;
const RIGHT_ANGLE = 0x3e;
const LEFT_BRACKET = 0x5b;

// ponytail: RFC 5256's leaders plus the localized Outlook set the knowledge doc lists; extend when a
// real subject splits a thread.
const REPLY_FORWARD_PREFIX =
  /^(?:(?:re|fw|fwd|aw|wg|sv|vs|odp|pd|r|rif|ref|res|antwort|doorst|tr|回复|答复|回覆|轉寄|转发)\s*(?:\[\d+\]|\(\d+\))?\s*:\s*)+/i;
const COLLAPSIBLE_WHITESPACE = /[ \t\r\n\f\v]{2,}|[\t\r\n\f\v]/;

/** RFC 5256 §2.1's base subject, case-folded, with a wider prefix list. */
export const baseSubject = (subject: string | null): string => {
  if (!subject) return '';
  let text = (COLLAPSIBLE_WHITESPACE.test(subject) ? subject.replace(/\s+/g, ' ') : subject)
    .trim()
    .toLowerCase();
  // Each rule can uncover another, as in `Re: [list] Fwd: …`, so they run until none applies.
  for (;;) {
    const before = text;
    if (text.endsWith(')')) text = text.replace(/\s*\(fwd\)\s*$/i, '');
    if (text.includes(':')) text = text.replace(REPLY_FORWARD_PREFIX, '');
    if (text.charCodeAt(0) === LEFT_BRACKET) {
      // A subject that is only a list tag keeps it.
      text = text.replace(/^\[[^\]]*\]\s*/, '') || text;
      const forwardedSubject = /^\[fwd:\s*(.*)\]$/.exec(text)?.[1];
      if (forwardedSubject !== undefined) text = forwardedSubject.trim();
    }
    if (text === before) return text;
  }
};

/** Union-find over message indices. A set's root is its lowest index, so it is named by its first member. */
const createDisjointSets = (count: number) => {
  const parentByIndex = new Int32Array(count);
  for (let index = 0; index < count; index += 1) parentByIndex[index] = index;

  const rootOf = (index: number): number => {
    let root = index;
    while (parentByIndex[root] !== root) root = parentByIndex[root] ?? root;
    // Path compression: everything walked through now points straight at the root.
    for (let current = index; current !== root; ) {
      const next = parentByIndex[current] ?? root;
      parentByIndex[current] = root;
      current = next;
    }
    return root;
  };

  return {
    join: (left: number, right: number) => {
      const leftRoot = rootOf(left);
      const rightRoot = rootOf(right);
      if (leftRoot < rightRoot) {
        parentByIndex[rightRoot] = leftRoot;
      } else {
        parentByIndex[leftRoot] = rightRoot;
      }
    },
    /** Every set's members in order, the sets ordered by their first member. */
    sets: (): number[][] => {
      const setIndexByRoot = new Int32Array(count).fill(-1);
      const sets: number[][] = [];
      for (let index = 0; index < count; index += 1) {
        const root = rootOf(index);
        const setIndex = setIndexByRoot[root] ?? -1;
        if (setIndex === -1) {
          setIndexByRoot[root] = sets.length;
          sets.push([index]);
        } else {
          sets[setIndex]?.push(index);
        }
      }
      return sets;
    },
  };
};

type JoinMessages = (left: number, right: number) => void;

/** `<…>` with no space or angle bracket inside: one Message-ID, written as it should be. */
const isBareMessageId = (text: string) => {
  const lastIndex = text.length - 1;
  if (
    lastIndex < 2 ||
    text.charCodeAt(0) !== LEFT_ANGLE ||
    text.charCodeAt(lastIndex) !== RIGHT_ANGLE
  ) {
    return false;
  }
  for (let index = 1; index < lastIndex; index += 1) {
    const charCode = text.charCodeAt(index);
    if (charCode <= SPACE || charCode === LEFT_ANGLE || charCode === RIGHT_ANGLE) return false;
  }
  return true;
};

/** The messages that name a Message-ID, one for each base subject. Nearly every id has one subject. */
type MessageIdSlot = number | number[];

/**
 * Joins messages that name the same Message-ID under the same base subject. Both must match, so a
 * reply whose subject was rewritten starts a conversation of its own.
 */
const createMessageIdIndex = (baseSubjectByIndex: readonly string[], join: JoinMessages) => {
  const slotByMessageId = new Map<string, MessageIdSlot>();
  // While every key is a bare id, a field found among the keys is one too and needs no scan. A key
  // wrapped around malformed text ends that: `<a b>` as a field is not the id `a b` was filed under.
  let isEveryKeyBare = true;

  const addToSlot = (messageId: string, slot: MessageIdSlot | undefined, messageIndex: number) => {
    const messageSubject = baseSubjectByIndex[messageIndex];
    if (slot === undefined) {
      slotByMessageId.set(messageId, messageIndex);
    } else if (typeof slot === 'number') {
      if (baseSubjectByIndex[slot] === messageSubject) {
        join(slot, messageIndex);
      } else {
        slotByMessageId.set(messageId, [slot, messageIndex]);
      }
    } else {
      const sameSubject = slot.find(index => baseSubjectByIndex[index] === messageSubject);
      if (sameSubject === undefined) {
        slot.push(messageIndex);
      } else {
        join(sameSubject, messageIndex);
      }
    }
  };
  const addId = (messageId: string, messageIndex: number) =>
    addToSlot(messageId, slotByMessageId.get(messageId), messageIndex);

  return {
    /** `In-Reply-To` may hold several ids (RFC 5322 §3.6.4) and comments; a lone unbracketed id is wrapped. */
    addField: (field: string | null, messageIndex: number) => {
      if (!field) return;
      const slot = slotByMessageId.get(field);
      if ((isEveryKeyBare && slot !== undefined) || isBareMessageId(field)) {
        addToSlot(field, slot, messageIndex);
        return;
      }
      const bracketedIds = field.match(/<[^<>\s]+>/g);
      if (bracketedIds) {
        for (const messageId of bracketedIds) addId(messageId, messageIndex);
        return;
      }
      const unbracketed = field.trim();
      if (!unbracketed) return;
      const wrapped = `<${unbracketed}>`;
      if (!isBareMessageId(wrapped)) isEveryKeyBare = false;
      addId(wrapped, messageIndex);
    },
  };
};

/** Joins the messages Gmail numbered alike in one mailbox. */
const createGmailThreadIndex = (join: JoinMessages) => {
  const firstIndexByMailbox = new Map<string, Map<string, number>>();
  return {
    add: (mailbox: string, gmailThreadId: string, messageIndex: number) => {
      let firstIndexByThreadId = firstIndexByMailbox.get(mailbox);
      if (!firstIndexByThreadId) {
        firstIndexByThreadId = new Map();
        firstIndexByMailbox.set(mailbox, firstIndexByThreadId);
      }
      const firstIndex = firstIndexByThreadId.get(gmailThreadId);
      if (firstIndex === undefined) {
        firstIndexByThreadId.set(gmailThreadId, messageIndex);
      } else {
        join(firstIndex, messageIndex);
      }
    },
  };
};

/** Each conversation as indices into `messages`, in order. */
export const groupThreadIndices = (messages: readonly ThreadableMessage[]): number[][] => {
  const conversations = createDisjointSets(messages.length);
  const baseSubjectByIndex = messages.map(
    ({ precomputedBaseSubject, subject }) => precomputedBaseSubject ?? baseSubject(subject),
  );
  const messageIds = createMessageIdIndex(baseSubjectByIndex, conversations.join);
  const gmailThreads = createGmailThreadIndex(conversations.join);
  for (const [index, message] of messages.entries()) {
    // An extra edge, never a replacement: the headers are what link the copies other mailboxes hold.
    if (message.gmailThreadId !== null) {
      gmailThreads.add(message.gmailMailbox ?? '', message.gmailThreadId, index);
    }
    messageIds.addField(message.messageId, index);
    messageIds.addField(message.inReplyTo, index);
    for (const reference of message.references) messageIds.addField(reference, index);
  }
  return conversations.sets();
};

/** Keyed by the earliest member's id in input order, so a thread keeps its id until an older message is backfilled. */
export const groupIntoThreads = (
  messages: readonly ThreadableMessage[],
): ReadonlyMap<string, readonly string[]> =>
  new Map(
    groupThreadIndices(messages).flatMap(indices => {
      const ids = indices.flatMap(index => messages[index]?.id ?? []);
      const [firstId] = ids;
      return firstId === undefined ? [] : [[firstId, ids] as const];
    }),
  );
