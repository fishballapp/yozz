import { describe, expect, it } from 'vitest';
import {
  addresseesOf,
  inboxesOf,
  isArchived,
  isOnServer,
  isTrashed,
  type Message,
  resolveHandles,
  selectRawCopy,
  senderCheckOf,
  signedByOf,
  toParagraphs,
  VAULT_UID_VALIDITY,
} from './thread.ts';

describe('isArchived', () => {
  it('is a thread with archive mail and nothing left in the inbox', () => {
    expect(isArchived({ folders: ['archive'] })).toBe(true);
    expect(isArchived({ folders: ['sent', 'archive'] })).toBe(true);
    // A reply that landed after the archive brings the conversation back, as in Gmail.
    expect(isArchived({ folders: ['inbox', 'archive'] })).toBe(false);
    expect(isArchived({ folders: ['inbox', 'sent'] })).toBe(false);
  });
});

describe('isTrashed', () => {
  it('is a thread whose every message sits in Trash', () => {
    expect(isTrashed({ folders: ['trash'] })).toBe(true);
    // Half of it deleted is not deleted: the rest is still live mail.
    expect(isTrashed({ folders: ['inbox', 'trash'] })).toBe(false);
    expect(isTrashed({ folders: ['sent', 'trash'] })).toBe(false);
    expect(isTrashed({ folders: [] })).toBe(false);
  });
});

const at = (mailbox: string, folder: 'inbox' | 'sent' | 'archive', uid = 1) => ({
  mailbox,
  folder,
  uidValidity: 1,
  uid,
});

const message = (overrides: Partial<Message>): Message => ({
  id: 'm',
  fromName: 'Dana',
  fromAddress: 'dana@ferndale.example',
  toAddress: 'jason@jyu.example',
  at: 1,
  body: [],
  ...overrides,
});

describe('isOnServer', () => {
  // This tab's copy of a message it has just sent, or sent mail the vault holds.
  const local = {
    mailbox: 'jason@jyu.example',
    folder: 'sent' as const,
    uidValidity: VAULT_UID_VALIDITY,
    uid: 0,
  };

  it('is a conversation with at least one copy a server holds', () => {
    const reply = message({ id: 'reply', locations: [local] });
    const original = message({ locations: [at('jason@jyu.example', 'inbox')] });
    expect(isOnServer({ messages: [original, reply] })).toBe(true);
  });

  it('is not one made only of copies no server issued, or of drafts', () => {
    expect(isOnServer({ messages: [message({ locations: [local] })] })).toBe(false);
    expect(isOnServer({ messages: [message({ isDraft: true })] })).toBe(false);
  });
});

describe('inboxesOf', () => {
  it('names each mailbox a message arrived at once, wherever it has been filed since', () => {
    const copies = message({
      locations: [
        at('jason@jyu.example', 'inbox', 1),
        at('jason@jyu.example', 'inbox', 2),
        at('hello@stillwater.example', 'archive'),
      ],
    });
    expect(inboxesOf(copies)).toEqual(['jason@jyu.example', 'hello@stillwater.example']);
  });

  it('leaves out your own Sent copy, so mail you sent landed nowhere unless you copied yourself', () => {
    expect(inboxesOf(message({ locations: [at('jason@jyu.example', 'sent')] }))).toEqual([]);
    expect(
      inboxesOf(
        message({
          locations: [at('jason@jyu.example', 'sent'), at('hello@stillwater.example', 'inbox')],
        }),
      ),
    ).toEqual(['hello@stillwater.example']);
    expect(inboxesOf(message({}))).toEqual([]);
  });

  it('never counts the sending mailbox, so a deleted Sent copy in Trash is not an arrival', () => {
    const deleted = message({
      fromAddress: 'Jason@JYU.example',
      locations: [{ mailbox: 'jason@jyu.example', folder: 'trash', uidValidity: 1, uid: 1 }],
    });
    expect(inboxesOf(deleted)).toEqual([]);
  });
});

describe('addresseesOf', () => {
  const owned = ['jason@jyu.example', 'hello@stillwater.example'];

  it('reads To then Cc in header order, every address you own as one "me"', () => {
    const addressed = message({
      to: [{ name: 'Dad', address: 'dad@jyu.example' }, { address: 'Jason@JYU.example' }],
      cc: [{ address: 'hello@stillwater.example' }, { address: 'mei@example.com' }],
    });
    expect(addresseesOf(addressed, owned)).toEqual([
      { name: 'Dad', address: 'dad@jyu.example' },
      'me',
      { address: 'mei@example.com' },
    ]);
  });

  it('names an address once when To and Cc both carry it, and keeps two people of one name', () => {
    const addressed = message({
      to: [
        { name: 'Sam', address: 'sam@one.example' },
        { name: 'Sam', address: 'sam@two.example' },
      ],
      cc: [{ name: 'Sam', address: 'SAM@one.example' }],
    });
    expect(addresseesOf(addressed, owned)).toEqual([
      { name: 'Sam', address: 'sam@one.example' },
      { name: 'Sam', address: 'sam@two.example' },
    ]);
  });

  it('is empty for a Bcc that names nobody, and for a draft with no envelope', () => {
    expect(addresseesOf(message({ to: [], cc: [] }), owned)).toEqual([]);
    expect(addresseesOf(message({}), owned)).toEqual([]);
  });
});

