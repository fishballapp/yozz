import { z } from 'astro/zod';

/** A calendar day. YAML reads an unquoted `2026-11-27` as a date, so both forms pass. */
const isoDay = z.union([z.date().transform(date => date.toISOString().slice(0, 10)), z.iso.date()]);

/**
 * The frontmatter every guide or blog article shares (`src/content.config.ts`). A site spreads it
 * into its own collection schema beside any site-specific fields (`guideFields`, `footerLabel`, …).
 */
export const articleFields = {
  /** The `<title>`, verbatim, with the site's name on the end. */
  title: z.string(),
  description: z.string(),
  /** The question or claim the article answers, as its one `<h1>`. */
  heading: z.string(),
  /** One line for the index, the feed and "Read next". */
  summary: z.string(),
  /**
   * The search the article is written to answer, as people type it. Never rendered: the blog
   * routine compares it with the queries Search Console shows for the page.
   */
  targetQuery: z.string().optional(),
  /** The day it went up. */
  publishedOn: isoDay,
  /** The day of its last substantive edit, emitted as `dateModified`. Never bump it for a typo. */
  updatedOn: isoDay.optional(),
  /** The day third-party plans, limits or facts in this article were last verified live. */
  checkedOn: isoDay.optional(),
};

/** Alias of `articleFields` kept for existing `/blog` collections. */
export const blogFields = articleFields;

/** Optional guide-style fields for blogs that mix updates and search-answering guides. */
export const guideFields = {
  /** An `update` is dated news; a `guide` answers one search and says so beside its date. */
  kind: z.enum(['update', 'guide']).default('update'),
  /** A guide's short answer, one paragraph per item, shown above the article with its action. */
  answer: z.array(z.string()).min(1).optional(),
  /** The label of the button under `answer`, where a narrower verb fits than the default. */
  actionLabel: z.string().optional(),
};
