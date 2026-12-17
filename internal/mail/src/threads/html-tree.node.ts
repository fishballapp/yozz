import { type DefaultTreeAdapterTypes, html, parse } from 'parse5';
import { type HtmlBodyParser, type HtmlTreeAdapter, toAsciiUpperCase } from './html-tree.ts';

type ChildNode = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

const EMPTY_CHILDREN: readonly ChildNode[] = [];

const isElement = (node: ChildNode): node is Element => 'tagName' in node;
const isTextNode = (node: ChildNode): node is DefaultTreeAdapterTypes.TextNode =>
  node.nodeName === '#text';

/**
 * Node/CLI adapter over `parse5`. `parse5` runs the WHATWG HTML5 parsing algorithm with scripting
 * disabled without pulling a DOM implementation such as jsdom into the CLI.
 */
export const parse5HtmlTree: HtmlTreeAdapter<ChildNode> = {
  parseBody: markup => {
    const rootElement = parse(markup, { scriptingEnabled: false }).childNodes.find(isElement);
    // `Document.body`: the root's first `<body>` or `<frameset>`, whose `<noframes>` is the fallback.
    return (
      rootElement?.childNodes.find(
        (node): node is Element =>
          isElement(node) && (node.tagName === 'body' || node.tagName === 'frameset'),
      ) ?? null
    );
  },
  textOf: node => (isTextNode(node) ? node.value : null),
  tagNameOf: node => {
    if (!isElement(node)) return null;
    return node.namespaceURI === html.NS.HTML ? toAsciiUpperCase(node.tagName) : node.tagName;
  },
  childrenOf: node => (isElement(node) ? node.childNodes : EMPTY_CHILDREN),
  hrefOf: node =>
    isElement(node)
      ? (node.attrs.find(attribute => attribute.name === 'href')?.value ?? null)
      : null,
};

export const parseHtmlBody: HtmlBodyParser = (markup, reduce) =>
  reduce(parse5HtmlTree.parseBody(markup), parse5HtmlTree);
