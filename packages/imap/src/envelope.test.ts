import { describe, expect, it } from 'vitest';
import { stringToBytes } from './bytes.ts';
import { parseResponse } from './response.ts';
import { readLogicalLine, tokenizeLogicalLine } from './tokenizer.ts';

const parseLine = (text: string) => {
  const lineRes = readLogicalLine(stringToBytes(text));
  if (lineRes.status !== 'complete') throw new Error(`Incomplete line: ${text}`);
  const tokRes = tokenizeLogicalLine(lineRes.line);
  if (!tokRes.ok) {
    const msg = tokRes.reason.kind === 'protocol' ? tokRes.reason.detail : tokRes.reason.kind;
    throw new Error(`Tokenize error: ${msg}`);
  }
  return parseResponse(tokRes.value);
};

const parseFetch = (text: string) => {
  const res = parseLine(text);
  if (!res.ok) throw new Error(`Parse error: ${JSON.stringify(res.reason)}`);
  if (res.value.kind !== 'untagged' || res.value.untagged.kind !== 'fetch') {
    throw new Error(`Expected untagged fetch, got ${JSON.stringify(res.value)}`);
  }
  return res.value.untagged;
};

describe('envelope and fetch parsing', () => {
  it('parses Gmail-shaped FETCH response', () => {
    const raw =
      '* 1 FETCH (UID 54321 RFC822.SIZE 3456 INTERNALDATE "23-Aug-2026 10:15:00 +0000" FLAGS (\\Seen \\Flagged) ENVELOPE ("Sun, 23 Aug 2026 10:15:00 +0000" "=?UTF-8?B?VXBkYXRlIGZyb20gWW96eg==?=" ((NIL NIL "alice" "example.com")) ((NIL NIL "alice" "example.com")) ((NIL NIL "reply" "example.com")) ((NIL NIL "bob" "example.com")) NIL NIL "<inreply@example.com>" "<msg-101@example.com>"))\r\n';

    const fetch = parseFetch(raw);
    expect(fetch.seq).toBe(1);
    const { items } = fetch;

    expect(items.find(i => i.kind === 'uid')).toEqual({ kind: 'uid', uid: 54321 });
    expect(items.find(i => i.kind === 'size')).toEqual({ kind: 'size', size: 3456 });
    expect(items.find(i => i.kind === 'internalDate')).toEqual({
      kind: 'internalDate',
      date: '23-Aug-2026 10:15:00 +0000',
    });
    expect(items.find(i => i.kind === 'flags')).toEqual({
      kind: 'flags',
      flags: ['\\Seen', '\\Flagged'],
    });
    expect(items.find(i => i.kind === 'envelope')).toEqual({
      kind: 'envelope',
      envelope: {
        date: 'Sun, 23 Aug 2026 10:15:00 +0000',
        subject: 'Update from Yozz',
        subjectRaw: '=?UTF-8?B?VXBkYXRlIGZyb20gWW96eg==?=',
        from: [{ name: null, mailbox: 'alice', host: 'example.com' }],
        sender: [{ name: null, mailbox: 'alice', host: 'example.com' }],
        replyTo: [{ name: null, mailbox: 'reply', host: 'example.com' }],
        to: [{ name: null, mailbox: 'bob', host: 'example.com' }],
        cc: [],
        bcc: [],
        inReplyTo: '<inreply@example.com>',
        messageId: '<msg-101@example.com>',
      },
    });
  });

  it('parses Dovecot-shaped FETCH response with group address flattening and BODYSTRUCTURE names', () => {
    const raw =
      '* 2 FETCH (FLAGS (\\Seen) INTERNALDATE "17-Jul-1996 02:44:25 -0700" RFC822.SIZE 4421 UID 1002 BODYSTRUCTURE ((("TEXT" "PLAIN" ("CHARSET" "US-ASCII") NIL NIL "7BIT" 1152 23) ("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "8BIT" 2048 40) "ALTERNATIVE") ("IMAGE" "JPEG" ("NAME" "photo.jpg") NIL NIL "BASE64" 30000) "MIXED") ENVELOPE ("17-Jul-1996 02:44:25 -0700" "Meeting Agenda" ((NIL NIL "Core Team" NIL) ("Charlie" NIL "charlie" "example.com") ("David" NIL "david" "example.com") (NIL NIL NIL NIL)) NIL NIL ((NIL NIL "all" "example.com")) NIL NIL NIL "<meeting-1@example.com>"))\r\n';

    const { items } = parseFetch(raw);

    expect(items.find(i => i.kind === 'bodyStructure')).toEqual({
      kind: 'bodyStructure',
      attachmentNames: ['photo.jpg'],
    });
    // RFC 9051 §7.5.2 group syntax flattens to member addresses.
    expect(items.find(i => i.kind === 'envelope')).toMatchObject({
      kind: 'envelope',
      envelope: {
        from: [
          { name: 'Charlie', mailbox: 'charlie', host: 'example.com' },
          { name: 'David', mailbox: 'david', host: 'example.com' },
        ],
        subject: 'Meeting Agenda',
      },
    });
  });

  it('parses BODY[] {n} FETCH response containing bare LF, parentheses and asterisks', () => {
    const rawBody = 'Hello\n)\n*\nWorld\r\nTest';
    const bodyBytes = stringToBytes(rawBody);
    const headerBytes = stringToBytes(`* 3 FETCH (UID 42 BODY[] {${bodyBytes.length}}\r\n`);
    const footerBytes = stringToBytes(')\r\n');

    const totalBytes = new Uint8Array(headerBytes.length + bodyBytes.length + footerBytes.length);
    totalBytes.set(headerBytes, 0);
    totalBytes.set(bodyBytes, headerBytes.length);
    totalBytes.set(footerBytes, headerBytes.length + bodyBytes.length);

    const lineRes = readLogicalLine(totalBytes);
    if (lineRes.status !== 'complete') {
      throw new Error(`Expected complete line, got ${lineRes.status}`);
    }

    const tokRes = tokenizeLogicalLine(lineRes.line);
    if (!tokRes.ok) throw new Error(`Tokenize error: ${JSON.stringify(tokRes.reason)}`);

    const resp = parseResponse(tokRes.value);
    expect(resp).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'fetch',
          seq: 3,
          items: [
            { kind: 'uid', uid: 42 },
            { kind: 'body', section: '', bytes: bodyBytes },
          ],
        },
      },
    });
  });
});
