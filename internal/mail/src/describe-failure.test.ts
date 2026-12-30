import { describe, expect, it } from 'vitest';
import { describeMailFailure } from './describe-failure.ts';

describe('describeMailFailure', () => {
  it('distinguishes swapped IMAP/SMTP ports, unsupported ports, and invalid hostnames', () => {
    expect(
      describeMailFailure(
        { kind: 'unreachable', reason: 'invalid-target', port: 465, expectedPort: 993 },
        'imap.example.test',
      ),
    ).toBe("Port 465 isn't the IMAP port (993).");

    expect(
      describeMailFailure(
        { kind: 'unreachable', reason: 'invalid-target', port: 993, expectedPort: 465 },
        'smtp.example.test',
      ),
    ).toBe("Port 993 isn't the SMTP port (465).");

    expect(
      describeMailFailure(
        { kind: 'unreachable', reason: 'invalid-target', port: 587 },
        'smtp.example.test',
      ),
    ).toBe("Port 587 isn't supported. Use port 993 for IMAP or 465 for SMTP.");

    expect(
      describeMailFailure(
        { kind: 'unreachable', reason: 'invalid-target', port: 993 },
        '192.0.2.1',
      ),
    ).toBe("192.0.2.1 isn't a valid mail server name. Use a domain name like imap.example.com.");
  });

  it('names the mail server on unreachable failures and YOZZ on relay failures', () => {
    expect(
      describeMailFailure(
        { kind: 'unreachable', reason: 'connect-timed-out', port: 993 },
        'mail.example.test',
      ),
    ).toContain('mail.example.test');
    expect(
      describeMailFailure(
        { kind: 'unreachable', reason: 'connect-timed-out', port: 993 },
        'mail.example.test',
      ),
    ).toContain('993');

    expect(describeMailFailure({ kind: 'relay', reason: 'signed-out' }, 'mail.example.test')).toBe(
      'Your login has expired. Request a new link.',
    );
    expect(describeMailFailure({ kind: 'relay', reason: 'unreachable' }, 'mail.example.test')).toBe(
      "Couldn't reach YOZZ. Check your connection and try again.",
    );
  });
});
