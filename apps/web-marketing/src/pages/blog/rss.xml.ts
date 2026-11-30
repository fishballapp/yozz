import { articleHref, rssResponse } from '@internal/marketing/blog';
import type { APIRoute } from 'astro';
import { getArticles } from '../../blog';

export const GET: APIRoute = async ({ site }) => {
  if (site === undefined) throw new Error('The feed needs `site` in astro.config.mjs');
  const articles = await getArticles();
  return rssResponse({
    title: 'YOZZ Blog',
    description:
      'Updates and guides from YOZZ, a zero-knowledge webmail client over the mail accounts you already own.',
    siteUrl: site,
    items: articles.map(article => ({
      title: article.data.heading,
      description: article.data.summary,
      path: articleHref(article),
      publishedOn: article.data.publishedOn,
    })),
  });
};
