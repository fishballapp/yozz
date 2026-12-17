/**
 * Minimal read-only view over a parsed HTML document tree. Both the browser's `DOMParser` and
 * Node's `parse5` follow the WHATWG HTML5 parsing algorithm with scripting disabled, so one
 * reducer walks either tree without shipping `parse5` to the web bundle.
 */
export type HtmlTreeAdapter<TreeNode> = {
  /** Parse `markup` with scripting disabled and return `Document.body` (`<body>` or `<frameset>`). */
  readonly parseBody: (markup: string) => TreeNode | null;
  /** Text content when `node` is a text or CDATA section node, otherwise `null`. */
  readonly textOf: (node: TreeNode) => string | null;
  /**
   * Element tag name matching DOM's `Element.tagName`: ASCII upper-case for HTML elements,
   * as-written for SVG/MathML, or `null` when `node` is not an element.
   */
  readonly tagNameOf: (node: TreeNode) => string | null;
  readonly childrenOf: (node: TreeNode) => ArrayLike<TreeNode>;
  /** Raw `href` attribute value on an element, or `null` when absent. */
  readonly hrefOf: (node: TreeNode) => string | null;
};

/** Parses `markup` with the environment's HTML5 parser and passes its body to `reduce`. */
export type HtmlBodyParser = <Result>(
  markup: string,
  reduce: <TreeNode>(body: TreeNode | null, tree: HtmlTreeAdapter<TreeNode>) => Result,
) => Result;

const LOWER_A = 0x61;
const LOWER_Z = 0x7a;
const UPPER_A = 0x41;
const UPPER_Z = 0x5a;
const SLASH = 0x2f;

/**
 * HTML5 ASCII case folding (`a-z` -> `A-Z` only). Standard `.toUpperCase()` folds Unicode letters
 * such as dotless `ı` (`<tıtle>`) and long `ſ` (`<ſcript>`) into ASCII tag names.
 */
export const toAsciiUpperCase = (value: string): string =>
  value.replace(/[a-z]+/g, chunk => chunk.toUpperCase());

const isAsciiLetter = (code: number): boolean =>
  (code >= LOWER_A && code <= LOWER_Z) || (code >= UPPER_A && code <= UPPER_Z);

const isTagNameDelimiter = (code: number): boolean =>
  code === 0x20 ||
  code === 0x09 ||
  code === 0x0a ||
  code === 0x0c ||
  code === 0x0d ||
  code === SLASH ||
  code === 0x3e;

/** HTML void elements never push onto the open-element stack. */
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Elements that implicitly close a preceding sibling of the same kind rather than nesting deeply. */
const NON_NESTING_TAGS = new Set([
  'a',
  'p',
  'li',
  'dd',
  'dt',
  'option',
  'optgroup',
  'tr',
  'td',
  'th',
  'head',
  'colgroup',
  'tbody',
  'thead',
  'tfoot',
  'rb',
  'rp',
  'rt',
  'rtc',
]);

// Bounds chosen well below Chromium's ~25k `<template>` renderer crash and `parse5`'s ~3k
// `<template>` recursion overflow / quadratic open-element stack slowdown, while keeping
// legitimate deeply nested mail (and the 2,000-deep regression fixture) working.
const MAX_OPEN_TAG_DEPTH = 2_500;
const MAX_TEMPLATE_DEPTH = 128;
const MAX_TEMPLATE_TAGS = 1_000;
const CLOSE_SEARCH_WINDOW = 8;

/**
 * Linear-time pre-parse guard against pathological tag nesting and `<template>` bombs that either
 * crash Chromium's renderer process inside `DOMParser` or trigger stack overflow / quadratic tree
 * construction in `parse5`.
 */
export const isPathologicalHtml = (markup: string): boolean => {
  const lastCloseBracket = markup.lastIndexOf('>');
  if (lastCloseBracket === -1) return false;
  const openStack: string[] = [];
  let templateDepth = 0;
  let templateCount = 0;
  let cursor = 0;

  while (cursor < lastCloseBracket) {
    const openAt = markup.indexOf('<', cursor);
    if (openAt === -1 || openAt >= lastCloseBracket) return false;
    const isEndTag = markup.charCodeAt(openAt + 1) === SLASH;
    const nameStart = openAt + (isEndTag ? 2 : 1);
    if (!isAsciiLetter(markup.charCodeAt(nameStart))) {
      cursor = openAt + 1;
      continue;
    }

    let nameEnd = nameStart + 1;
    while (nameEnd <= lastCloseBracket && isAsciiLetter(markup.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    cursor = nameEnd;
    if (nameEnd > lastCloseBracket || !isTagNameDelimiter(markup.charCodeAt(nameEnd))) continue;

    const tagName = markup.slice(nameStart, nameEnd).toLowerCase();
    if (VOID_TAGS.has(tagName) || NON_NESTING_TAGS.has(tagName)) continue;

    if (!isEndTag) {
      if (tagName === 'template') {
        templateCount += 1;
        templateDepth += 1;
        if (templateCount > MAX_TEMPLATE_TAGS || templateDepth > MAX_TEMPLATE_DEPTH) return true;
      }
      openStack.push(tagName);
      if (openStack.length > MAX_OPEN_TAG_DEPTH) return true;
      continue;
    }

    // Pop only a matching open tag within a small window so mismatched close tags like
    // `<div></p>` cannot disguise an unbounded open-element stack.
    const floor = Math.max(0, openStack.length - CLOSE_SEARCH_WINDOW);
    for (let stackIndex = openStack.length - 1; stackIndex >= floor; stackIndex -= 1) {
      if (openStack[stackIndex] !== tagName) continue;
      for (let poppedIndex = openStack.length - 1; poppedIndex >= stackIndex; poppedIndex -= 1) {
        if (openStack[poppedIndex] === 'template' && templateDepth > 0) templateDepth -= 1;
      }
      openStack.length = stackIndex;
      break;
    }
  }
  return false;
};
