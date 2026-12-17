import type { ImapMessageSummary } from '@yozz.app/imap';
import type { FetchedBody } from '@yozz.app/mail/threads/bodies';
import { ATTACHMENT_KINDS } from '@yozz.app/mail/threads/thread';
import { describe, expect, it } from 'vitest';
import { decodeBody, decodeSummaries, encodeBody, SUMMARY_FIELDS } from './records.ts';

const SUMMARY: ImapMessageSummary = {
  seq: 1,
  uid: 7,
  flags: ['\\Seen'],
  internalDate: null,
  size: 1_024,
  envelope: null,
  references: [],
  gmailThreadId: null,
  attachmentNames: ['invoice.pdf'],
};

const BODY: FetchedBody = {
  paragraphs: ['Hello'],
  hasTextPart: true,
  htmlSaysMore: false,
  html: '<p>Hello</p>',
  inlineImagesTruncated: false,
  attachments: ATTACHMENT_KINDS.map(kind => ({
    name: `file.${kind}`,
    size: 3,
    kind,
    mimeType: 'application/octet-stream',
    content: new Uint8Array([1, 2, 3]),
  })),
  unsubscribe: { https: 'https://example.com/unsubscribe' },
  dkim: { from: 'ada@example.com', domain: 'example.com' },
};

const stored = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value));

describe('a stored summary', () => {
  it.each(Object.entries(SUMMARY_FIELDS))('without its %s is %s', (field, handling) => {
    const { [field]: _, ...rest } = stored(SUMMARY);
    const expected = {
      checked: null,
      defaulted: [{ ...rest, [field]: [] }],
      trusted: [rest],
    }[handling];
    expect(decodeSummaries([rest])).toEqual(expected);
  });
});

describe('a stored body', () => {
  it('comes back as it went in, attachment bytes included', () => {
    expect(decodeBody(JSON.parse(encodeBody(BODY)))).toEqual(BODY);
  });

  it.each(Object.keys(BODY))('with a damaged %s reads as absent', field => {
    expect(decodeBody({ ...JSON.parse(encodeBody(BODY)), [field]: 42 })).toBeNull();
  });

  it.each([
    ['a kind this version does not know', { kind: 'hologram' }],
    ['content that is not base64', { content: '%%%' }],
  ])('with an attachment of %s reads as absent', (_, damage) => {
    const body = JSON.parse(encodeBody(BODY));
    Object.assign(body.attachments[0], damage);
    expect(decodeBody(body)).toBeNull();
  });
});
