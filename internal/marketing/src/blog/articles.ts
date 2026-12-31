/** Where a site's default blog lives. Its route file is `src/pages/blog/[slug].astro`, so they move together. */
export const BLOG_PATH = '/blog';

export const DEFAULT_ARTICLE_LOCALE = 'en-GB';

type Dated = { id: string; data: { publishedOn: string } };

/** Strips any trailing slash (except root `'/'`) and rejects protocol-relative paths (`//...`). */
export const normalizeBasePath = (path: string): string => {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(
      `@internal/marketing: article path must be root-relative ("/..."), got ${JSON.stringify(path)}`,
    );
  }
  return path.length > 1 ? path.replace(/\/+$/u, '') : path;
};

/** Joins a normalized base path (including `'/'`) with a child segment without doubling slashes. */
export const joinArticlePath = (basePath: string, segment: string): string => {
  const normalizedBase = normalizeBasePath(basePath);
  const cleanSegment = segment.replace(/^\/+/u, '');
  return normalizedBase === '/' ? `/${cleanSegment}` : `${normalizedBase}/${cleanSegment}`;
};

/** Newest first; same-day articles in reverse order of their slugs, so the order is total. */
export const sortArticles = <Article extends Dated>(articles: readonly Article[]): Article[] =>
  articles.toSorted(
    (a, b) => b.data.publishedOn.localeCompare(a.data.publishedOn) || b.id.localeCompare(a.id),
  );

export const articleHref = ({ id }: { id: string }, basePath = BLOG_PATH): string =>
  joinArticlePath(basePath, id);

/**
 * The article after `id` in `articles` (sorted), wrapping from the last to the first. `null` when
 * there is no other article, so a lone article never links to itself.
 */
export const nextArticle = <Article extends { id: string }>(
  articles: readonly Article[],
  { id }: { id: string },
): Article | null => {
  if (articles.length <= 1) return null;
  const index = articles.findIndex(article => article.id === id);
  if (index === -1) throw new Error(`"${id}" is not one of the articles`);
  const next = articles[(index + 1) % articles.length];
  if (next === undefined) throw new Error(`No article follows "${id}"`);
  return next;
};

/**
 * Formats an ISO calendar day as a reader reads it ("27 November 2026" for `en-GB`, "2026年12月31日"
 * for `zh-TW`). Uses `Intl.DateTimeFormat` over UTC epoch ms because `Temporal.PlainDate#toLocaleString`
 * currently falls back to numeric dates (`2026/12/31`) for CJK locales under Node's ICU.
 */
export const formatPublishedDate = (isoDate: string, locale = DEFAULT_ARTICLE_LOCALE): string => {
  const utcEpochMs = Temporal.PlainDate.from(isoDate).toZonedDateTime('UTC').epochMilliseconds;
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(utcEpochMs);
};
