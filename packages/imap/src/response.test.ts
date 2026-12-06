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

describe('response parser', () => {
  it('parses Dovecot greeting with capabilities', () => {
    const res = parseLine(
      '* OK [CAPABILITY IMAP4rev1 SASL-IR LOGIN-REFERRALS ID ENABLE IDLE LITERAL+ AUTH=PLAIN] Dovecot ready.\r\n',
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value).toEqual({
      kind: 'untagged',
      untagged: {
        kind: 'status',
        status: 'OK',
        code: {
          kind: 'capability',
          capabilities: [
            'IMAP4rev1',
            'SASL-IR',
            'LOGIN-REFERRALS',
            'ID',
            'ENABLE',
            'IDLE',
            'LITERAL+',
            'AUTH=PLAIN',
          ],
        },
        text: 'Dovecot ready.',
      },
    });
  });

  it('parses Gmail greeting without response code', () => {
    const res = parseLine('* OK Gimap ready for requests from 1.2.3.4 abc\r\n');
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value).toEqual({
      kind: 'untagged',
      untagged: {
        kind: 'status',
        status: 'OK',
        code: null,
        text: 'Gimap ready for requests from 1.2.3.4 abc',
      },
    });
  });

  it('parses untagged status responses: NO, BAD, BYE, PREAUTH', () => {
    expect(parseLine('* NO [ALERT] Server is in maintenance mode\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'status',
          status: 'NO',
          code: { kind: 'alert' },
          text: 'Server is in maintenance mode',
        },
      },
    });

    expect(parseLine('* BAD Syntax error in command\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'status',
          status: 'BAD',
          code: null,
          text: 'Syntax error in command',
        },
      },
    });

    expect(parseLine('* BYE Autologout; idle for too long\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'status',
          status: 'BYE',
          code: null,
          text: 'Autologout; idle for too long',
        },
      },
    });

    expect(parseLine('* PREAUTH Logged in as administrator\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'status',
          status: 'PREAUTH',
          code: null,
          text: 'Logged in as administrator',
        },
      },
    });
  });

  it('parses untagged CAPABILITY', () => {
    expect(parseLine('* CAPABILITY IMAP4rev1 UNSELECT IDLE NAMESPACE\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'capability',
          capabilities: ['IMAP4rev1', 'UNSELECT', 'IDLE', 'NAMESPACE'],
        },
      },
    });
  });

  it('parses untagged LIST with modified UTF-7 mailbox name', () => {
    expect(parseLine('* LIST (\\HasNoChildren \\Drafts) "/" "INBOX/&ZeVnLIqe-"\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'list',
          mailbox: {
            attributes: ['\\HasNoChildren', '\\Drafts'],
            delimiter: '/',
            name: 'INBOX/日本語',
          },
        },
      },
    });
  });

  it('parses untagged FLAGS, EXISTS, RECENT, EXPUNGE, SEARCH', () => {
    expect(parseLine('* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'untagged',
        untagged: {
          kind: 'flags',
          flags: ['\\Answered', '\\Flagged', '\\Deleted', '\\Seen', '\\Draft'],
        },
      },
    });

    expect(parseLine('* 42 EXISTS\r\n')).toEqual({
      ok: true,
      value: { kind: 'untagged', untagged: { kind: 'exists', count: 42 } },
    });

    expect(parseLine('* 2 RECENT\r\n')).toEqual({
      ok: true,
      value: { kind: 'untagged', untagged: { kind: 'recent', count: 2 } },
    });

    expect(parseLine('* 7 EXPUNGE\r\n')).toEqual({
      ok: true,
      value: { kind: 'untagged', untagged: { kind: 'expunge', seq: 7 } },
    });

    expect(parseLine('* SEARCH 1 3 5 8 13 21\r\n')).toEqual({
      ok: true,
      value: { kind: 'untagged', untagged: { kind: 'search', uids: [1, 3, 5, 8, 13, 21] } },
    });
  });

  it('parses unknown untagged responses without failing', () => {
    expect(parseLine('* STATUS INBOX (MESSAGES 123 UNSEEN 4)\r\n')).toMatchObject({
      ok: true,
      value: { kind: 'untagged', untagged: { kind: 'unknown', name: 'STATUS' } },
    });
  });

  it('parses tagged responses with and without codes', () => {
    expect(parseLine('A0001 OK [READ-WRITE] Select completed.\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'tagged',
        tag: 'A0001',
        status: 'OK',
        code: { kind: 'readWrite' },
        text: 'Select completed.',
      },
    });

    expect(parseLine('A0002 NO [AUTHENTICATIONFAILED] Authentication failed.\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'tagged',
        tag: 'A0002',
        status: 'NO',
        code: { kind: 'other', code: 'AUTHENTICATIONFAILED', args: [] },
        text: 'Authentication failed.',
      },
    });

    expect(parseLine('A0003 BAD Unknown command.\r\n')).toEqual({
      ok: true,
      value: {
        kind: 'tagged',
        tag: 'A0003',
        status: 'BAD',
        code: null,
        text: 'Unknown command.',
      },
    });
  });

  it('parses continuation responses', () => {
    expect(parseLine('+ go ahead\r\n')).toEqual({
      ok: true,
      value: { kind: 'continuation', text: 'go ahead' },
    });

    expect(parseLine('+\r\n')).toEqual({
      ok: true,
      value: { kind: 'continuation', text: '' },
    });
  });
});
