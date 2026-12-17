// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createHtmlTextReducer } from './html-text.ts';
import { domParserHtmlTree } from './html-tree.browser.ts';
import { parse5HtmlTree } from './html-tree.node.ts';

const browserReducer = createHtmlTextReducer(domParserHtmlTree);
const nodeReducer = createHtmlTextReducer(parse5HtmlTree);

describe('DOMParser and parse5 HTML-to-text parity', () => {
  it.each([
    [
      'data-href before href',
      '<a data-href="https://bank.example/" href="https://evil.example/">Sign in</a>',
      'Sign in (https://evil.example/)',
    ],
    [
      'href inside quoted title',
      `<a title='href="https://bank.example/"' href="https://evil.example/">Sign in</a>`,
      'Sign in (https://evil.example/)',
    ],
    [
      'duplicate href (first wins)',
      '<a HREF="https://evil.example/" href="https://bank.example/">Sign in</a>',
      'Sign in (https://evil.example/)',
    ],
    ['empty first href', '<a href href="https://bank.example/">Sign in</a>', 'Sign in'],
    [
      'unquoted href with =',
      '<a href=https://x.example/verify?token=abc>Verify</a>',
      'Verify (https://x.example/verify?token=abc)',
    ],
    [
      'entity-like query parameter in href',
      '<a href="https://x.example/?a=1&copy=2&reg2=3&amp;b=4">Open</a>',
      'Open (https://x.example/?a=1&copy=2&reg2=3&b=4)',
    ],
    [
      'stray quote after attribute',
      '<td width="10""><p>Your code is 123456</p>',
      'Your code is 123456',
    ],
    [
      'apostrophe in unquoted attribute',
      `<p class=it's>Your code is 123456</p>`,
      'Your code is 123456',
    ],
    [
      'unclosed head',
      '<html><head><meta charset="utf-8"><p>Your code is 123456</p></html>',
      'Your code is 123456',
    ],
    ['short comments', '<!-->A<!---><!-- x --!>B', 'AB'],
    ['script with comment', '<script><!--<script></script><!--</script>Hello', 'Hello'],
    ['nested templates', '<template>No<template>no</template>no</template>Hello', 'Hello'],
    [
      'SVG style, title, text and CDATA',
      '<p><svg><style>.a{fill:red}</style><title>Logo</title><text>Hello <![CDATA[World]]></text></svg></p>',
      'Hello World',
    ],
    [
      'SVG link is not treated as HTML anchor',
      '<svg><a href="https://evil.example/"><text>Click</text></a></svg>',
      'Click',
    ],
    [
      'frameset noframes fallback',
      '<frameset><noframes>Fallback</noframes></frameset>',
      'Fallback',
    ],
    ['textarea RCDATA', '<textarea><!-- &amp; <b></textarea>Done', '<!-- & <b>Done'],
    [
      'Windows-1252 and legacy entities',
      'It&#146;s &#128;5 &copy 2026 &AMP &notin;',
      'It’s €5 © 2026 & ∉',
    ],
    ['block breaks and br', '<p>One</p><p>Two<br>Three</p>', 'One\n\n\n\nTwo\nThree'],
    ['inline tag does not split a word', 'can<!-- x -->cel<b>led</b>', 'cancelled'],
    ['Unicode dotless-i tag names stay literal', '<tıtle>Kept</tıtle>a<dıv>b</dıv>c', 'Keptabc'],
    [
      'deep nesting past flat-walk cutoff with SVG style',
      `${'<span>'.repeat(200)}<svg><style>.x{}</style><text>Deep</text></svg>${'</span>'.repeat(200)}`,
      'Deep',
    ],
  ])('matches identically for %s', (_caseName, markup, expectedTrimmed) => {
    const browserText = browserReducer.htmlToText(markup);
    const nodeText = nodeReducer.htmlToText(markup);
    expect(browserText).toBe(nodeText);
    expect(browserText.trim()).toBe(expectedTrimmed);
    expect(browserReducer.htmlHasWordsTextLacks('Unrelated', markup)).toBe(
      nodeReducer.htmlHasWordsTextLacks('Unrelated', markup),
    );
  });

  it('reads DOM CDATASection nodes (nodeType 4) just like parse5 text nodes', () => {
    // jsdom models SVG CDATA as Text; browsers model it as CDATASection (nodeType === 4).
    const xmlDoc = new DOMParser().parseFromString(
      '<root><![CDATA[Secret 123456]]></root>',
      'text/xml',
    );
    const cdataNode = xmlDoc.documentElement.firstChild;
    expect(cdataNode?.nodeType).toBe(4);
    expect(cdataNode ? domParserHtmlTree.textOf(cdataNode) : null).toBe('Secret 123456');
  });
});
