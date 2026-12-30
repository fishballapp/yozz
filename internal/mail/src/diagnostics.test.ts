import { describe, expect, it } from 'vitest';
import type { MailConnectionFailure } from './connection.ts';
import {
  buildMailDiagnostic,
  formatMailDiagnostic,
  isReportableMailFailure,
  privateStringsOf,
  recipientStringsOf,
  scrubServerReply,
} from './diagnostics.ts';

const QQ = { host: 'imap.qq.com', port: 993 };

const imapNo = (
  text: string,
  code: string,
  args: readonly string[] = [],
): MailConnectionFailure => ({
  kind: 'imap',
  reason: { kind: 'no', text, code: { kind: 'other', code, args } },
});

describe('isReportableMailFailure', () => {
  it('reports protocol and transport failures, never what the person fixes or chose', () => {
    const verdicts = (
      [
        [{ kind: 'auth', text: 'Invalid credentials' }, false],
        [{ kind: 'cancelled' }, false],
        [{ kind: 'smtp', reason: { kind: 'too-large', limitBytes: 25_000_000 } }, false],
        [{ kind: 'smtp', reason: { kind: 'reply', code: 550, text: 'nope' } }, true],
        [{ kind: 'smtp', reason: { kind: 'unconfirmed', detail: 'closed' } }, true],
        [{ kind: 'imap', reason: { kind: 'closed' } }, true],
        [{ kind: 'tls', detail: 'bad certificate' }, true],
        [{ kind: 'relay', reason: 'unreachable' }, true],
        [{ kind: 'relay', reason: 'lookup-failed' }, true],
        [{ kind: 'relay', reason: 'signed-out' }, false],
        [{ kind: 'relay', reason: 'rate-limited' }, false],
        [{ kind: 'unreachable', reason: 'connect-failed', port: 993 }, true],
        [{ kind: 'unreachable', reason: 'connect-timed-out', port: 993 }, true],
        [{ kind: 'unreachable', reason: 'invalid-target', port: 587 }, false],
        [{ kind: 'unreachable', reason: 'host-not-found', port: 993 }, false],
        [{ kind: 'unreachable', reason: 'not-public', port: 993 }, false],
        [{ kind: 'stalled' }, true],
        [{ kind: 'error', detail: "Couldn't download Acme term sheet.pdf" }, false],
      ] as const
    ).map(([failure, expected]) => [failure.kind, isReportableMailFailure(failure), expected]);
    expect(verdicts.filter(([, actual, expected]) => actual !== expected)).toEqual([]);
  });
});

