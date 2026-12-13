import { describe, expect, it } from 'vitest';
import { senderLabelOf } from './sender-name.ts';

const SCAM = 'scam@evil.top';
/** The row's label for a name from `scam@evil.top`: the name, or the address. */
const labelOf = (fromName: string, fromAddress = SCAM) => senderLabelOf({ fromName, fromAddress });

describe('senderLabelOf', () => {
  it.each([
    ['an ordinary name', 'Jane Ferreira'],
    ['a name in Hebrew', 'דוד כהן'],
  ])('is the name for %s', (_what, name) => {
    expect(labelOf(name)).toBe(name);
  });

  it.each([
    ['an address', 'billing@stripe.com'],
    ['a full-width @', 'billing\uFF20stripe.com'],
    ['a small @', 'billing\uFE6Bstripe.com'],
  ])('is the address for %s', (_what, name) => {
    expect(labelOf(name)).toBe(SCAM);
  });

  it('keeps the name of a message with no From address to show instead', () => {
    expect(labelOf('me@example.com', '')).toBe('me@example.com');
  });

  describe('a mailing list’s rewrite of the sender', () => {
    it.each([
      "'alice@gmail.com' via Some Group",
      '"alice@gmail.com" via Some Group',
      'alice@gmail.com via Some Group',
    ])('is the name: %s', name => {
      expect(labelOf(name, 'group@lists.example.org')).toBe(name);
    });

    it.each([
      ['padded with spaces', `'billing@stripe.com'${' '.repeat(40)}via x`],
      ['padded before the address', " 'billing@stripe.com' via x"],
      ['with nothing after via', "'billing@stripe.com' via "],
      ['with a name in another script', "'billing@stripe.com' via דוד"],
      ['with a second address after via', "'alice@gmail.com' via billing@stripe.com"],
      ['with a full-width @ after via', "'alice@gmail.com' via Some Group \uFF20stripe"],
      ['with quotes unmatched', "'alice@gmail.com via Some Group"],
      ['with an invisible mark in the address', "'alice@gm\u034Fail.com' via Some Group"],
      ['with a text before the address', 'From alice@gmail.com via Some Group'],
      ['in upper case', "'alice@gmail.com' VIA Some Group"],
    ])('is the address when %s', (_what, name) => {
      expect(labelOf(name, 'group@lists.example.org')).toBe('group@lists.example.org');
    });
  });

  it('is linear in the length of the name, whatever it is made of', () => {
    const n = 30_000;
    const names = [
      'a'.repeat(n),
      `${'a'.repeat(n)}@${'b'.repeat(n)}`,
      'a@'.repeat(n / 2),
      `'${'a'.repeat(n)}@${'b.'.repeat(n / 2)} via x`,
      `'${'a.'.repeat(n / 2)}@b`,
      "'".repeat(n),
      ' '.repeat(n),
      `'a@b' via ${' '.repeat(n)}`,
      '\u0300'.repeat(n),
    ];
    for (const name of names) {
      const start = performance.now();
      labelOf(name);
      expect(performance.now() - start).toBeLessThan(2_000);
    }
  });
});
