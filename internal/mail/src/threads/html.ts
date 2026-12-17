import createDOMPurify from 'dompurify';
import {
  MAIL_FRAME_CLICKABLE_SCRIPT,
  MAIL_FRAME_MEASURE_SCRIPT,
  WITHHELD_IMAGE_ATTR,
} from './frame-scripts.ts';
import { isPathologicalHtml } from './html-tree.ts';
import { SAFE_INLINE_IMAGE_MIME_TYPES } from './image-types.ts';
import { isPermittedExternalHostname, normalizedUrlInputOf, outboundHrefOf } from './url-policy.ts';

export type MailFrame = Readonly<{
  srcdoc: string;
  hasRemoteImages: boolean;
  remoteImagesTruncated: boolean;
  isDark: boolean;
}>;

const SAFE_INLINE_IMAGE_DATA_URL = new RegExp(
  `^data:(?:${SAFE_INLINE_IMAGE_MIME_TYPES.join('|')});base64,[a-z0-9+/=\\s]+$`,
  'i',
);
// Escapes and comments are refused too, since either can disguise a fetch from the rest.
const CSS_FETCH_OR_ESCAPE = /url\s*\(|(?:-webkit-)?image-set\s*\(|https?:|\/\/|\\|\/\*/i;
const TRANSPARENT_PIXEL_DATA_URL =
  'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
const WITHHELD_BOX_ATTR = 'data-yozz-withheld-box';
const WITHHELD_IMAGE_ICON_DATA_URL =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%238f8a80' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect x='3' y='4' width='18' height='16' rx='2'/%3E%3Ccircle cx='9' cy='9.5' r='1.5'/%3E%3Cpath d='M21 15l-4.5-4.5L8 19M3 17l3.5-3.5L9 16'/%3E%3C/svg%3E";
const WITHHELD_IMAGE_STYLE = `box-sizing:border-box;border:1px dashed color-mix(in oklch,currentColor 30%,transparent);background:color-mix(in oklch,currentColor 5%,transparent) url("${WITHHELD_IMAGE_ICON_DATA_URL}") center/20px no-repeat`;
const PIXEL_LENGTH = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i;
const DARK_SCHEME_QUERY = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i;
const COLOR_DECLARATION = /(?:^|[;{\s])(?:background(?:-color)?|color)\s*:/i;
const MAX_REMOTE_IMAGE_ORIGINS = 64;
const FORBIDDEN_TAGS = [
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'meta',
  'base',
  'link',
  'template',
  'audio',
  'video',
  'source',
  'picture',
  'track',
  'style',
];

const removeFetchingDeclarations = (declaration: CSSStyleDeclaration) => {
  for (const propertyName of Array.from(declaration)) {
    if (CSS_FETCH_OR_ESCAPE.test(declaration.getPropertyValue(propertyName))) {
      declaration.removeProperty(propertyName);
    }
  }
};
const serializeFetchFreeRules = (rules: CSSRuleList, isDark: boolean): string => {
  let cssText = '';
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSMediaRule) {
      const mediaText = isDark
        ? rule.media.mediaText
            .replace(/\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi, '(min-width:0)')
            .replace(/\(\s*prefers-color-scheme\s*:\s*light\s*\)/gi, '(max-width:0)')
        : rule.media.mediaText;
      cssText += `@media ${mediaText}{${serializeFetchFreeRules(rule.cssRules, isDark)}}`;
    } else if (rule instanceof CSSStyleRule) {
      removeFetchingDeclarations(rule.style);
      if (rule.style.cssText) cssText += `${rule.selectorText}{${rule.style.cssText}}`;
    }
  }
  return cssText;
};
const parseRemoteImageUrl = (rawSource: string) => {
  const source = normalizedUrlInputOf(rawSource);
  if (!source) return null;
  const absoluteSource = source.startsWith('//') ? `https:${source}` : source;
  if (!/^https:\/\//i.test(absoluteSource)) return null;
  try {
    const url = new URL(absoluteSource);
    return !url.username && !url.password && isPermittedExternalHostname(url.hostname)
      ? { href: url.href, origin: url.origin }
      : null;
  } catch {
    return null;
  }
};

export const buildMailFrame = (
  html: string,
  { allowRemoteImages, isReadOnly }: { allowRemoteImages: boolean; isReadOnly: boolean },
): MailFrame => {
  const withheldImageAttr = isReadOnly ? WITHHELD_BOX_ATTR : WITHHELD_IMAGE_ATTR;
  const purifier = createDOMPurify(window);
  if (!purifier.isSupported) throw new Error('DOMPurify is not supported in this environment');
  let hasRemoteImages = false;
  let remoteImagesTruncated = false;
  const remoteImageOrigins = new Set<string>();

  purifier.addHook('afterSanitizeAttributes', node => {
    node.removeAttribute(WITHHELD_IMAGE_ATTR);
    node.removeAttribute(WITHHELD_BOX_ATTR);
    if (node instanceof HTMLElement) {
      const rawStyle = node.getAttribute('style');
      if (rawStyle !== null) {
        const fetchFreeStyle = rawStyle
          .split(';')
          .map(declarationText => declarationText.trim())
          .filter(
            declarationText =>
              declarationText.includes(':') && !CSS_FETCH_OR_ESCAPE.test(declarationText),
          )
          .join(';');
        if (fetchFreeStyle) {
          node.setAttribute('style', fetchFreeStyle);
        } else {
          node.removeAttribute('style');
        }
      }
      removeFetchingDeclarations(node.style);
    }
    if (node.tagName === 'A' || node.tagName === 'AREA') {
      const href = node.getAttribute('href');
      const outboundHref = href === null ? null : outboundHrefOf(href);
      if (outboundHref !== null) {
        node.setAttribute('href', outboundHref);
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
        node.setAttribute('referrerpolicy', 'no-referrer');
      } else {
        for (const linkAttribute of ['href', 'target', 'rel', 'referrerpolicy', 'style']) {
          node.removeAttribute(linkAttribute);
        }
        node.setAttribute('aria-disabled', 'true');
        node.setAttribute('title', 'Link unavailable in YOZZ');
      }
      return;
    }
    node.removeAttribute('srcset');
    for (const sourceAttribute of ['src', 'poster', 'background', 'href']) {
      const sourceValue = node.getAttribute(sourceAttribute);
      if (sourceValue === null) continue;
      const isImageSource = node.tagName === 'IMG' && sourceAttribute === 'src';
      if (isImageSource && SAFE_INLINE_IMAGE_DATA_URL.test(sourceValue.trim())) continue;
      const remoteImage = isImageSource ? parseRemoteImageUrl(sourceValue) : null;
      if (!remoteImage) {
        node.removeAttribute(sourceAttribute);
        continue;
      }
      if (
        !remoteImageOrigins.has(remoteImage.origin) &&
        remoteImageOrigins.size >= MAX_REMOTE_IMAGE_ORIGINS
      ) {
        remoteImagesTruncated = true;
        node.setAttribute(sourceAttribute, TRANSPARENT_PIXEL_DATA_URL);
        continue;
      }
      remoteImageOrigins.add(remoteImage.origin);
      hasRemoteImages = true;
      if (allowRemoteImages) {
        node.setAttribute(sourceAttribute, remoteImage.href);
        node.setAttribute('referrerpolicy', 'no-referrer');
        continue;
      }
      node.setAttribute(sourceAttribute, TRANSPARENT_PIXEL_DATA_URL);
      const widthAttribute = node.getAttribute('width');
      if (Number(widthAttribute?.match(/^\s*(\d+)/)?.[1]) > 1) {
        node.setAttribute(withheldImageAttr, '');
        if (!isReadOnly) node.setAttribute('title', 'Load remote images');
        const widthPx = Number(widthAttribute?.match(PIXEL_LENGTH)?.[1]);
        const heightPx = Number(node.getAttribute('height')?.match(PIXEL_LENGTH)?.[1]);
        if (widthPx > 0 && heightPx > 1) {
          const currentStyle = node.getAttribute('style');
          node.setAttribute(
            'style',
            currentStyle
              ? `${currentStyle};aspect-ratio:${widthPx}/${heightPx}`
              : `aspect-ratio:${widthPx}/${heightPx}`,
          );
        }
      }
    }
  });

  // Read parsed document properties through native prototype descriptors so `<img name="body">`
  // or `<form name="body">` cannot clobber `body`, `querySelectorAll` or `innerHTML`.
  const parsedDocument = isPathologicalHtml(html)
    ? null
    : new DOMParser().parseFromString(html, 'text/html');
  const readBody = Object.getOwnPropertyDescriptor(Document.prototype, 'body')?.get;
  const readTextContent = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')?.get;
  const readInnerHtml = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')?.get;
  const rawBody: unknown = parsedDocument === null ? null : readBody?.call(parsedDocument);
  const parsedBody = rawBody instanceof Element ? rawBody : null;
  const rawSheets =
    parsedDocument === null
      ? []
      : Array.from(
          Document.prototype.querySelectorAll.call(parsedDocument, 'style'),
          styleElement => String(readTextContent?.call(styleElement) ?? ''),
        );
  const isDark =
    rawSheets.some(styleSheetText => DARK_SCHEME_QUERY.test(styleSheetText)) ||
    ((parsedBody === null ||
      Element.prototype.querySelector.call(parsedBody, '[bgcolor], [color], [style*="color"]') ===
        null) &&
      !rawSheets.some(styleSheetText => COLOR_DECLARATION.test(styleSheetText)));
  const fetchFreeCss = rawSheets
    .map(rawSheet => {
      const sheet = new CSSStyleSheet();
      try {
        sheet.replaceSync(rawSheet);
      } catch {
        return '';
      }
      return serializeFetchFreeRules(sheet.cssRules, isDark).replace(/</g, '\\3c ');
    })
    .join('');
  const rawBodyHtml = parsedBody === null ? '' : String(readInnerHtml?.call(parsedBody) ?? '');
  const sanitizedBody = purifier.sanitize(rawBodyHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: FORBIDDEN_TAGS,
  });
  const nonce = crypto.getRandomValues(new Uint8Array(16)).toHex();
  const csp = [
    "default-src 'none'",
    `img-src data:${allowRemoteImages ? ` ${Array.from(remoteImageOrigins).join(' ')}` : ''}`,
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const colorSchemeCss = isDark
    ? ':root{color-scheme:dark}body{background:transparent;color:oklch(0.945 0.008 85)}'
    : ':root{color-scheme:light}body{background:#fff;color:#111}';
  const withheldImageRule = `img[${withheldImageAttr}]{${WITHHELD_IMAGE_STYLE}${isReadOnly ? '' : ';cursor:pointer'}}`;
  const extraHead = isReadOnly ? '<meta http-equiv="x-dns-prefetch-control" content="off">\n' : '';
  const script = isReadOnly ? MAIL_FRAME_MEASURE_SCRIPT : MAIL_FRAME_CLICKABLE_SCRIPT;
  const srcdoc = `<!doctype html><html><head><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
${extraHead}<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
${colorSchemeCss}
body{margin:12px;font:14px/1.5 system-ui,sans-serif;overflow-wrap:break-word}
img{max-width:100%;height:auto}
${withheldImageRule}
</style>
<style>${fetchFreeCss}</style>
</head><body>${sanitizedBody}
<script nonce="${nonce}">${script}</script>
</body></html>`;
  return { srcdoc, hasRemoteImages, remoteImagesTruncated, isDark };
};
