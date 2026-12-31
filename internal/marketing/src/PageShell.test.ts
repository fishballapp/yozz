import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { parse } from 'node-html-parser';
import { describe, expect, it } from 'vitest';
import type { AlternateLink } from './alternates.ts';
import PageShell from './PageShell.astro';

const SITE = 'https://example.com';

const REQUIRED_PROPS = {
  title: 'Example',
  description: 'An example site.',
  ogSiteName: 'Example',
  themeColor: '#ffffff',
  htmlLang: 'en',
  fontHref: null,
};

const renderAt = async (
  path: string,
  props: {
    alternateName?: string | string[];
    ogLocale?: string;
    alternates?: readonly AlternateLink[];
    isIndexable?: boolean;
  } = {},
) => {
  const container = await AstroContainer.create({ astroConfig: { site: SITE } });
  const html = await container.renderToString(PageShell, {
    props: { ...REQUIRED_PROPS, ...props },
    request: new Request(new URL(path, SITE)),
  });
  return parse(html);
};

/** The page's JSON-LD blocks, parsed, as rendered at `path`. */
const jsonLdAt = async (path: string, props: { alternateName?: string | string[] } = {}) =>
  (await renderAt(path, props))
    .querySelectorAll('script[type="application/ld+json"]')
    .map(script => JSON.parse(script.text));

describe('PageShell WebSite JSON-LD', () => {
  it('names the site on the home page alone, as before, when no alternate name is given', async () => {
    expect(await jsonLdAt('/')).toEqual([
      { '@context': 'https://schema.org', '@type': 'WebSite', name: 'Example', url: `${SITE}/` },
    ]);
    expect(await jsonLdAt('/about')).toEqual([]);
  });

  it('emits alternateName on the home page WebSite, as one name or a list', async () => {
    const [single] = await jsonLdAt('/', { alternateName: 'Ex' });
    expect(single).toMatchObject({ '@type': 'WebSite', alternateName: 'Ex' });
    const [several] = await jsonLdAt('/', { alternateName: ['Ex', 'Example.com'] });
    expect(several).toMatchObject({ alternateName: ['Ex', 'Example.com'] });
  });

  it('keeps alternateName off inner pages', async () => {
    expect(await jsonLdAt('/about', { alternateName: 'Ex' })).toEqual([]);
  });
});

describe('PageShell alternates', () => {
  const alternates: readonly AlternateLink[] = [
    { hreflang: 'en', href: '/guides/byo-sub', ogLocale: 'en_GB' },
    { hreflang: 'zh-Hant', href: '/zh-tw/guides/byo-sub', ogLocale: 'zh_TW' },
    { hreflang: 'x-default', href: '/guides/byo-sub' },
  ];

  it('emits absolute hreflang links and distinct og:locale:alternate tags on indexable pages', async () => {
    const root = await renderAt('/guides/byo-sub', { ogLocale: 'en_GB', alternates });
    const links = root.querySelectorAll('link[rel="alternate"][hreflang]').map(el => ({
      hreflang: el.getAttribute('hreflang'),
      href: el.getAttribute('href'),
    }));
    const ogAlternates = root
      .querySelectorAll('meta[property="og:locale:alternate"]')
      .map(el => el.getAttribute('content'));

    expect(links).toEqual([
      { hreflang: 'en', href: `${SITE}/guides/byo-sub` },
      { hreflang: 'zh-Hant', href: `${SITE}/zh-tw/guides/byo-sub` },
      { hreflang: 'x-default', href: `${SITE}/guides/byo-sub` },
    ]);
    expect(ogAlternates).toEqual(['zh_TW']);
  });

  it('omits hreflang and og:locale:alternate on non-indexable pages', async () => {
    const root = await renderAt('/unsubscribe', {
      ogLocale: 'en_GB',
      alternates,
      isIndexable: false,
    });
    expect(root.querySelectorAll('link[rel="alternate"][hreflang]')).toEqual([]);
    expect(root.querySelectorAll('meta[property="og:locale:alternate"]')).toEqual([]);
  });
});
