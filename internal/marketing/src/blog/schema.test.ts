import { z } from 'astro/zod';
import { describe, expect, it } from 'vitest';
import { articleFields, blogFields } from './schema.ts';

const article = z.object(blogFields);
const required = { title: 't', description: 'd', heading: 'h', summary: 's' };

describe('articleFields / blogFields', () => {
  it('reads updatedOn and checkedOn as ISO days or YAML dates, and leaves both optional', () => {
    const minimal = article.parse({ ...required, publishedOn: '2026-11-27' });
    expect(minimal.updatedOn).toBeUndefined();
    expect(minimal.checkedOn).toBeUndefined();
    expect(articleFields).toBe(blogFields);

    const parsedDates = article.parse({
      ...required,
      publishedOn: '2026-11-27',
      // biome-ignore lint/plugin/no-date: YAML frontmatter hands Astro a Date for an unquoted day
      updatedOn: new Date('2026-12-02T00:00:00Z'),
      // biome-ignore lint/plugin/no-date: YAML frontmatter hands Astro a Date for an unquoted day
      checkedOn: new Date('2026-12-31T00:00:00Z'),
    });
    expect(parsedDates.updatedOn).toBe('2026-12-02');
    expect(parsedDates.checkedOn).toBe('2026-12-31');
  });

  it('rejects an updatedOn or checkedOn that is not a calendar day', () => {
    expect(
      article.safeParse({ ...required, publishedOn: '2026-11-27', updatedOn: 'yesterday' }).success,
    ).toBe(false);
    expect(
      article.safeParse({ ...required, publishedOn: '2026-11-27', checkedOn: 'today' }).success,
    ).toBe(false);
  });
});
