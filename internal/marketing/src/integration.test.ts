import { parse } from 'node-html-parser';
import { describe, expect, it } from 'vitest';
import {
  type BuiltSite,
  findHeadProblems,
  findHreflangProblems,
  findLinkProblems,
  findRedirectProblems,
  isHreflangCompatibleWithHtmlLang,
  parseRedirects,
} from './integration.ts';

const SITE = 'https://example.com';

const page = (file: string, body: string, head = '', lang?: string) => ({
  file,
  root: parse(
    `<html${lang === undefined ? '' : ` lang="${lang}"`}><head>${head}</head><body>${body}</body></html>`,
  ),
});

const links = (...hrefs: string[]) => hrefs.map(href => `<a href="${href}">x</a>`).join('');

const builtSite = (overrides: Partial<BuiltSite> = {}): BuiltSite => ({
  site: SITE,
  files: ['index.html', 'about.html', '404.html', 'blog/rss.xml', 'og.png', '_redirects'],
  redirects: [],
  servedElsewhere: [],
  ...overrides,
});

describe('findLinkProblems', () => {
  it('passes links to served pages, public files, the page itself and other origins', () => {
    const pages = [
      page(
        'index.html',
        links(
          '/',
          '/about',
          '/about#team',
          '/blog/rss.xml',
          '/og.png',
          '?cookie-settings',
          '/?cookie-settings',
          '#top',
          'mailto:hi@example.com',
          'tel:+15550100',
          'javascript:void(0)',
          'https://other.example.com/missing',
          'https://example.org/about.html',
        ),
      ),
    ];
    expect(findLinkProblems({ ...builtSite(), pages })).toEqual([]);
  });

  it('fails a link to a page the build does not serve', () => {
    const pages = [page('index.html', links('/pricing', 'https://example.com/team'))];
    expect(findLinkProblems({ ...builtSite(), pages })).toEqual([
      'index.html links to /pricing, which is not served by this build',
      'index.html links to https://example.com/team, which is not served by this build',
    ]);
  });

  it('fails a wrong trailing slash and a raw .html path, naming the served URL', () => {
    const pages = [page('index.html', links('/about/', '/about.html', '/index.html', '/404.html'))];
    expect(findLinkProblems({ ...builtSite(), pages })).toEqual([
      'index.html links to /about/, which is not served by this build; did you mean /about?',
      'index.html links to /about.html, which is not served by this build; did you mean /about?',
      'index.html links to /index.html, which is not served by this build; did you mean /?',
      'index.html links to /404.html, which is not served by this build',
    ]);
  });

  it('resolves a relative link against the served URL, then against <base href>', () => {
    const files = ['index.html', 'about.html', 'blog.html', 'blog/post.html', 'docs/start.html'];
    const pages = [
      // Served at /blog/post, so "about" is /blog/about.
      page('blog/post.html', links('about', '../about', 'post')),
      page('blog.html', links('start'), '<base href="/docs/">'),
    ];
    expect(findLinkProblems({ ...builtSite({ files }), pages })).toEqual([
      'blog/post.html links to about, which is not served by this build',
    ]);
  });

  it('fails a path-relative link on the 404 page, which is shown at every depth', () => {
    const pages = [
      page('404.html', links('about', './about', '/about', '?q', '//cdn.example.com/x')),
    ];
    expect(findLinkProblems({ ...builtSite(), pages })).toEqual([
      '404.html links to about, relative to whatever URL it is shown at; start it with /',
      '404.html links to ./about, relative to whatever URL it is shown at; start it with /',
    ]);
  });

  it('matches a percent-encoded link to a page with a non-ASCII file name', () => {
    const files = ['index.html', 'blog/café.html'];
    const pages = [
      page('index.html', links('/blog/caf%C3%A9', '/blog/caf%C3%A9s', '/blog/%E0%A4')),
    ];
    expect(findLinkProblems({ ...builtSite({ files }), pages })).toEqual([
      'index.html links to /blog/caf%C3%A9s, which is not served by this build',
      'index.html links to /blog/%E0%A4, which is not served by this build',
    ]);
  });

  it('fails a link that _redirects redirects, passes one it rewrites, first rule winning', () => {
    const redirects = parseRedirects(
      [
        '/docs/kept /about 200',
        '/start /about 301',
        '/docs/* /about 308',
        '/blog/:slug /about',
        '/feed /blog/rss.xml 200',
      ].join('\n'),
    );
    const pages = [
      page(
        'index.html',
        links(
          '/docs/kept',
          '/start?ref=nav',
          '/docs/a/b',
          '/docs',
          '/blog/hello',
          '/blog/a/b',
          '/feed',
        ),
      ),
    ];
    expect(findLinkProblems({ ...builtSite({ redirects }), pages })).toEqual([
      'index.html links to /start?ref=nav, which redirects (_redirects: "/start /about 301"); point at its destination directly',
      'index.html links to /docs/a/b, which redirects (_redirects: "/docs/* /about 308"); point at its destination directly',
      'index.html links to /docs, which is not served by this build',
      'index.html links to /blog/hello, which redirects (_redirects: "/blog/:slug /about"); point at its destination directly',
      'index.html links to /blog/a/b, which is not served by this build',
    ]);
  });

  it('passes a link that servedElsewhere claims, exactly or under a /prefix/*', () => {
    const pages = [page('index.html', links('/signin', '/signin/', '/api/v1/users', '/api'))];
    const servedElsewhere = ['/signin', '/api/*'];
    expect(findLinkProblems({ ...builtSite({ servedElsewhere }), pages })).toEqual([
      'index.html links to /signin/, which is not served by this build',
      'index.html links to /api, which is not served by this build',
    ]);
  });

  it('fails a same-origin og:image that is no file in the build', () => {
    const pages = [
      page('index.html', '', '<meta property="og:image" content="https://example.com/og.png">'),
      page(
        'about.html',
        '',
        '<meta property="og:image" content="https://example.com/og-about.png">',
      ),
      page('404.html', '', '<meta property="og:image" content="https://cdn.example.org/og.png">'),
    ];
    expect(findLinkProblems({ ...builtSite(), pages })).toEqual([
      'about.html has og:image "https://example.com/og-about.png", which is no file in the build',
    ]);
  });

  it('rejects broken, chained, or non-relative 200 rewrites and matches encoded or query-bearing rules', () => {
    const redirects = parseRedirects(
      [
        '/old /mid 200',
        '/mid /about 200',
        '/proxy https://other.example.com/x 200',
        '/proto //other.example.com/x 200',
        '/blog/caf%C3%A9 /about 301',
        '/promo?ref=nav /about 301',
      ].join('\n'),
    );
    const pages = [
      page('index.html', links('/old', '/proxy', '/proto', '/blog/caf%C3%A9', '/promo')),
    ];
    expect(findLinkProblems({ ...builtSite({ redirects }), pages })).toEqual([
      'index.html links to /old, which rewrites (_redirects: "/old /mid 200") to /mid, which is not served by this build',
      'index.html links to /proxy, which rewrites (_redirects: "/proxy https://other.example.com/x 200") to a non-relative target',
      'index.html links to /proto, which rewrites (_redirects: "/proto //other.example.com/x 200") to a non-relative target',
      'index.html links to /blog/caf%C3%A9, which redirects (_redirects: "/blog/caf%C3%A9 /about 301"); point at its destination directly',
      'index.html links to /promo, which redirects (_redirects: "/promo?ref=nav /about 301"); point at its destination directly',
    ]);
  });

  it('validates same-page, cross-page, text-fragment, base-href, opt-out and rewritten #fragment links', () => {
    const redirects = parseRedirects('/team-page /about 200');
    const pages = [
      page(
        'index.html',
        `<h2 id="intro">Intro</h2>${links(
          '#',
          '#top',
          '#TOP',
          '#intro',
          '#intro:~:text=Intro',
          '#:~:text=anything',
          '#missing-local',
          '/about#team',
          '/about#team:~:text=Team',
          '/about#missing-remote',
          '/team-page#team',
          '/team-page#missing-rewrite',
          '/about#section%20one',
        )}<a href="#demo-prop" data-link-check="ignore">Demo</a>`,
      ),
      page('about.html', '<h2 id="team">Team</h2><h2 id="section one">One</h2>'),
      page('blog.html', links('#team', '#nope'), '<base href="/about">'),
    ];
    expect(
      findLinkProblems({
        ...builtSite({ files: [...builtSite().files, 'blog.html'], redirects }),
        pages,
      }),
    ).toEqual([
      'index.html links to #missing-local, whose fragment #missing-local is not an id on this page',
      'index.html links to /about#missing-remote, whose fragment #missing-remote is not an id on /about',
      'index.html links to /team-page#missing-rewrite, whose fragment #missing-rewrite is not an id on /about',
      'blog.html links to #nope, whose fragment #nope is not an id on /about',
    ]);
  });
});

