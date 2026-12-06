import { z } from 'astro/zod';
import { describe, expect, it } from 'vitest';
import { formatPublishedDate, nextArticle, sortArticles } from './articles.ts';
import { blogPosting } from './json-ld.ts';
import { blogFields, guideFields } from './schema.ts';
import { fillValues } from './values.ts';

const article = (id: string, publishedOn: string) => ({ id, data: { publishedOn } });

describe('sortArticles', () => {
  it('puts the newest first, and same-day articles in reverse slug order', () => {
    const sorted = sortArticles([
      article('a', '2026-11-27'),
      article('old', '2026-10-01'),
      article('b', '2026-11-27'),
    ]);
    expect(sorted.map(({ id }) => id)).toEqual(['b', 'a', 'old']);
  });
});

describe('nextArticle', () => {
  it('is null while there is only one article, so it never links to itself', () => {
    expect(
      nextArticle([article('introducing-yozz', '2026-11-27')], { id: 'introducing-yozz' }),
    ).toBe(null);
  });

  it('is the next older article, wrapping from the oldest back to the newest', () => {
    const articles = [
      article('c', '2026-12-03'),
      article('b', '2026-12-02'),
      article('a', '2026-12-01'),
    ];
    expect(nextArticle(articles, { id: 'c' })?.id).toBe('b');
    expect(nextArticle(articles, { id: 'b' })?.id).toBe('a');
    expect(nextArticle(articles, { id: 'a' })?.id).toBe('c');
  });

  it('refuses an article that is not in the list', () => {
    expect(() =>
      nextArticle([article('a', '2026-12-01'), article('b', '2026-12-02')], { id: 'x' }),
    ).toThrow(/not one of the articles/);
  });
});

describe('formatPublishedDate', () => {
  it('formats an ISO calendar day in en-GB long form', () => {
    expect(formatPublishedDate('2026-11-27')).toBe('27 November 2026');
    expect(formatPublishedDate('2027-01-03')).toBe('3 January 2027');
  });
});

describe('blogPosting', () => {
  it("is the article's BlogPosting, at its absolute URL", () => {
    expect(
      blogPosting({
        article: {
          id: 'introducing-yozz',
          data: {
            heading: 'Introducing YOZZ',
            description: 'A client.',
            publishedOn: '2026-11-27',
          },
        },
        siteUrl: 'https://yozz.app',
        publisher: { name: 'YOZZ', url: 'https://yozz.app/' },
      }),
    ).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: 'Introducing YOZZ',
      description: 'A client.',
      datePublished: '2026-11-27',
      url: 'https://yozz.app/blog/introducing-yozz',
      publisher: { '@type': 'Organization', name: 'YOZZ', url: 'https://yozz.app/' },
    });
  });
});

describe('fillValues', () => {
  it('replaces named placeholders from values', () => {
    expect(fillValues('Links last {days} days on {plan}.', { days: 30, plan: 'Free' })).toBe(
      'Links last 30 days on Free.',
    );
  });

  it('throws on unknown and inherited Object.prototype placeholders', () => {
    expect(() => fillValues('Expires after {missing} days.', { days: 30 })).toThrow(/\{missing\}/);
    expect(() => fillValues('Not {constructor}.', { days: 30 })).toThrow(/\{constructor\}/);
    expect(() => fillValues('Not {toString}.', { days: 30 })).toThrow(/\{toString\}/);
  });
});

describe('blogFields & guideFields', () => {
  const schema = z.object({ ...blogFields, ...guideFields });
  const base = {
    title: 'Post · Example',
    description: 'Short description.',
    heading: 'Post heading',
    summary: 'One-line summary.',
    publishedOn: '2026-11-30',
  };

  it('accepts ISO date strings and YAML Date objects, and defaults kind to update', () => {
    expect(schema.parse(base)).toEqual({ ...base, kind: 'update' });
    // biome-ignore lint/plugin/no-date: exercises YAML parser handing Astro a JS Date
    const yamlDate = new Date('2026-11-30T00:00:00.000Z');
    expect(schema.parse({ ...base, publishedOn: yamlDate }).publishedOn).toBe('2026-11-30');
  });

  it('rejects non-ISO dates and empty answer arrays', () => {
    const badDate = schema.safeParse({ ...base, publishedOn: '30 November 2026' });
    expect(badDate.success).toBe(false);
    if (!badDate.success) {
      expect(badDate.error.issues.map(issue => issue.path)).toEqual([['publishedOn']]);
    }

    const emptyAnswer = schema.safeParse({ ...base, kind: 'guide', answer: [] });
    expect(emptyAnswer.success).toBe(false);
    if (!emptyAnswer.success) {
      expect(emptyAnswer.error.issues.map(issue => issue.path)).toEqual([['answer']]);
    }
  });
});
