import { describe, expect, it } from 'vitest';
import { parseBody } from './bodies.ts';
import { htmlHasWordsTextLacks, htmlToText } from './html-text.ts';

const textOf = (html: string) => htmlToText(html).trim();

describe('the target written beside a link', () => {
  it.each([
    [
      'a data-href before it',
      '<a data-href="https://bank.example/" href="https://evil.example/">Sign in</a>',
      'Sign in (https://evil.example/)',
    ],
    [
      'a name that is a URL',
      '<a name="https://bank.example/" href="https://evil.example/">Sign in</a>',
      'Sign in (https://evil.example/)',
    ],
    [
      'an href inside a quoted title',
      `<a title='href="https://bank.example/"' href="https://evil.example/">Sign in</a>`,
      'Sign in (https://evil.example/)',
    ],
    [
      'a second href, which a browser ignores',
      '<a HREF="https://evil.example/" href="https://bank.example/">Sign in</a>',
      'Sign in (https://evil.example/)',
    ],
    [
      'an empty href first, which leaves no target',
      '<a href href="https://bank.example/">Sign in</a>',
      'Sign in',
    ],
    [
      'only an href of another name',
      '<a data-href="https://bank.example/" xlink:href="https://bank.example/">Sign in</a>',
      'Sign in',
    ],
  ])('is the href a browser follows, past %s', (_what, html, text) => {
    expect(textOf(html)).toBe(text);
  });

  it.each([
    ['an =', 'href=https://x.example/verify?token=abc', 'https://x.example/verify?token=abc'],
    ['a quote', `href=https://x.example/it's`, `https://x.example/it's`],
    ['a closing slash', 'href=https://x.example/a/', 'https://x.example/a/'],
    ['a line break before its value', 'href =\n https://x.example/a id=b', 'https://x.example/a'],
  ])('keeps an unquoted one whole through %s', (_what, attribute, target) => {
    expect(textOf(`<a ${attribute}>Verify</a>`)).toBe(`Verify (${target})`);
  });

  it('keeps a parameter that is spelled like an entity', () => {
    expect(textOf('<a href="https://x.example/?a=1&copy=2&reg2=3&amp;b=4">Open</a>')).toBe(
      'Open (https://x.example/?a=1&copy=2&reg2=3&b=4)',
    );
  });
});

describe('words malformed markup cannot hide', () => {
  const text = 'Your code is 123456';

  it.each([
    ['a stray quote after an attribute', `<td width="10""><p>${text}</p>`],
    ['an apostrophe in an unquoted value', `<p class=it's>${text}</p>`],
    ['a stray quote where an attribute starts', `<p ">${text}</p>`],
    ['an = where an attribute starts', `<p =">${text}</p>`],
    ['an unclosed head', `<html><head><meta charset="utf-8"><p>${text}</p></html>`],
    ['an unclosed head with no tag after it', `<head><title>Hi</title>${text}`],
    ['a comment closed as it opens', `<!-->${text}`],
    ['a comment closed by its third dash', `<!--->${text}`],
    ['a comment closed with a !', `<!-- foo --!>${text}`],
    ['an unknown declaration', `<!foo "bar>${text}`],
    ['an end tag with no name', `</ foo>${text}`],
    ['an end tag with attributes', `<style>.a{}</style foo=">">${text}`],
    ['a comment that only CSS opens', `<style><!--</style>${text}`],
    ['a script that opens a comment', `<script><!--<script></script><!--</script>${text}`],
    ['a template in a template', `<template><template></template>x</template>${text}`],
    ['an end tag quoted inside a template', `<template><b a="</template>"></template>${text}`],
    ['an SVG title closed as it opens', `<svg><title/></svg>${text}`],
    [
      'an SVG title closed as it opens, right before them',
      `<svg><text><title/>${text}</text></svg>`,
    ],
    ['an unclosed SVG style', `<svg><style></svg>${text}`],
    ['CDATA inside SVG', `<svg><text><![CDATA[${text}]]></text></svg>`],
  ])('past %s', (_what, html) => {
    expect(textOf(html)).toBe(text);
    expect(htmlHasWordsTextLacks('Hello', html)).toBe(true);
    // Any other script takes the slower comparison.
    expect(htmlHasWordsTextLacks('你好', html)).toBe(true);
  });

  it.each([`<td width="10"">`, `<p class=it's>`])(
    'flags a message whose HTML says more behind %s',
    async tag => {
      const raw = [
        'Content-Type: multipart/alternative; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'See you on Friday.',
        '--b',
        'Content-Type: text/html; charset=utf-8',
        '',
        `${tag}See you on Friday.<p>The meeting is cancelled.</p>`,
        '--b--',
        '',
      ].join('\r\n');
      const { body } = await parseBody(new TextEncoder().encode(raw), async () => []);
      expect(body.paragraphs).toEqual(['See you on Friday.']);
      expect(body.htmlSaysMore).toBe(true);
    },
  );

  it('past a text box, whose own markup is words', () => {
    expect(textOf(`<textarea><!-- &amp; <b></textarea>${text}`)).toBe(`<!-- & <b>${text}`);
  });

  it('past a no-break space a URL would otherwise run through', () => {
    expect(htmlHasWordsTextLacks('See', 'See https://x.example/&nbsp;cancelled')).toBe(true);
  });
});