describe('findHeadProblems per-language uniqueness', () => {
  const indexableHead = (url: string, title: string, description: string) =>
    `<title>${title}</title><meta name="description" content="${description}"><link rel="canonical" href="${url}"><meta property="og:url" content="${url}">`;

  it('allows identical titles across different languages while rejecting duplicates in the same language', () => {
    const pages = [
      page(
        'openrouter.html',
        '',
        indexableHead(`${SITE}/openrouter`, 'OpenRouter', 'Pay as you go'),
        'en',
      ),
      page(
        'zh-tw/openrouter.html',
        '',
        indexableHead(`${SITE}/zh-tw/openrouter`, 'OpenRouter', 'Pay as you go'),
        'zh-Hant-TW',
      ),
      page('other.html', '', indexableHead(`${SITE}/other`, 'OpenRouter', 'Other desc'), 'en'),
    ];
    const sitemapUrls = [`${SITE}/openrouter`, `${SITE}/zh-tw/openrouter`, `${SITE}/other`];
    expect(findHeadProblems({ site: SITE, pages, sitemapUrls })).toEqual([
      'openrouter.html, other.html share the title "OpenRouter"',
    ]);
  });
});

describe('findHreflangProblems', () => {
  const alt = (hreflang: string, href: string) =>
    `<link rel="alternate" hreflang="${hreflang}" href="${href}">`;

  it('matches valid BCP-47 hreflang codes against compatible <html lang> tags and rejects malformed tags', () => {
    expect(isHreflangCompatibleWithHtmlLang('en', 'en')).toBe(true);
    expect(isHreflangCompatibleWithHtmlLang('en', 'en-GB')).toBe(true);
    expect(isHreflangCompatibleWithHtmlLang('zh-Hant', 'zh-Hant-TW')).toBe(true);
    expect(isHreflangCompatibleWithHtmlLang('zh-Hant', 'zh-HK')).toBe(true);
    expect(isHreflangCompatibleWithHtmlLang('zh-Hant-TW', 'zh-Hant-TW')).toBe(true);
    expect(isHreflangCompatibleWithHtmlLang('zh-Hans', 'zh-Hant-TW')).toBe(false);
    expect(isHreflangCompatibleWithHtmlLang('en-GB', 'en-US')).toBe(false);
    expect(isHreflangCompatibleWithHtmlLang('en', 'zh-Hant-TW')).toBe(false);
    expect(isHreflangCompatibleWithHtmlLang('zh-TW-Hant', 'zh-Hant-TW')).toBe(false);
    expect(isHreflangCompatibleWithHtmlLang('en--GB', 'en-GB')).toBe(false);
  });

  it('requires a language-specific return link rather than treating x-default as reciprocity', () => {
    const pages = [
      page(
        'index.html',
        '',
        [alt('en', `${SITE}/`), alt('zh-Hant', `${SITE}/zh-tw`), alt('x-default', `${SITE}/`)].join(
          '',
        ),
        'en',
      ),
      page(
        'zh-tw.html',
        '',
        [alt('zh-Hant', `${SITE}/zh-tw`), alt('x-default', `${SITE}/`)].join(''),
        'zh-Hant-TW',
      ),
    ];
    expect(findHreflangProblems({ site: SITE, pages })).toEqual([
      'index.html has hreflang="zh-Hant" pointing to https://example.com/zh-tw, which does not link back to https://example.com/',
    ]);
  });

  it('passes reciprocal multilingual pairs and pages with no hreflang alternates', () => {
    const pairHead = [
      alt('en', `${SITE}/guides/byo-sub`),
      alt('zh-Hant', `${SITE}/zh-tw/guides/byo-sub`),
      alt('x-default', `${SITE}/guides/byo-sub`),
    ].join('');
    const pages = [
      page('guides/byo-sub.html', '', pairHead, 'en'),
      page('zh-tw/guides/byo-sub.html', '', pairHead, 'zh-Hant-TW'),
      page('guides/en-only.html', '', '', 'en'),
    ];
    expect(findHreflangProblems({ site: SITE, pages })).toEqual([]);
  });

  it('rejects broken, non-reciprocal, mismatched, duplicate, non-indexable, and incomplete hreflang sets', () => {
    const pages = [
      page(
        'index.html',
        '',
        [
          alt('en', `${SITE}/`),
          alt('zh-Hant', `${SITE}/zh-tw`),
          alt('zh-Hant', `${SITE}/missing`),
          alt('fr', '/fr'),
          alt('x-default', `${SITE}/secret`),
        ].join(''),
        'en',
      ),
      // Wrong language (`en` instead of `zh-Hant-TW`), missing return link to `/`, and missing `x-default`.
      page('zh-tw.html', '', alt('zh-Hant', `${SITE}/zh-tw`), 'en'),
      page('secret.html', '', '<meta name="robots" content="noindex">', 'en'),
      page('404.html', '', alt('en', `${SITE}/`), 'en'),
    ];
    expect(findHreflangProblems({ site: SITE, pages })).toEqual([
      'index.html has hreflang="zh-Hant" pointing to https://example.com/zh-tw, whose <html lang="en"> does not match',
      'index.html has hreflang="zh-Hant" pointing to https://example.com/zh-tw, which does not link back to https://example.com/',
      'index.html declares duplicate hreflang="zh-Hant"',
      'index.html has hreflang="zh-Hant" pointing to https://example.com/missing, which is not served by this build',
      'index.html has hreflang="fr" with non-absolute URL "/fr"',
      'index.html has hreflang="x-default" pointing to https://example.com/secret, which is not indexable',
      'zh-tw.html has hreflang="zh-Hant" pointing to https://example.com/zh-tw, whose <html lang="en"> does not match',
      'zh-tw.html declares hreflang alternates without an x-default link',
      '404.html is not indexable and must not declare hreflang alternates',
    ]);
  });
});

