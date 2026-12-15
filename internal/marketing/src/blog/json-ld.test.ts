import { describe, expect, it } from 'vitest';
import { blogPosting } from './json-ld.ts';

const base = {
  article: {
    id: 'qr-codes-expire',
    data: { heading: 'Do QR codes expire?', description: 'No.', publishedOn: '2026-10-26' },
  },
  siteUrl: 'https://www.dynm.link',
  publisher: { name: 'dynm.link', url: 'https://www.dynm.link' },
};

describe('blogPosting', () => {
  it('omits dateModified and image when the article has neither', () => {
    const posting = blogPosting(base);
    expect(posting).not.toHaveProperty('dateModified');
    expect(posting).not.toHaveProperty('image');
    expect(posting).toMatchObject({
      datePublished: '2026-10-26',
      url: 'https://www.dynm.link/blog/qr-codes-expire',
    });
  });

  it('emits dateModified from updatedOn and resolves a root-relative image against the site', () => {
    const posting = blogPosting({
      ...base,
      article: { ...base.article, data: { ...base.article.data, updatedOn: '2026-12-02' } },
      image: '/og.png',
    });
    expect(posting).toMatchObject({
      datePublished: '2026-10-26',
      dateModified: '2026-12-02',
      image: 'https://www.dynm.link/og.png',
    });
  });

  it('keeps an absolute image URL as it is', () => {
    expect(blogPosting({ ...base, image: 'https://cdn.example.com/a.png' })).toMatchObject({
      image: 'https://cdn.example.com/a.png',
    });
  });
});
