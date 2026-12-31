import { describe, expect, it } from 'vitest';
import { createArticles } from './create-articles.ts';

describe('createArticles', () => {
  it('binds URLs, localized date formatting, Article JSON-LD and RSS language to path and locale', () => {
    const guides = createArticles({
      path: '/zh-tw/guides/',
      locale: 'zh-TW',
      schemaType: 'Article',
    });

    expect(guides.path).toBe('/zh-tw/guides');
    expect(guides.articleHref({ id: 'byo-sub' })).toBe('/zh-tw/guides/byo-sub');
    expect(guides.formatDate('2026-12-31')).toBe('2026年12月31日');
    expect(createArticles({ path: '/blog', locale: 'en-US' }).formatDate('2026-12-31')).toBe(
      'December 31, 2026',
    );
    expect(createArticles({ path: '/blog', locale: 'en-GB' }).formatDate('2026-12-31')).toBe(
      '31 December 2026',
    );

    const jsonLd = guides.articleJsonLd({
      article: {
        id: 'byo-sub',
        data: {
          heading: '什麼是 BYO-sub',
          description: '用自己的 AI 訂閱生成影片與圖片。',
          publishedOn: '2026-12-31',
        },
      },
      siteUrl: 'https://beartake.app',
      publisher: { name: 'BearTake', url: 'https://beartake.app' },
    });
    expect(jsonLd).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: '什麼是 BYO-sub',
      description: '用自己的 AI 訂閱生成影片與圖片。',
      datePublished: '2026-12-31',
      inLanguage: 'zh-TW',
      url: 'https://beartake.app/zh-tw/guides/byo-sub',
      publisher: { '@type': 'Organization', name: 'BearTake', url: 'https://beartake.app' },
    });

    const rss = guides.renderRss({
      title: 'BearTake 指南',
      description: 'BearTake 使用說明',
      siteUrl: 'https://beartake.app',
      items: [
        {
          title: '什麼是 BYO-sub',
          description: '用自己的 AI 訂閱生成影片與圖片。',
          path: guides.articleHref({ id: 'byo-sub' }),
          publishedOn: '2026-12-31',
        },
      ],
    });
    expect(rss).toContain('<language>zh-TW</language>');
    expect(rss).toContain('<link>https://beartake.app/zh-tw/guides</link>');
    expect(rss).toContain(
      '<atom:link href="https://beartake.app/zh-tw/guides/rss.xml" rel="self" type="application/rss+xml" />',
    );
  });

  it('joins root "/" paths cleanly without doubling slashes and rejects non-root-relative paths', () => {
    const rootArticles = createArticles({ path: '/', locale: 'en-GB' });
    expect(rootArticles.articleHref({ id: 'hello' })).toBe('/hello');
    const rss = rootArticles.renderRss({
      title: 'Root',
      description: 'Desc',
      siteUrl: 'https://example.com',
      items: [],
    });
    expect(rss).toContain('<atom:link href="https://example.com/rss.xml" rel="self"');
    expect(() => createArticles({ path: 'guides' })).toThrow('must be root-relative');
    expect(() => createArticles({ path: '//evil.example' })).toThrow('must be root-relative');
  });
});
