import { Markdown, type MarkdownComponents } from '@tanstack/markdown/react';
import { MAIL_MARKDOWN } from '@yozz.app/mail/compose/markdown';
import type { ReactNode } from 'react';

const el =
  (Tag: 'p' | 'strong' | 'ul' | 'ol' | 'li' | 'blockquote' | 'code' | 'pre', className: string) =>
  ({ children }: { children?: ReactNode }) => <Tag className={className}>{children}</Tag>;

const COMPONENTS: MarkdownComponents = {
  p: el('p', 'my-2 first:mt-0 last:mb-0'),
  a: ({ children, href }) => (
    <a
      href={href}
      rel="noreferrer noopener"
      target="_blank"
      className="text-signal underline underline-offset-2"
    >
      {children}
    </a>
  ),
  strong: el('strong', 'font-semibold text-paper'),
  ul: el('ul', 'my-2 list-disc space-y-1 pl-5'),
  ol: el('ol', 'my-2 list-decimal space-y-1 pl-5'),
  li: el('li', 'pl-1'),
  blockquote: el('blockquote', 'my-3 border-l border-rule pl-3 text-paper-dim'),
  code: el('code', 'bg-ink px-1 py-0.5 font-mono text-2xs text-paper'),
  pre: el('pre', 'my-3 whitespace-pre-wrap break-words bg-ink p-3 font-mono text-2xs text-paper'),
  hr: () => <hr className="my-4 border-rule-soft" />,
};

export const MarkdownView = ({ source }: { source: string }) => (
  <div className="max-w-[60ch] text-[16px]/[1.55] text-paper lg:text-[15px]/[1.6]">
    <Markdown {...MAIL_MARKDOWN} components={COMPONENTS}>
      {source}
    </Markdown>
  </div>
);
