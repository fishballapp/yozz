import type { HtmlBodyParser, HtmlTreeAdapter } from './html-tree.ts';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const CDATA_SECTION_NODE = 4;
const EMPTY_CHILDREN: ArrayLike<Node> = [];

type DomGetters = {
  readonly documentBody: (document: Document) => HTMLElement | null;
  readonly nodeType: (node: Node) => number;
  readonly nodeValue: (node: Node) => string | null;
  readonly childNodes: (node: Node) => NodeListOf<ChildNode>;
  readonly tagName: (element: Element) => string;
  readonly getAttribute: (element: Element, name: string) => string | null;
};

const getterOf = <Receiver, Value>(
  prototype: object,
  property: string,
): ((receiver: Receiver) => Value) => {
  const getter = Object.getOwnPropertyDescriptor(prototype, property)?.get;
  if (getter === undefined) throw new Error(`Missing DOM getter ${property}`);
  return receiver => getter.call(receiver);
};

let cachedGetters: DomGetters | null = null;

/**
 * Look up native DOM prototype accessors lazily so untrusted `<form><input name="tagName">` or
 * `<img name="body">` elements cannot shadow `body`, `nodeType`, `childNodes`, `tagName` or
 * `getAttribute` via legacy named-property DOM clobbering.
 */
const domGetters = (): DomGetters => {
  if (cachedGetters !== null) return cachedGetters;
  const nativeGetAttribute = Element.prototype.getAttribute;
  cachedGetters = {
    documentBody: getterOf<Document, HTMLElement | null>(Document.prototype, 'body'),
    nodeType: getterOf<Node, number>(Node.prototype, 'nodeType'),
    nodeValue: getterOf<Node, string | null>(Node.prototype, 'nodeValue'),
    childNodes: getterOf<Node, NodeListOf<ChildNode>>(Node.prototype, 'childNodes'),
    tagName: getterOf<Element, string>(Element.prototype, 'tagName'),
    getAttribute: (element, name) => nativeGetAttribute.call(element, name),
  };
  return cachedGetters;
};

const isElement = (node: Node): node is Element => domGetters().nodeType(node) === ELEMENT_NODE;
const isTextOrCdata = (node: Node): boolean => {
  const type = domGetters().nodeType(node);
  return type === TEXT_NODE || type === CDATA_SECTION_NODE;
};

/**
 * Browser adapter over native `DOMParser`. Parses with scripting disabled (verified in
 * `html:security` not to run scripts or fetch resources on tested fixtures), keeping `parse5` out
 * of the web bundle.
 */
export const domParserHtmlTree: HtmlTreeAdapter<Node> = {
  parseBody: markup =>
    domGetters().documentBody(new DOMParser().parseFromString(markup, 'text/html')) ?? null,
  textOf: node => (isTextOrCdata(node) ? (domGetters().nodeValue(node) ?? '') : null),
  tagNameOf: node => (isElement(node) ? domGetters().tagName(node) : null),
  childrenOf: node => (isElement(node) ? domGetters().childNodes(node) : EMPTY_CHILDREN),
  hrefOf: node => (isElement(node) ? domGetters().getAttribute(node, 'href') : null),
};

export const parseHtmlBody: HtmlBodyParser = (markup, reduce) =>
  reduce(domParserHtmlTree.parseBody(markup), domParserHtmlTree);
