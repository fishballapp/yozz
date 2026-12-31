import {
  articleHref,
  DEFAULT_ARTICLE_LOCALE,
  formatPublishedDate,
  joinArticlePath,
  nextArticle,
  normalizeBasePath,
  sortArticles,
} from './articles.ts';
import { type ArticleJsonLdInput, articleJsonLd } from './json-ld.ts';
import { type RssFeedOptions, renderRss, rssResponse } from './rss.ts';

export type ArticlesConfig = {
  /** Served base path for this collection (e.g. `'/guides'`, `'/zh-tw/guides'`, `'/blog'`). */
  readonly path: string;
  /** BCP 47 locale for date formatting, JSON-LD `inLanguage`, and RSS `<language>`. */
  readonly locale?: string;
  /** Default Schema.org type for `jsonLd` (`'BlogPosting'` or `'Article'`). */
  readonly schemaType?: ArticleJsonLdInput['type'];
};

/**
 * Binds the article helpers (URLs, dates, JSON-LD, RSS) to one collection path and locale so
 * `/guides`, `/zh-tw/guides`, `/blog`, and `en-US` feeds all share the same plumbing.
 */
export const createArticles = ({
  path,
  locale = DEFAULT_ARTICLE_LOCALE,
  schemaType = 'Article',
}: ArticlesConfig) => {
  const basePath = normalizeBasePath(path);
  const hrefFor = ({ id }: { readonly id: string }): string => articleHref({ id }, basePath);

  return {
    path: basePath,
    locale,
    sortArticles,
    nextArticle,
    articleHref: hrefFor,
    formatDate: (isoDate: string): string => formatPublishedDate(isoDate, locale),
    articleJsonLd: (
      input: Omit<ArticleJsonLdInput, 'path' | 'inLanguage' | 'type'> & {
        readonly path?: string;
        readonly inLanguage?: string;
        readonly type?: ArticleJsonLdInput['type'];
      },
    ) =>
      articleJsonLd({
        ...input,
        path: input.path ?? hrefFor(input.article),
        inLanguage: input.inLanguage ?? locale,
        type: input.type ?? schemaType,
      }),
    renderRss: (options: RssFeedOptions): string =>
      renderRss({
        language: locale,
        homePath: basePath,
        feedPath: joinArticlePath(basePath, 'rss.xml'),
        ...options,
      }),
    rssResponse: (options: RssFeedOptions): Response =>
      rssResponse({
        language: locale,
        homePath: basePath,
        feedPath: joinArticlePath(basePath, 'rss.xml'),
        ...options,
      }),
  };
};