describe('parseRedirects', () => {
  it('reads each rule, defaulting to 302 and skipping comments and blank lines', () => {
    const rules = parseRedirects(
      '# moved\n\n/old  /new\n/m/*\thttps://app.example.com/m/:splat 308\n',
    );
    expect(
      rules.map(({ source, destination, status }) => ({ source, destination, status })),
    ).toEqual([
      { source: '/old', destination: '/new', status: 302 },
      { source: '/m/*', destination: 'https://app.example.com/m/:splat', status: 308 },
    ]);
  });

  it('throws on a line it cannot read rather than skipping it', () => {
    const lines = ['/old', 'old /new', '/old /new 404', '/old /new 301 force', '/old /new 0x12d'];
    for (const line of lines) {
      expect(() => parseRedirects(`# ok\n${line}`)).toThrow(
        `@internal/marketing: _redirects line 2 is not "/source destination [status]": ${line}`,
      );
    }
  });
});

describe('findRedirectProblems', () => {
  it('passes rules to served pages, other origins, servedElsewhere and placeholders', () => {
    const redirects = parseRedirects(
      [
        '/old /about 301',
        '/old/ /about 301',
        '/app/* https://app.example.com/:splat 308',
        '/go /signin 302',
        '/posts/:slug /blog/:slug 301',
      ].join('\n'),
    );
    expect(findRedirectProblems(builtSite({ redirects, servedElsewhere: ['/signin'] }))).toEqual(
      [],
    );
  });

  it('fails a duplicate source, a rule hiding a built file, and a broken or chained destination', () => {
    const redirects = parseRedirects(
      [
        '/old /about 301',
        '/old /index 301',
        '/about /new 301',
        '/og.* /new 301',
        '/start /old 301',
        '/feed /feed.xml 200',
      ].join('\n'),
    );
    expect(findRedirectProblems(builtSite({ redirects }))).toEqual([
      '_redirects has more than one rule for /old',
      '_redirects rule "/about /new 301" hides /about',
      '_redirects rule "/og.* /new 301" hides /og.png',
      '_redirects rule "/old /about 301" sends to /about, which redirects (_redirects: "/about /new 301"); point at its destination directly',
      '_redirects rule "/old /index 301" sends to /index, which is not served by this build',
      '_redirects rule "/about /new 301" sends to /new, which is not served by this build',
      '_redirects rule "/og.* /new 301" sends to /new, which is not served by this build',
      '_redirects rule "/start /old 301" sends to /old, which redirects (_redirects: "/old /about 301"); point at its destination directly',
      '_redirects rule "/feed /feed.xml 200" sends to /feed.xml, which is not served by this build',
    ]);
  });

  it('rejects chained or non-relative 200 rewrites and encoded rules hiding non-ASCII files', () => {
    const redirects = parseRedirects(
      [
        '/old /mid 200',
        '/mid /about 200',
        '/proxy https://other.example.com/x 200',
        '/proto //other.example.com/x 200',
        '/blog/caf%C3%A9 /about 301',
      ].join('\n'),
    );
    expect(
      findRedirectProblems(
        builtSite({ files: ['index.html', 'about.html', 'blog/café.html'], redirects }),
      ),
    ).toEqual([
      '_redirects rule "/blog/caf%C3%A9 /about 301" hides /blog/café',
      '_redirects rule "/old /mid 200" sends to /mid, which is not served by this build',
      '_redirects rule "/proxy https://other.example.com/x 200" is a 200 rewrite to a non-relative URL',
      '_redirects rule "/proto //other.example.com/x 200" is a 200 rewrite to a non-relative URL',
    ]);
  });
});
