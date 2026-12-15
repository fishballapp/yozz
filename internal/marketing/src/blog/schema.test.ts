import { z } from 'astro/zod';
import { describe, expect, it } from 'vitest';
import { blogFields } from './schema.ts';

const article = z.object(blogFields);
const required = { title: 't', description: 'd', heading: 'h', summary: 's' };

describe('blogFields', () => {
  it('reads updatedOn as an ISO day or a YAML date, and leaves it optional', () => {
    expect(article.parse({ ...required, publishedOn: '2026-11-27' }).updatedOn).toBeUndefined();
    expect(
      article.parse({
        ...required,
        publishedOn: '2026-11-27',
        // biome-ignore lint/plugin/no-date: YAML frontmatter hands Astro a Date for an unquoted day
        updatedOn: new Date('2026-12-02T00:00:00Z'),
      }).updatedOn,
    ).toBe('2026-12-02');
    expect(
      article.parse({ ...required, publishedOn: '2026-11-27', updatedOn: '2026-12-02' }).updatedOn,
    ).toBe('2026-12-02');
  });

  it('rejects an updatedOn that is not a calendar day', () => {
    expect(
      article.safeParse({ ...required, publishedOn: '2026-11-27', updatedOn: 'yesterday' }).success,
    ).toBe(false);
  });
});
