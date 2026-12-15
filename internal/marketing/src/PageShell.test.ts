import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { parse } from 'node-html-parser';
import { describe, expect, it } from 'vitest';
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

/** The page's JSON-LD blocks, parsed, as rendered at `path`. */
const jsonLdAt = async (path: string, props: { alternateName?: string | string[] } = {}) => {
  const container = await AstroContainer.create({ astroConfig: { site: SITE } });
  const html = await container.renderToString(PageShell, {
    props: { ...REQUIRED_PROPS, ...props },
    request: new Request(new URL(path, SITE)),
  });
  return parse(html)
    .querySelectorAll('script[type="application/ld+json"]')
    .map(script => JSON.parse(script.text));
};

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
