import { defineCollection } from 'astro:content';
import { blogFields, guideFields } from '@internal/marketing/blog-schema';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

// An article is one file here: `src/content/blog/<slug>.md`, or `.mdx` when it needs a component.
// Its frontmatter is what /blog, the feed, "Read next" and the article's own head read, so a
// missing or mistyped field fails the build.
const blog = defineCollection({
  loader: glob({ base: './src/content/blog', pattern: '*.{md,mdx}' }),
  schema: z.object({ ...blogFields, ...guideFields }),
});

const product = z.strictObject({
  name: z.string(),
  verdict: z.string(),
  bestFor: z.string(),
  tradeOffs: z.string(),
  price: z.string(),
});

// YOZZ against one other product: `src/content/vs/<product>.md`, served at /vs/<product>
// (DECISIONS.md, "Comparison pages at /vs").
const comparisons = defineCollection({
  loader: glob({ base: './src/content/vs', pattern: '*.md' }),
  schema: z.strictObject({
    title: z.string(),
    description: z.string(),
    heading: z.string(),
    // When the other product's prices and features were last checked, as a reader reads it
    // ("December 2026").
    checkedOn: z.string(),
    // Two short paragraphs: what YOZZ is, then the job the other product is built for.
    verdict: z.tuple([z.string(), z.string()]),
    // A guide worth reading beside the verdict, shown next to "See how YOZZ works".
    relatedLink: z.strictObject({ href: z.string(), label: z.string() }).optional(),
    // YOZZ, then the other product. Each sentence names its product, so one quoted alone still
    // says whose price or limit it is.
    products: z.tuple([product, product]),
  }),
});

export const collections = { blog, comparisons };
