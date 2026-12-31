import { BLOG_PATH } from './articles.ts';

export type ArticleJsonLdInput = {
  readonly article: {
    readonly id: string;
    readonly data: {
      readonly heading: string;
      readonly description: string;
      readonly publishedOn: string;
      readonly updatedOn?: string;
    };
  };
  readonly siteUrl: string | URL;
  /** Served path of this article (defaults to `${BLOG_PATH}/${article.id}`). */
  readonly path?: string;
  /** BCP 47 language code for `inLanguage` (e.g. `'en-GB'`, `'zh-Hant-TW'`). */
  readonly inLanguage?: string;
  /** Schema.org type (defaults to `'BlogPosting'`; evergreen guides often use `'Article'`). */
  readonly type?: 'BlogPosting' | 'Article' | 'TechArticle';
  /** The share image, from the site root or absolute. */
  readonly image?: string;
  readonly publisher: { readonly name: string; readonly url: string };
};

/** Structured data for a guide or blog article, passed as `structuredData` to `PageShell`. */
export const articleJsonLd = ({
  article,
  siteUrl,
  path = `${BLOG_PATH}/${article.id}`,
  inLanguage,
  type = 'BlogPosting',
  publisher,
  image,
}: ArticleJsonLdInput) => ({
  '@context': 'https://schema.org',
  '@type': type,
  headline: article.data.heading,
  description: article.data.description,
  datePublished: article.data.publishedOn,
  ...(article.data.updatedOn !== undefined && { dateModified: article.data.updatedOn }),
  ...(inLanguage !== undefined && { inLanguage }),
  ...(image !== undefined && { image: new URL(image, siteUrl).href }),
  url: new URL(path, siteUrl).href,
  publisher: { '@type': 'Organization', ...publisher },
});

/** The article's `BlogPosting` for Google, as the `structuredData` of its page. */
export const blogPosting = (input: ArticleJsonLdInput) =>
  articleJsonLd({ ...input, type: input.type ?? 'BlogPosting' });