describe('scrubServerReply', () => {
  it('removes email addresses, Message-IDs and quoted names', () => {
    expect(
      scrubServerReply(
        'Mailbox "Clients/Acme" full for jason@example.com, see <abc.123@mx.example>',
      ),
    ).toBe('Mailbox "[redacted]" full for [redacted], see [redacted]');
  });

  it('removes the known private strings it is handed, case-insensitively, before anything else', () => {
    expect(
      scrubServerReply('NO Projects/ClientX does not exist for user JSMITH at example.org', [
        'Projects/ClientX',
        'jsmith',
        'example.org',
      ]),
    ).toBe('NO [redacted] does not exist for user [redacted] at [redacted]');
  });

  it('removes a whole address even when its domain is a known string', () => {
    expect(
      scrubServerReply('Recipient alice.smith@gmail.com rejected', [
        'jason@gmail.com',
        'gmail.com',
      ]),
    ).toBe('Recipient [redacted] rejected');
  });

  it('reads only the start of an enormous reply, in linear time', () => {
    const hostile = `${'a'.repeat(50_000)}@${'b.'.repeat(50_000)}`;
    const started = performance.now();
    expect(scrubServerReply(hostile).length).toBeLessThanOrEqual(120);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('leaves words alone for a known string too short to redact safely', () => {
    expect(scrubServerReply('Message is too big', ['is'])).toBe('Message is too big');
  });

  it('removes recipient addresses named in an SMTP refusal', () => {
    expect(scrubServerReply('Recipient address rejected: bob.smith+tag@corp.co.uk', [])).toBe(
      'Recipient address rejected: [redacted]',
    );
  });

  it('removes IPv4 and IPv6 addresses', () => {
    expect(
      scrubServerReply('Connection from 203.0.113.7 and 2001:db8::8a2e:370:7334 refused'),
    ).toBe('Connection from [redacted] and [redacted] refused');
  });

  it('removes long opaque tokens and keeps long plain words', () => {
    expect(
      scrubServerReply(
        'Session dGhpcyBpcyBhIHNlY3JldCB0b2tlbg== expired, AUTHENTICATIONFAILED internationalization',
      ),
    ).toBe('Session [redacted] expired, AUTHENTICATIONFAILED internationalization');
    expect(scrubServerReply('id 9f86d081884c7d659a2feaa0c55ad015 x')).toBe('id [redacted] x');
  });

  it('collapses control characters and newlines into single spaces', () => {
    expect(scrubServerReply('line one\r\n\tline\u0000two‮three')).toBe('line one line two three');
  });

  it('caps the reply at 120 characters', () => {
    const scrubbed = scrubServerReply('word '.repeat(60));
    expect(scrubbed.length).toBeLessThanOrEqual(120);
    expect(scrubbed.endsWith('…')).toBe(true);
  });
});

describe('buildMailDiagnostic', () => {
  it('keeps an allowlisted IMAP code name and drops its arguments', () => {
    const diagnostic = buildMailDiagnostic({
      client: 'web',
      operation: 'imap.append',
      endpoint: QQ,
      folderRole: 'sent',
      failure: imapNo('Mailbox does not exist', 'TRYCREATE', ['Sent Messages']),
    });
    expect(diagnostic).toEqual({
      client: 'web',
      operation: 'imap.append',
      host: 'imap.qq.com',
      port: 993,
      folderRole: 'sent',
      failureKind: 'imap',
      protocolCode: 'NO [TRYCREATE]',
      serverReply: 'Mailbox does not exist',
    });
  });

  it('drops an unknown IMAP code, which could carry anything', () => {
    const diagnostic = buildMailDiagnostic({
      client: 'web',
      operation: 'imap.sync',
      endpoint: QQ,
      failure: imapNo('Try later', 'X-ACME-jason@example.com'),
    });
    expect(diagnostic.protocolCode).toBe('NO');
  });

  it('names a BYE with ALERT, and a dropped connection by its kind', () => {
    const bye = buildMailDiagnostic({
      client: 'cli',
      version: '0.5.0',
      operation: 'imap.sync',
      endpoint: QQ,
      failure: {
        kind: 'imap',
        reason: { kind: 'bye', text: 'Server going down', code: { kind: 'alert' } },
      },
    });
    expect(bye.protocolCode).toBe('BYE [ALERT]');
    const closed = buildMailDiagnostic({
      client: 'web',
      operation: 'imap.fetch',
      endpoint: QQ,
      failure: { kind: 'imap', reason: { kind: 'closed' } },
    });
    expect(closed).toEqual({
      client: 'web',
      operation: 'imap.fetch',
      host: 'imap.qq.com',
      port: 993,
      failureKind: 'imap',
      protocolCode: 'closed',
    });
  });

  it('pairs an SMTP code with its RFC 3463 status and keeps the status out of the reply', () => {
    const diagnostic = buildMailDiagnostic({
      client: 'web',
      operation: 'smtp.submit',
      endpoint: { host: 'smtp.qq.com', port: 465 },
      failure: {
        kind: 'smtp',
        reason: { kind: 'reply', code: 550, text: '5.7.1 Relaying denied for amy@example.com' },
      },
      redact: [],
    });
    expect(diagnostic.protocolCode).toBe('550 5.7.1');
    expect(diagnostic.serverReply).toBe('Relaying denied for [redacted]');
  });

  it('refuses an email address as the host, and drops the port with it', () => {
    const diagnostic = buildMailDiagnostic({
      client: 'web',
      operation: 'imap.connect',
      endpoint: { host: 'user@qq.com', port: 993 },
      failure: { kind: 'tls', detail: 'user@qq.com: certificate expired' },
    });
    expect(diagnostic.host).toBeUndefined();
    expect(diagnostic.port).toBeUndefined();
    expect(formatMailDiagnostic(diagnostic)).not.toContain('qq.com');
  });

  it('accepts IP addresses and hostnames as hosts, and rejects paths and spaces', () => {
    const hostOf = (host: string) =>
      buildMailDiagnostic({ client: 'web', operation: 'imap.connect', endpoint: { host, port: 1 } })
        .host;
    expect(
      [
        '10.0.0.1',
        '::1',
        'Mail.Example.COM',
        'a/b',
        'mail example.com',
        '-bad.example',
        '',
        ':::',
        '1::2::3',
      ].map(hostOf),
    ).toEqual([
      '10.0.0.1',
      '::1',
      'mail.example.com',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('brackets an IPv6 server so its port reads apart', () => {
    expect(
      formatMailDiagnostic(
        buildMailDiagnostic({
          client: 'web',
          operation: 'imap.connect',
          endpoint: { host: '2001:db8::1', port: 993 },
        }),
      ),
    ).toBe('client: web\noperation: imap.connect\nserver: [2001:db8::1]:993');
  });

  it("sends none of this client's own error text, which can name a file or a draft", () => {
    const diagnostic = buildMailDiagnostic({
      client: 'web',
      operation: 'vault.sent-copy',
      failure: { kind: 'error', detail: "Couldn't download Acme merger term sheet.pdf" },
    });
    expect(diagnostic).toEqual({
      client: 'web',
      operation: 'vault.sent-copy',
      failureKind: 'error',
    });
  });

  it('leaves no address, login or custom folder in the formatted text', () => {
    const text = formatMailDiagnostic(
      buildMailDiagnostic({
        client: 'cli',
        version: '0.5.0',
        operation: 'imap.move',
        endpoint: QQ,
        folderRole: 'archive',
        failure: imapNo(
          'Cannot move to Clients 2026 for jason.yu: quota of jason.yu@qq.com exceeded',
          'OVERQUOTA',
        ),
        redact: ['Clients 2026', 'jason.yu', 'jason.yu@qq.com', 'qq.com'],
      }),
    );
    expect(text).toBe(
      [
        'client: cli',
        'version: 0.5.0',
        'operation: imap.move',
        'server: imap.qq.com:993',
        'folder: archive',
        'kind: imap',
        'code: NO [OVERQUOTA]',
        'reply: Cannot move to [redacted] for [redacted]: quota of [redacted] exceeded',
      ].join('\n'),
    );
  });

  it('puts a relay or unreachable reason in code without repeating it in reply', () => {
    expect(
      formatMailDiagnostic(
        buildMailDiagnostic({
          client: 'web',
          operation: 'imap.connect',
          endpoint: QQ,
          failure: { kind: 'unreachable', reason: 'connect-timed-out', port: 993 },
        }),
      ),
    ).toBe(
      'client: web\noperation: imap.connect\nserver: imap.qq.com:993\nkind: unreachable\ncode: connect-timed-out',
    );
  });

  it('knows only the step and the server when the failure did not survive', () => {
    expect(
      formatMailDiagnostic(
        buildMailDiagnostic({
          client: 'web',
          operation: 'imap.append',
          endpoint: QQ,
          folderRole: 'sent',
        }),
      ),
    ).toBe('client: web\noperation: imap.append\nserver: imap.qq.com:993\nfolder: sent');
  });
});

describe('privateStringsOf', () => {
  it('names the address, its halves, and both logins and passwords', () => {
    expect(
      privateStringsOf({
        address: 'me@example.org',
        smtp: { host: 'smtp.example.org', port: 465, username: 'smtp-login', password: 'pw-1' },
        imap: { host: 'imap.example.org', port: 993, username: 'me@example.org', password: 'pw-2' },
      }),
    ).toEqual([
      'me@example.org',
      'me',
      'example.org',
      'smtp-login',
      'pw-1',
      'me@example.org',
      'me',
      'example.org',
      'pw-2',
    ]);
  });
});

describe('recipientStringsOf', () => {
  it('names each recipient as typed, its name, and its address and halves', () => {
    expect(
      recipientStringsOf({
        to: 'Kate Lee <kate@harbour.example>',
        cc: '',
        bcc: 'ops@acme.example',
      }),
    ).toEqual([
      'Kate Lee <kate@harbour.example>',
      'Kate Lee',
      'kate@harbour.example',
      'kate',
      'harbour.example',
      'ops@acme.example',
      'ops',
      'acme.example',
    ]);
  });
});
