import { outboundHrefOf } from '@yozz.app/mail/threads/url-policy';
import { Children, type ReactNode } from 'react';

// Bounded RFC 5321 local-part prevents quadratic backtracking on long runs.
const PATTERN =
  /(https?:\/\/[^\s<>()[\]]+[^\s<>()[\].,;:!?'"]|www\.[^\s<>()[\]]+[^\s<>()[\].,;:!?'"]|[\w.+-]{1,64}@[\w-]{1,63}\.[\w.-]{0,251}[\w-])/g;

const hrefFor = (match: string) => {
  if (match.includes('://')) return match;
  return match.startsWith('www.') ? `https://${match}` : `mailto:${match}`;
};

export const linkify = (node: ReactNode, keyPrefix = 'l'): ReactNode => {
  if (typeof node === 'string') {
    return node.split(PATTERN).map((part, index) => {
      const href = index % 2 === 1 ? outboundHrefOf(hrefFor(part)) : null;
      return href === null ? (
        part
      ) : (
        <a
          key={`${keyPrefix}-${index}`}
          href={href}
          rel="noreferrer noopener"
          target="_blank"
          className="text-signal underline underline-offset-2 hover:no-underline"
        >
          {part}
        </a>
      );
    });
  }
  return Array.isArray(node)
    ? Children.map(node, (child, index) => linkify(child, `${keyPrefix}${index}`))
    : node;
};