describe('toParagraphs', () => {
  it('splits on blank lines and keeps single line breaks inside a paragraph', () => {
    expect(toParagraphs('a\r\nb\r\n\r\n\r\nc\n')).toEqual(['a\nb', 'c']);
  });
});

describe('resolveHandles', () => {
  const threads = [
    { id: 'mid/<a@x>', messages: [{ id: 'mid/<a@x>' }, { id: 'mid/<b@x>' }] },
    { id: 'mid/<c@x>', messages: [{ id: 'mid/<c@x>' }] },
  ];

  it('names each conversation once, by its own id or any message in it', () => {
    expect(
      resolveHandles(threads, ['mid/<b@x>', 'mid/<a@x>', 'mid/<c@x>', 'nope', 'nope']),
    ).toEqual([
      { id: 'mid/<b@x>', thread: threads[0] },
      { id: 'mid/<c@x>', thread: threads[1] },
      { id: 'nope', thread: null },
    ]);
  });
});

describe('senderCheckOf', () => {
  it('vouches for the address the reader shows, whatever the case, naming who signed', () => {
    expect(
      senderCheckOf({ from: 'Billing@Stripe.com', domain: 'stripe.com' }, 'billing@stripe.com'),
    ).toEqual({ status: 'verified', signedBy: 'stripe.com' });
  });

  it('names the signing domain even when it is not the From domain', () => {
    expect(
      senderCheckOf({ from: 'a@mail.stripe.com', domain: 'stripe.com' }, 'a@mail.stripe.com'),
    ).toEqual({ status: 'verified', signedBy: 'stripe.com' });
  });

  it('does not vouch for a message whose shown sender is another address', () => {
    // Signed for one mailbox of the domain while the envelope shows another.
    const signed = { from: 'billing@stripe.com', domain: 'stripe.com' };
    expect(senderCheckOf(signed, 'ceo@stripe.com')).toEqual({ status: 'unverified' });
    expect(
      senderCheckOf({ from: 'a+news@stripe.com', domain: 'stripe.com' }, 'a@stripe.com'),
    ).toEqual({ status: 'unverified' });
  });

  it('does not vouch for a verdict about another domain than the address the server shows', () => {
    // postal-mime may read a different mailbox from a header than the server's ENVELOPE does (RFC 5322
    // comments); the shown address is the server's, so a signature for another From vouches for nothing.
    expect(
      senderCheckOf({ from: 'attacker@evil.com', domain: 'evil.com' }, 'ceo@victim.com'),
    ).toEqual({ status: 'unverified' });
  });

  it('has nothing to compare when no signature vouched for a From', () => {
    expect(senderCheckOf(null, 'billing@stripe.com')).toEqual({ status: 'unverified' });
  });
});

describe('signedByOf', () => {
  it('is the signing domain when verified, null otherwise or when not checked yet', () => {
    expect(signedByOf({ status: 'verified', signedBy: 'stripe.com' })).toBe('stripe.com');
    expect(signedByOf({ status: 'unverified' })).toBeNull();
    expect(signedByOf(undefined)).toBeNull();
  });
});

describe('selectRawCopy', () => {
  const loc = (
    mailbox: string,
    folder: 'inbox' | 'sent' | 'archive' | 'trash' | 'junk',
    uid = 1,
    uidValidity = 1,
    rawSize?: number,
  ) => ({ mailbox, folder, uidValidity, uid, ...(rawSize !== undefined && { rawSize }) });

  it('ignores vault-only copies and prefers non-sent copies deterministically', () => {
    expect(selectRawCopy([loc('a@x', 'sent', 1, VAULT_UID_VALIDITY)])).toBeUndefined();
    const sent = loc('a@x', 'sent', 1, 1, 500);
    const archived = loc('b@x', 'archive', 2, 1, 700);
    const inboxB = loc('b@x', 'inbox', 3, 1, 800);
    const inboxA = loc('a@x', 'inbox', 9, 1, 900);
    expect(selectRawCopy([sent, archived])).toEqual(archived);
    expect(selectRawCopy([sent, archived, inboxB])).toEqual(inboxB);
    expect(selectRawCopy([inboxB, inboxA])).toEqual(inboxA);
  });

  it('restricts to the preferred mailbox (case-insensitively) when it holds a copy', () => {
    const inboxA = loc('alice@x.test', 'inbox', 1, 1, 500);
    const sentB = loc('bob@x.test', 'sent', 2, 1, 600);
    const archiveB = loc('bob@x.test', 'archive', 3, 1, 650);
    expect(selectRawCopy([inboxA, sentB, archiveB], 'BOB@X.TEST')).toEqual(archiveB);
    expect(selectRawCopy([inboxA, sentB], 'bob@x.test')).toEqual(sentB);
    expect(selectRawCopy([inboxA, sentB], 'carol@x.test')).toEqual(inboxA);
    const upper = loc('User@example.com', 'inbox', 1, 1, 500);
    const lower = loc('user@example.com', 'inbox', 2, 1, 600);
    expect(selectRawCopy([upper, lower], 'user@example.com')).toEqual(lower);
    expect(selectRawCopy([lower, upper], 'User@example.com')).toEqual(upper);
  });
});
