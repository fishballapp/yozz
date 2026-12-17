import { parseHtmlBody } from '#html-tree';
import { type HtmlTreeAdapter, isPathologicalHtml, toAsciiUpperCase } from './html-tree.ts';
import { outboundHrefOf } from './url-policy.ts';

type HtmlToTextOptions = { readonly shouldShowLinks?: boolean };

const MAX_HTML_TEXT_DEPTH = 128;

/** Block-level tags become paragraph breaks; `br` a line break; everything else is inline. */
const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'TR',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'PRE',
  'TABLE',
  'UL',
  'OL',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
]);
const DROPPED_TAGS = new Set(['SCRIPT', 'STYLE', 'HEAD', 'TITLE', 'TEMPLATE']);

/**
 * Never text, in any namespace: an SVG `<style>` is CSS and its `<title>` a tooltip, as much as
 * their HTML namesakes are.
 */
const isDroppedTag = (tagName: string): boolean => DROPPED_TAGS.has(toAsciiUpperCase(tagName));

/** Push `children` in reverse so `pending.pop()` visits them in document order without copying. */
const pushReversed = <TreeNode>(pending: TreeNode[], children: ArrayLike<TreeNode>): void => {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) pending.push(child);
  }
};

/** Every text node below `root` in document order, without recursion, skipping dropped elements. */
const flatTextOf = <TreeNode>(root: TreeNode, tree: HtmlTreeAdapter<TreeNode>): string => {
  const parts: string[] = [];
  const pending: TreeNode[] = [];
  pushReversed(pending, tree.childrenOf(root));
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    const text = tree.textOf(current);
    if (text !== null) {
      parts.push(text);
      continue;
    }
    const tagName = tree.tagNameOf(current);
    if (tagName !== null && !isDroppedTag(tagName)) {
      pushReversed(pending, tree.childrenOf(current));
    }
  }
  return parts.join('');
};

/** A URL with a host and no path, query or fragment. */
const BARE_ORIGIN = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]+$/i;

const textOfNode = <TreeNode>(
  node: TreeNode,
  tree: HtmlTreeAdapter<TreeNode>,
  shouldShowLinks: boolean,
  depth = 0,
): string => {
  const text = tree.textOf(node);
  if (text !== null) return text.replace(/\s+/g, ' ');
  const tagName = tree.tagNameOf(node);
  if (tagName === null || isDroppedTag(tagName)) return '';
  if (tagName === 'BR') return '\n';
  // Past this depth, a flat walk handles pathological nesting without growing the call stack.
  const innerText = (() => {
    if (depth >= MAX_HTML_TEXT_DEPTH) return flatTextOf(node, tree).replace(/\s+/g, ' ');
    const children = tree.childrenOf(node);
    let combined = '';
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      if (child !== undefined) combined += textOfNode(child, tree, shouldShowLinks, depth + 1);
    }
    return combined;
  })();
  // Without the destination "click here" says nothing. Only one the HTML frame would follow is
  // written: a target it refuses (`javascript:`, `user:pass@host`, YOZZ's own origin) is no more
  // fit to print for a reader, or an agent, to copy. It is left out only where the words already
  // say exactly it: words that merely look like it (a Cyrillic `а`, a full stop of another kind)
  // are what the target, as the frame will open it, is there to show.
  if (tagName === 'A' && shouldShowLinks) {
    const href = outboundHrefOf(tree.hrefOf(node) ?? '');
    const trimmedText = innerText.trim();
    // The one `/` a parser adds is the bare host's: `https://example.org` is `https://example.org/`.
    const isAlreadyHref =
      href !== null &&
      (trimmedText === href || (BARE_ORIGIN.test(trimmedText) && `${trimmedText}/` === href));
    return href !== null && trimmedText !== '' && !isAlreadyHref && !href.startsWith('mailto:')
      ? `${trimmedText} (${href})`
      : innerText;
  }
  return BLOCK_TAGS.has(tagName) ? `\n\n${innerText}\n\n` : innerText;
};

const reduceBody = <TreeNode>(
  body: TreeNode | null,
  tree: HtmlTreeAdapter<TreeNode>,
  shouldShowLinks: boolean,
): string => (body === null ? '' : textOfNode(body, tree, shouldShowLinks));

/** A URL as far as its ASCII characters go: it stops at CJK, a dash or a closing bracket, so the words after it stay. */
const URL_PATTERN = /\b(?:(?:https?|ftp|mailto|tel):|www\.)[\w\-.~:/?#@!$&'*+,;=%]*/giu;
/** Marks join a word: without `\p{M}` Devanagari and Thai words fall apart. */
const WORD_PATTERN = /[\p{L}\p{M}\p{N}]+/gu;

/** The distinct lowercase words of `text`, with URLs left out: layout, punctuation and order are not words. */
const wordsOf = (text: string): ReadonlySet<string> =>
  new Set(text.normalize('NFKC').replace(URL_PATTERN, ' ').toLowerCase().match(WORD_PATTERN));

const hasMissingWords = (
  text: string,
  htmlMarkup: string,
  reduceToText: (markup: string, options?: HtmlToTextOptions) => string,
): boolean => {
  // Refuse to hide pathological HTML behind `htmlSaysMore: false`: if we decline to parse it,
  // assume it may say more than the sender's text part.
  if (isPathologicalHtml(htmlMarkup)) return true;
  const knownWords = wordsOf(text);
  // Without the destinations `htmlToText` writes beside a link, which the sender's text may omit.
  return (
    wordsOf(reduceToText(htmlMarkup, { shouldShowLinks: false })).difference(knownWords).size > 0
  );
};

/** Build `htmlToText` and `htmlHasWordsTextLacks` over an explicit WHATWG HTML5 tree adapter. */
export const createHtmlTextReducer = <TreeNode>(tree: HtmlTreeAdapter<TreeNode>) => {
  const reduceToText = (
    markup: string,
    { shouldShowLinks = true }: HtmlToTextOptions = {},
  ): string =>
    isPathologicalHtml(markup) ? '' : reduceBody(tree.parseBody(markup), tree, shouldShowLinks);
  return {
    htmlToText: reduceToText,
    htmlHasWordsTextLacks: (text: string, htmlMarkup: string): boolean =>
      hasMissingWords(text, htmlMarkup, reduceToText),
  };
};

/**
 * Reduce HTML to text without mounting it. In browsers this walks native `DOMParser` (scripting
 * off); in Node/CLI it walks `parse5` (scripting off), keeping `parse5` out of the web bundle.
 */
export const htmlToText = (
  markup: string,
  { shouldShowLinks = true }: HtmlToTextOptions = {},
): string =>
  isPathologicalHtml(markup)
    ? ''
    : parseHtmlBody(markup, (body, tree) => reduceBody(body, tree, shouldShowLinks));

/**
 * Whether the HTML part, reduced to text, holds a word the text part does not. A sender's text
 * part is shown whenever there is one, so this is the only sign the HTML says something it
 * leaves out. Compared as sets of words: re-wrapping, punctuation, link rendering and ordering
 * differ between the two parts of a faithful message, a sentence missing from one does not. An
 * HTML-only footer counts: the reader cannot see it otherwise, and a flag costs one `--full`.
 */
export const htmlHasWordsTextLacks = (text: string, htmlMarkup: string): boolean =>
  hasMissingWords(text, htmlMarkup, htmlToText);
