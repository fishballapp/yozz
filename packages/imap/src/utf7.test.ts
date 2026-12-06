import { describe, expect, it } from 'vitest';
import { decodeModifiedUtf7, encodeModifiedUtf7 } from './utf7.ts';

describe('modified UTF-7 (RFC 3501 §5.1.3)', () => {
  it('encodes and decodes standard ASCII names and & character', () => {
    expect(encodeModifiedUtf7('INBOX')).toBe('INBOX');
    expect(decodeModifiedUtf7('INBOX')).toBe('INBOX');

    expect(encodeModifiedUtf7('Drafts & Notes')).toBe('Drafts &- Notes');
    expect(decodeModifiedUtf7('Drafts &- Notes')).toBe('Drafts & Notes');

    expect(encodeModifiedUtf7('&&')).toBe('&-&-');
    expect(decodeModifiedUtf7('&-&-')).toBe('&&');
  });

  it('matches exact RFC 3501 §5.1.3 wire encodings, including comma for slash', () => {
    const vectors: readonly (readonly [plain: string, wire: string])[] = [
      // Verbatim example from RFC 3501 §5.1.3 (`台北` exercises `,` replacing `/`).
      ['~peter/mail/台北/日本語', '~peter/mail/&U,BTFw-/&ZeVnLIqe-'],
      ['INBOX/草稿箱', 'INBOX/&g0l6P3ux-'],
      ['メール/受信トレイ', '&MOEw,DDr-/&U9dP4TDIMOwwpA-'],
    ];
    for (const [plain, wire] of vectors) {
      expect(encodeModifiedUtf7(plain)).toBe(wire);
      expect(decodeModifiedUtf7(wire)).toBe(plain);
    }
  });

  it('leaves unterminated or invalid shift sequences intact when decoding', () => {
    expect(decodeModifiedUtf7('INBOX/&unterminated')).toBe('INBOX/&unterminated');
    expect(decodeModifiedUtf7('INBOX/&***-')).toBe('INBOX/&***-');
  });
});