describe('what stays out of the text', () => {
  it.each([
    ['a script', '<script>if (a < b) document.write("<p>No</p>")</script>'],
    ['a script closed inside its own comment', '<script><!--<script></script>No--></script>'],
    ['a style', '<STYLE>.a > .b{}</style >'],
    ['a title', '<head><title>No <b>no</b></title></head>'],
    ['nested templates', '<template>No<template>no</template>no</template>'],
    ['a comment', '<!-- No > <p>no</p> -- ! > -->'],
    ['a doctype', '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0//EN">'],
    ['an XML declaration', '<?xml version="1.0"?>'],
    ['a CSS block in SVG', '<svg><style><![CDATA[.a > .b{}]]></style></svg>'],
    ['a > in an attribute', '<img alt="No > no">'],
  ])('leaves out %s', (_what, html) => {
    expect(textOf(`${html}Hello`)).toBe('Hello');
    expect(htmlHasWordsTextLacks('Hello', `${html}Hello`)).toBe(false);
  });

  it('does not split a word at a comment or an inline tag', () => {
    expect(textOf('can<!-- x -->cel<b>led</b>')).toBe('cancelled');
    expect(htmlHasWordsTextLacks('cancelled', 'can<!-- x -->cel<b>led</b>')).toBe(false);
  });

  it('keeps a < that opens no tag', () => {
    expect(textOf('1 < 2 <3 </')).toBe('1 < 2 <3 </');
  });

  it('reads a tag by its whole name', () => {
    expect(textOf('a<p-x>b</p-x><br/>c')).toBe('ab\nc');
  });

  it('uses ASCII-only tag case folding so Unicode lookalikes do not become dropped or block tags', () => {
    expect(textOf('<tıtle>Kept</tıtle>')).toBe('Kept');
    expect(textOf('a<dıv>b</dıv>c')).toBe('abc');
  });
});

describe('character references', () => {
  it('reads &#128; to &#159; as Windows-1252, as a browser does', () => {
    expect(textOf('It&#146;s &#150; &#128;5 &#x93;ok&#x94;')).toBe('It’s – €5 “ok”');
    // The five that Windows-1252 leaves empty.
    expect(textOf('&#129;&#141;&#143;&#144;&#157;')).toBe('\x81\x8d\x8f\x90\x9d');
    expect(htmlToText('&#127;&#160;')).toBe('\x7f ');
  });

  it('reads an old name with no ;, and only an old one', () => {
    expect(textOf('&copy 2026 &AMP &frac12x &notit; &notin; &euro 5')).toBe(
      '© 2026 & ½x ¬it; ∉ &euro 5',
    );
  });

  it('leaves one in an attribute where it may be a parameter', () => {
    expect(textOf('<a href="https://x.example/?a=1&copy=2&copy2&copyright">Open</a>')).toBe(
      'Open (https://x.example/?a=1&copy=2&copy2&copyright)',
    );
    expect(textOf('<a href="https://x.example/?a=1&copy;=2&amp;b&copy">Open</a>')).toBe(
      'Open (https://x.example/?a=1%C2%A9=2&b%C2%A9)',
    );
  });
});

// A reading that starts over at each opening hangs on these.
describe('a long run of', () => {
  it.each([
    '<!--',
    '<!-->',
    '</',
    '<a b="',
    `<a href='`,
    '<template',
    '<template>',
    '<div>',
    '<div></p>',
    '<script><!--',
    '<style></styl',
    '<svg><style>',
    '<svg><![CDATA[',
    '<xmp></xmp>',
    '&copy',
  ])('%s is read in one pass', opening => {
    const html = opening.repeat(200_000);
    htmlToText(html);
    htmlHasWordsTextLacks('Hello', html);
  });

  it('fails closed on pathological nesting and template bombs without hanging or overflowing', async () => {
    for (const bomb of [
      '<template>'.repeat(30_000),
      '<div>'.repeat(32_000),
      '<div></p>'.repeat(32_000),
    ]) {
      expect(htmlToText(bomb)).toBe('');
      expect(htmlHasWordsTextLacks('Hello', bomb)).toBe(true);
    }
    const raw = [
      'Content-Type: multipart/alternative; boundary="b"',
      '',
      '--b',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Plain summary.',
      '--b',
      'Content-Type: text/html; charset=utf-8',
      '',
      `${'<template>'.repeat(30_000)}<p>Hidden</p>`,
      '--b--',
      '',
    ].join('\r\n');
    const { body } = await parseBody(new TextEncoder().encode(raw), async () => []);
    expect(body.paragraphs).toEqual(['Plain summary.']);
    expect(body.html).toBeUndefined();
    expect(body.htmlSaysMore).toBe(true);
  });
});
