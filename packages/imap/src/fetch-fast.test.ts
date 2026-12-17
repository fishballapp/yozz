import { describe, expect, it } from 'vitest';
import { stringToBytes } from './bytes.ts';
import { drainFetchSummaries } from './fetch-fast.ts';
import type { ImapMessageSummary } from './fetch-projection.ts';

const drain = (unread: string) => {
  const summaries: ImapMessageSummary[] = [];
  const { consumedBytes, remainder } = drainFetchSummaries(stringToBytes(unread), 1024, summaries);
  return { consumedBytes, remainder, uids: summaries.map(({ uid }) => uid) };
};

const FULL_RESPONSE = [
  '* 1 FETCH (UID 200 X-GM-THRID 1834682380345891234 FLAGS (\\Seen $Label)',
  ' INTERNALDATE "23-Aug-2026 09:00:00 +0000" RFC822.SIZE 1520',
  ' ENVELOPE ("Sun, 23 Aug 2026 09:00:00 +0000" "Hi" (("Ann" NIL "ann" "example.com")) NIL NIL NIL NIL NIL NIL "<a@example.com>")',
  ' BODYSTRUCTURE (("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 12 1 NIL NIL)',
  '("APPLICATION" "PDF" ("NAME" "other.pdf") NIL NIL "BASE64" 99 NIL ("ATTACHMENT" ("FILENAME" {5}\r\na.pdf))) "MIXED")',
  ' BODY[HEADER.FIELDS (REFERENCES)] {41}\r\nReferences: <b@example.com>\r\n <c@e.com>\r\n)\r\n',
].join('');

describe('drainFetchSummaries', () => {
  it('reads every item the summary fetch asks for', () => {
    const summaries: ImapMessageSummary[] = [];
    drainFetchSummaries(stringToBytes(FULL_RESPONSE), 1024, summaries);
    expect(summaries).toEqual([
      {
        seq: 1,
        uid: 200,
        flags: ['\\Seen', '$Label'],
        internalDate: '23-Aug-2026 09:00:00 +0000',
        size: 1520,
        envelope: {
          date: 'Sun, 23 Aug 2026 09:00:00 +0000',
          subject: 'Hi',
          subjectRaw: 'Hi',
          from: [{ name: 'Ann', mailbox: 'ann', host: 'example.com' }],
          sender: [],
          replyTo: [],
          to: [],
          cc: [],
          bcc: [],
          inReplyTo: null,
          messageId: '<a@example.com>',
        },
        references: ['<b@example.com>', '<c@e.com>'],
        gmailThreadId: '1834682380345891234',
        attachmentNames: ['a.pdf'],
      },
    ]);
  });

  it('leaves a response cut at any byte whole and asks for more input', () => {
    const first = '* 9 FETCH (UID 7 FLAGS ())\r\n';
    const misreadCuts = Array.from({ length: FULL_RESPONSE.length }, (_, cut) => cut).filter(
      cut => {
        const { consumedBytes, remainder, uids } = drain(first + FULL_RESPONSE.slice(0, cut));
        return (
          consumedBytes !== first.length || remainder !== 'needs-more-input' || uids.join() !== '7'
        );
      },
    );
    expect(misreadCuts).toEqual([]);
  });

  it.each([
    ['a tagged completion', 'A0001 OK done\r\n'],
    ['another untagged response', '* 7 EXISTS\r\n'],
    ['an escape in a quoted string', '* 2 FETCH (INTERNALDATE "a\\"b")\r\n'],
    ['a literal over the limit', '* 2 FETCH (INTERNALDATE {1025}\r\n'],
    // More input would never complete these, so waiting for it would hang the command.
    ['a body structure left open', '* 2 FETCH (BODYSTRUCTURE ("TEXT" "PLAIN"\r\n'],
    ['a nested list left open', '* 2 FETCH (BODYSTRUCTURE ("TEXT" ("A" "B"\r\n'],
    ['a quoted string left open', '* 2 FETCH (INTERNALDATE "abc)\r\n'],
    ['a flag list left open', '* 2 FETCH (FLAGS (\\Seen\r\n'],
  ])('hands %s to the general parser after the responses before it', (_, response) => {
    const first = '* 1 FETCH (UID 7 FLAGS ())\r\n';
    expect(drain(first + response)).toEqual({
      consumedBytes: first.length,
      remainder: 'needs-general-parser',
      uids: [7],
    });
  });

  it('reads nothing from input with a byte outside ASCII, where offsets would drift', () => {
    expect(drain('* 1 FETCH (UID 7)\r\n* 2 FETCH (INTERNALDATE "é")\r\n')).toEqual({
      consumedBytes: 0,
      remainder: 'needs-general-parser',
      uids: [],
    });
  });
});
