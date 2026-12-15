import { articleHref } from './articles.ts';

/** The article's `BlogPosting` for Google, as the `structuredData` of its page. */
export const blogPosting = ({
  article,
  siteUrl,
  publisher,
  image,
}: {
  article: {
    id: string;
    data: { heading: string; description: string; publishedOn: string; updatedOn?: string };
  };
  siteUrl: string | URL;
  /** The share image, from the site root or absolute. */
  image?: string;
  publisher: { name: string; url: string };
}) => ({
  '@context': 'https://schema.org',
  '@type': 'BlogPosting',
  headline: article.data.heading,
  description: article.data.description,
  datePublished: article.data.publishedOn,
  ...(article.data.updatedOn !== undefined && { dateModified: article.data.updatedOn }),
  ...(image !== undefined && { image: new URL(image, siteUrl).href }),
  url: new URL(articleHref(article), siteUrl).href,
  publisher: { '@type': 'Organization', ...publisher },
});
