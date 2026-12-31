import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AstroIntegration } from 'astro';
import { type HTMLElement, parse } from 'node-html-parser';

export type BuiltPage = {
  // Path of the built HTML file inside the output directory, '/'-separated ("about.html").
  file: string;
  root: HTMLElement;
};

// Workers Static Assets (`auto-trailing-slash`) serves "about.html" at "/about", "index.html" at
// "/" and "docs/index.html" at "/docs/"; the other forms answer 307 to these.
const toServedPath = (file: string): string =>
  `/${file.replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '')}`;

// "https://a.com" and "https://a.com/" are one URL; a relative one stays as written, and fails.
const normalizeUrl = (url: string): string => (URL.canParse(url) ? new URL(url).href : url);

const quoted = (values: readonly string[]): string =>
  values.length === 0 ? 'none' : values.map(value => JSON.stringify(value)).join(', ');

const isOneNonEmpty = (values: string[]): boolean =>
  values.length === 1 && values[0]?.trim() !== '';

const readHead = ({ file, root }: BuiltPage, site: string) => {
  const head = root.querySelector('head');
  const attributes = (selector: string, attribute: string): string[] =>
    (head?.querySelectorAll(selector) ?? []).map(element => element.getAttribute(attribute) ?? '');
  const url = new URL(toServedPath(file), site).href;
  const htmlLang = root.querySelector('html')?.getAttribute('lang')?.trim().toLowerCase() ?? '';
  const hreflangAlternates = (head?.querySelectorAll('link[rel="alternate"][hreflang]') ?? []).map(
    element => ({
      hreflang: element.getAttribute('hreflang')?.trim() ?? '',
      href: element.getAttribute('href')?.trim() ?? '',
    }),
  );
  return {
    file,
    url,
    htmlLang,
    // The 404 page answers 404 at every URL it is served for, so it is never indexed.
    isIndexable:
      file !== '404.html' &&
      !attributes('meta[name="robots"]', 'content').some(content => /\bnoindex\b/i.test(content)),
    titles: (head?.querySelectorAll('title') ?? []).map(title => title.textContent),
    descriptions: attributes('meta[name="description"]', 'content'),
    canonicals: attributes('link[rel="canonical"]', 'href').map(normalizeUrl),
    ogUrls: attributes('meta[property="og:url"]', 'content').map(normalizeUrl),
    hreflangAlternates,
  };
};

const findDuplicates = <T>(items: readonly T[], keyOf: (item: T) => string | undefined) =>
  [...Map.groupBy(items, keyOf)].filter(
    ([key, group]) => key !== undefined && key !== '' && group.length > 1,
  );

const languageScopedKey = (htmlLang: string, text: string | undefined): string | undefined =>
  text === undefined || text === '' ? undefined : `${htmlLang}\0${text}`;

/**
 * Whether an `hreflang` code (e.g. `zh-Hant`, `en`) is a valid BCP 47 tag compatible with a
 * page's `<html lang>` (e.g. `zh-Hant-TW`, `zh-HK`, `en-GB`): same primary language, compatible
 * maximized script, and any region declared on `hreflang` present on `<html lang>`.
 */
export const isHreflangCompatibleWithHtmlLang = (hreflang: string, htmlLang: string): boolean => {
  const trimmedHreflang = hreflang.trim();
  const trimmedHtmlLang = htmlLang.trim();
  if (trimmedHreflang === '' || trimmedHtmlLang === '') return false;
  try {
    const hrefLocale = new Intl.Locale(trimmedHreflang);
    const htmlLocale = new Intl.Locale(trimmedHtmlLang);
    const hrefMax = hrefLocale.maximize();
    const htmlMax = htmlLocale.maximize();
    if (hrefMax.language !== htmlMax.language) return false;
    if (hrefMax.script !== htmlMax.script) return false;
    if (hrefLocale.region !== undefined && hrefLocale.region !== htmlLocale.region) return false;
    return true;
  } catch {
    return false;
  }
};

/** Every way the built pages' heads and the sitemap disagree with the URLs that will serve them. */
export const findHeadProblems = ({
  site,
  pages,
  sitemapUrls,
}: {
  site: string;
  pages: BuiltPage[];
  sitemapUrls: string[];
}): string[] => {
  const heads = pages.map(page => readHead(page, site));
  const sitemap = new Set(sitemapUrls);
  const servedUrls = new Set(heads.map(head => head.url));
  const indexable = heads.filter(head => head.isIndexable);

  return [
    ...heads.flatMap(head =>
      [
        {
          isMet: isOneNonEmpty(head.titles),
          wants: `one non-empty <title>, has ${quoted(head.titles)}`,
        },
        ...(head.isIndexable
          ? [
              {
                isMet: isOneNonEmpty(head.descriptions),
                wants: `one non-empty meta description, has ${quoted(head.descriptions)}`,
              },
              {
                isMet: head.canonicals.length === 1 && head.canonicals[0] === head.url,
                wants: `one canonical equal to its served URL ${head.url}, has ${quoted(head.canonicals)}`,
              },
              {
                isMet: head.ogUrls.every(ogUrl => ogUrl === head.url),
                wants: `og:url equal to ${head.url}, has ${quoted(head.ogUrls)}`,
              },
              {
                isMet: sitemap.has(head.url),
                wants: `${head.url} in the sitemap, or the Layout's isIndexable={false}`,
              },
            ]
          : [
              {
                isMet: !sitemap.has(head.url),
                wants: `to stay out of the sitemap (not indexable)`,
              },
            ]),
      ]
        .filter(({ isMet }) => !isMet)
        .map(({ wants }) => `${head.file} wants ${wants}`),
    ),
    ...sitemapUrls
      .filter(url => !servedUrls.has(url))
      .map(url => `the sitemap lists ${url}, which no built page is served at`),
    ...findDuplicates(indexable, head => languageScopedKey(head.htmlLang, head.titles[0])).map(
      ([, group]) =>
        `${group.map(head => head.file).join(', ')} share the title "${group[0]?.titles[0] ?? ''}"`,
    ),
    ...findDuplicates(indexable, head =>
      languageScopedKey(head.htmlLang, head.descriptions[0]),
    ).map(
      ([, group]) =>
        `${group.map(head => head.file).join(', ')} share the description "${group[0]?.descriptions[0] ?? ''}"`,
    ),
  ];
};

const isAbsoluteHttpUrl = (value: string): URL | null => {
  const parsed = URL.parse(value);
  if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return null;
  }
  return parsed;
};

/**
 * Every way `<link rel="alternate" hreflang>` annotations break multilingual SEO: alternates on or
 * pointing to non-indexable pages, non-absolute URLs, duplicate codes, missing self-link or
 * `x-default`, language mismatch with `<html lang>`, or missing return links.
 */
export const findHreflangProblems = ({
  site,
  pages,
}: {
  site: string;
  pages: readonly BuiltPage[];
}): string[] => {
  const origin = new URL(site).origin;
  const heads = pages.map(page => readHead(page, site));
  const headsByUrl = new Map(heads.map(head => [head.url, head]));
  const languageTargetsByPageUrl = new Map<string, ReadonlySet<string>>(
    heads.map(head => [
      head.url,
      new Set(
        head.hreflangAlternates.flatMap(({ hreflang, href }) => {
          if (hreflang.toLowerCase() === 'x-default') return [];
          const parsed = isAbsoluteHttpUrl(href);
          return parsed !== null && parsed.origin === origin ? [parsed.href] : [];
        }),
      ),
    ]),
  );

  return heads.flatMap(head => {
    if (head.hreflangAlternates.length === 0) return [];
    if (!head.isIndexable) {
      return [`${head.file} is not indexable and must not declare hreflang alternates`];
    }

    const problems: string[] = [];
    const seenCodes = new Set<string>();
    let hasXDefault = false;
    let hasSelfLink = false;

    for (const { hreflang, href } of head.hreflangAlternates) {
      const code = hreflang.toLowerCase();
      if (code === '') {
        problems.push(`${head.file} has an hreflang alternate with an empty hreflang`);
        continue;
      }
      if (seenCodes.has(code)) {
        problems.push(`${head.file} declares duplicate hreflang="${hreflang}"`);
      }
      seenCodes.add(code);

      if (code === 'x-default') hasXDefault = true;

      const parsedUrl = isAbsoluteHttpUrl(href);
      if (parsedUrl === null) {
        problems.push(
          `${head.file} has hreflang="${hreflang}" with non-absolute URL ${quoted([href])}`,
        );
        continue;
      }

      if (code !== 'x-default' && parsedUrl.href === head.url) hasSelfLink = true;
      if (parsedUrl.origin !== origin) continue;

      const target = headsByUrl.get(parsedUrl.href);
      if (target === undefined) {
        problems.push(
          `${head.file} has hreflang="${hreflang}" pointing to ${href}, which is not served by this build`,
        );
        continue;
      }
      if (!target.isIndexable) {
        problems.push(
          `${head.file} has hreflang="${hreflang}" pointing to ${href}, which is not indexable`,
        );
        continue;
      }
      if (code !== 'x-default' && !isHreflangCompatibleWithHtmlLang(code, target.htmlLang)) {
        problems.push(
          `${head.file} has hreflang="${hreflang}" pointing to ${href}, whose <html lang="${target.htmlLang || '(missing)'}"> does not match`,
        );
      }
      if (code !== 'x-default') {
        const targetReturnUrls = languageTargetsByPageUrl.get(target.url);
        if (targetReturnUrls === undefined || !targetReturnUrls.has(head.url)) {
          problems.push(
            `${head.file} has hreflang="${hreflang}" pointing to ${href}, which does not link back to ${head.url}`,
          );
        }
      }
    }

    if (!hasSelfLink) {
      problems.push(
        `${head.file} declares hreflang alternates without a self-referencing link to ${head.url}`,
      );
    }
    if (!hasXDefault) {
      problems.push(`${head.file} declares hreflang alternates without an x-default link`);
    }
    return problems;
  });
};

// What Workers Static Assets reads as its own configuration and never serves.
const CONFIG_FILES = new Set(['_redirects', '_headers', '.assetsignore']);

/**
 * Every path the build answers 200 at: a page at its served URL, any other file at its own path. A
 * raw `.html` path only redirects to the served URL, and `404.html` answers 404 wherever it is shown.
 */
const toServedPaths = (files: readonly string[]): Set<string> =>
  new Set(
    files.flatMap(file => {
      if (CONFIG_FILES.has(file) || file === '404.html') return [];
      return [file.endsWith('.html') ? toServedPath(file) : `/${file}`];
    }),
  );

/** Whether a `servedElsewhere` pattern claims a path: exactly, or anything under a `/prefix/*`. */
const claims = (pattern: string, path: string): boolean =>
  pattern.endsWith('/*') ? path.startsWith(pattern.slice(0, -1)) : pattern === path;

const SERVED_ELSEWHERE_PATTERN = /^\/[^*]*(\/\*)?$/;

export type RedirectRule = {
  // The rule as written, to name it in a problem.
  line: string;
  source: string;
  destination: string;
  // 200 rewrites in place; the rest redirect.
  status: number;
  matcher: RegExp;
};

const REDIRECT_STATUSES = new Set(['200', '301', '302', '303', '307', '308']);
const PLACEHOLDER = /(\*|:[A-Za-z]\w*)/;

// In a source, `*` (the splat) matches anything and a `:name` placeholder one path segment.
const toMatcher = (source: string): RegExp =>
  new RegExp(
    `^${source
      .split(PLACEHOLDER)
      .map((part, index) => {
        if (index % 2 === 0) return RegExp.escape(part);
        return part === '*' ? '.*' : '[^/]+';
      })
      .join('')}$`,
  );

const stripQuery = (path: string): string => path.split('?')[0] ?? path;

/**
 * Workers Static Assets' `_redirects`: one `/source destination [status]` rule per line, `#`
 * comments, 302 when the status is left out. A line it can't read fails, rather than being skipped.
 */
export const parseRedirects = (text: string): RedirectRule[] =>
  text.split('\n').flatMap((rawLine, index) => {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) return [];
    const [rawSource = '', destination, status = '302', ...extra] = line.split(/\s+/);
    const source = stripQuery(rawSource);
    if (
      !source.startsWith('/') ||
      destination === undefined ||
      !REDIRECT_STATUSES.has(status) ||
      extra.length > 0
    ) {
      throw new Error(
        `@internal/marketing: _redirects line ${index + 1} is not "/source destination [status]": ${line}`,
      );
    }
    return [{ line, source, destination, status: Number(status), matcher: toMatcher(source) }];
  });

/** What a site's links can land on: its built files, its redirects, and paths served beside it. */
export type BuiltSite = {
  site: string;
  // Every file in the output directory, '/'-separated ("blog/rss.xml").
  files: readonly string[];
  redirects: readonly RedirectRule[];
  // Paths something else answers on the same origin: exact ("/signin") or a prefix ("/api/*").
  servedElsewhere: readonly string[];
};

const decodePath = (pathname: string): string => {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
};

const findDirectAssetMiss = (
  encodedPath: string,
  { servedElsewhere }: BuiltSite,
  servedPaths: ReadonlySet<string>,
): string | undefined => {
  const path = decodePath(encodedPath);
  if (servedPaths.has(path) || servedElsewhere.some(pattern => claims(pattern, path))) {
    return undefined;
  }
  const twins = [
    ...(path.endsWith('.html') ? [toServedPath(path.slice(1))] : []),
    path.endsWith('/') ? path.slice(0, -1) : `${path}/`,
  ];
  const servedTwin = twins.find(twin => servedPaths.has(twin));
  return servedTwin === undefined
    ? 'is not served by this build'
    : `is not served by this build; did you mean ${servedTwin}?`;
};

const isRelativePath = (destination: string): boolean =>
  destination.startsWith('/') && !destination.startsWith('//');

/** Why a same-origin path would not answer 200, or `undefined` when it does. */
const findMiss = (
  encodedPath: string,
  builtSite: BuiltSite,
  servedPaths: ReadonlySet<string>,
): string | undefined => {
  const decoded = decodePath(encodedPath);
  const rule = builtSite.redirects.find(
    ({ matcher }) => matcher.test(encodedPath) || matcher.test(decoded),
  );
  if (rule?.status === 200) {
    // Cloudflare applies at most one rewrite rule and looks up its target directly as an asset.
    if (!isRelativePath(rule.destination)) {
      return `rewrites (_redirects: "${rule.line}") to a non-relative target`;
    }
    if (PLACEHOLDER.test(rule.destination)) return undefined;
    const targetUrl = URL.parse(rule.destination, builtSite.site);
    if (targetUrl === null) return `rewrites (_redirects: "${rule.line}") to an unparseable target`;
    const targetMiss = findDirectAssetMiss(targetUrl.pathname, builtSite, servedPaths);
    return targetMiss === undefined
      ? undefined
      : `rewrites (_redirects: "${rule.line}") to ${rule.destination}, which ${targetMiss}`;
  }
  if (rule !== undefined) {
    return `redirects (_redirects: "${rule.line}"); point at its destination directly`;
  }
  return findDirectAssetMiss(encodedPath, builtSite, servedPaths);
};

/**
 * Every way `_redirects` breaks the site: two rules for one source, a rule hiding a built file
 * (Workers Static Assets applies the rule first), or a same-origin destination that does not
 * answer 200.
 */
export const findRedirectProblems = (builtSite: BuiltSite): string[] => {
  const { site, files, redirects } = builtSite;
  const origin = new URL(site).origin;
  const servedPaths = toServedPaths(files);
  return [
    ...findDuplicates(redirects, ({ source }) => source).map(
      ([source]) => `_redirects has more than one rule for ${source}`,
    ),
    ...[...servedPaths].flatMap(path => {
      const encoded = encodeURI(path);
      const rule = redirects.find(({ matcher }) => matcher.test(encoded) || matcher.test(path));
      return rule === undefined ? [] : [`_redirects rule "${rule.line}" hides ${path}`];
    }),
    ...redirects.flatMap(rule => {
      if (rule.status === 200 && !isRelativePath(rule.destination)) {
        return [`_redirects rule "${rule.line}" is a 200 rewrite to a non-relative URL`];
      }
      const url = URL.parse(rule.destination, site);
      if (url === null) return [`_redirects rule "${rule.line}" sends to an unparseable URL`];
      // ponytail: a destination built from the source's placeholders can't be resolved here.
      if (url.origin !== origin || PLACEHOLDER.test(url.pathname)) return [];
      const miss =
        rule.status === 200
          ? findDirectAssetMiss(url.pathname, builtSite, servedPaths)
          : findMiss(url.pathname, builtSite, servedPaths);
      return miss === undefined
        ? []
        : [`_redirects rule "${rule.line}" sends to ${rule.destination}, which ${miss}`];
    }),
  ];
};

const NON_NAVIGABLE_HREF = /^(mailto:|tel:|javascript:|data:)/i;
const HAS_SCHEME = /^[a-z][a-z\d+.-]*:/i;

const collectFragmentTargets = (root: HTMLElement): ReadonlySet<string> =>
  new Set([
    ...root
      .querySelectorAll('[id]')
      .map(element => element.getAttribute('id') ?? '')
      .filter(id => id !== ''),
    ...root
      .querySelectorAll('a[name]')
      .map(element => element.getAttribute('name') ?? '')
      .filter(name => name !== ''),
  ]);

/** Resolves a valid same-origin path through a 200 rewrite to the served asset path it lands on. */
const resolveServedTargetPath = (encodedPath: string, builtSite: BuiltSite): string => {
  const decoded = decodePath(encodedPath);
  const rule = builtSite.redirects.find(
    ({ matcher }) => matcher.test(encodedPath) || matcher.test(decoded),
  );
  if (
    rule?.status === 200 &&
    isRelativePath(rule.destination) &&
    !PLACEHOLDER.test(rule.destination)
  ) {
    const rewrittenUrl = URL.parse(rule.destination, builtSite.site);
    if (rewrittenUrl !== null) return decodePath(rewrittenUrl.pathname);
  }
  return decoded;
};

/** Strips any browser text-fragment directive (`:~:text=...`) and decodes the element id. */
const extractFragmentId = (hash: string): string => {
  const withoutHash = hash.startsWith('#') ? hash.slice(1) : hash;
  const elementPart = withoutHash.split(':~:')[0] ?? '';
  return decodePath(elementPart);
};

/**
 * Every same-origin `<a href>` (including `#fragment` targets) and `og:image` on the built pages
 * that would not answer 200: a missing page, a missing `#id`, a wrong trailing slash, a raw
 * `.html` path, or a path `_redirects` redirects. Anchors marked `data-link-check="ignore"`
 * (such as interactive tutorial props) are skipped explicitly.
 */
export const findLinkProblems = (
  builtSite: BuiltSite & { pages: readonly BuiltPage[] },
): string[] => {
  const { site, files, pages } = builtSite;
  const origin = new URL(site).origin;
  const servedPaths = toServedPaths(files);
  const assetPaths = new Set(
    files
      .filter(file => !file.endsWith('.html') && !CONFIG_FILES.has(file))
      .map(file => `/${file}`),
  );
  const fragmentTargetsByFile = new Map(
    pages.map(({ file, root }) => [file, collectFragmentTargets(root)]),
  );
  const fragmentTargetsByServedPath = new Map(
    pages.map(({ file }) => [
      toServedPath(file),
      fragmentTargetsByFile.get(file) ?? new Set<string>(),
    ]),
  );

  return pages.flatMap(({ file, root }) => {
    const pageUrl = new URL(toServedPath(file), site);
    const baseHref = root.querySelector('base[href]')?.getAttribute('href');
    const resolvedBaseUrl = baseHref === undefined ? null : URL.parse(baseHref, pageUrl);
    const baseUrl = resolvedBaseUrl ?? pageUrl;
    const hasDifferentBaseDocument =
      resolvedBaseUrl !== null &&
      (resolvedBaseUrl.origin !== pageUrl.origin || resolvedBaseUrl.pathname !== pageUrl.pathname);

    const linkProblems = root.querySelectorAll('a[href]').flatMap(anchor => {
      if (anchor.getAttribute('data-link-check') === 'ignore') return [];
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (href === '' || href === '#' || NON_NAVIGABLE_HREF.test(href)) return [];
      if (href.startsWith('#') && !hasDifferentBaseDocument) {
        const fragment = extractFragmentId(href);
        if (fragment === '' || fragment.toLowerCase() === 'top') return [];
        const ownTargets = fragmentTargetsByFile.get(file);
        return ownTargets !== undefined && !ownTargets.has(fragment)
          ? [`${file} links to ${href}, whose fragment #${fragment} is not an id on this page`]
          : [];
      }
      // The 404 page is shown at any URL: a query stays on it, a relative path lands anywhere.
      if (file === '404.html' && !href.startsWith('/') && !HAS_SCHEME.test(href)) {
        return href.startsWith('?')
          ? []
          : [`${file} links to ${href}, relative to whatever URL it is shown at; start it with /`];
      }
      const url = URL.parse(href, baseUrl);
      if (url === null) return [`${file} links to ${href}, which is not a URL`];
      if (url.origin !== origin) return [];
      const miss = findMiss(url.pathname, builtSite, servedPaths);
      if (miss !== undefined) return [`${file} links to ${href}, which ${miss}`];
      if (url.hash.length > 1) {
        const fragment = extractFragmentId(url.hash);
        if (fragment !== '' && fragment.toLowerCase() !== 'top') {
          const targetPath = resolveServedTargetPath(url.pathname, builtSite);
          const targetIds = fragmentTargetsByServedPath.get(targetPath);
          if (targetIds !== undefined && !targetIds.has(fragment)) {
            return [
              `${file} links to ${href}, whose fragment #${fragment} is not an id on ${targetPath}`,
            ];
          }
        }
      }
      return [];
    });
    const ogImageProblems = (
      root.querySelector('head')?.querySelectorAll('meta[property="og:image"]') ?? []
    ).flatMap(meta => {
      const content = meta.getAttribute('content') ?? '';
      const url = URL.parse(content, pageUrl);
      if (url?.origin !== origin) return [];
      const pathname = decodePath(url.pathname);
      if (
        assetPaths.has(pathname) ||
        builtSite.servedElsewhere.some(pattern => claims(pattern, pathname))
      ) {
        return [];
      }
      return [`${file} has og:image ${JSON.stringify(content)}, which is no file in the build`];
    });
    // A page often repeats a link (header, body, footer): name each broken one once.
    return [...new Set([...linkProblems, ...ogImageProblems])];
  });
};

const readLocs = async (file: URL): Promise<string[]> =>
  parse(await readFile(file, 'utf8'))
    .querySelectorAll('loc')
    .map(loc => loc.textContent.trim());

/** Every page URL in the `@astrojs/sitemap` output under `dir`. */
export const readSitemapUrls = async (dir: URL): Promise<string[]> => {
  const index = new URL('sitemap-index.xml', dir);
  if (!existsSync(index)) {
    throw new Error(
      `@internal/marketing: no sitemap-index.xml in ${fileURLToPath(dir)}; list sitemap() before marketing() in integrations`,
    );
  }
  const sitemaps = await readLocs(index);
  const urls = await Promise.all(
    sitemaps.map(sitemap => readLocs(new URL(`.${new URL(sitemap).pathname}`, dir))),
  );
  return urls.flat();
};

/** Default `@astrojs/sitemap` filter: excludes XML feeds (e.g. `/blog/rss.xml`) and `/404`. */
export const isSitemapPage = (page: string): boolean => {
  const { pathname } = new URL(page);
  return !pathname.endsWith('.xml') && pathname !== '/404';
};

/**
 * The marketing stack's Astro integration: requires the one URL shape the Layout's canonical
 * assumes (`site`, `build.format: 'file'`, `trailingSlash: 'never'`), and fails the build when a
 * page's head, the sitemap, `_redirects` or a same-origin link is wrong. List it after
 * `sitemap()`, whose output it reads. `servedElsewhere` names the paths something other than this
 * build answers on its origin (the app's `/signin`, a Worker's `/api/*`), so links to them pass.
 */
export const marketing = ({
  servedElsewhere = [],
}: {
  servedElsewhere?: readonly string[];
} = {}): AstroIntegration => {
  const malformed = servedElsewhere.filter(pattern => !SERVED_ELSEWHERE_PATTERN.test(pattern));
  if (malformed.length > 0) {
    throw new Error(
      `@internal/marketing: servedElsewhere takes "/path" or "/prefix/*", not ${quoted(malformed)}`,
    );
  }
  // Set by astro:config:done, read by astro:build:done.
  let site: string | undefined;
  return {
    name: '@internal/marketing',
    hooks: {
      'astro:config:done': ({ config }) => {
        if (
          config.site === undefined ||
          config.build.format !== 'file' ||
          config.trailingSlash !== 'never'
        ) {
          throw new Error(
            "@internal/marketing: astro.config needs `site`, `build: { format: 'file' }` and `trailingSlash: 'never'`",
          );
        }
        site = config.site;
      },
      'astro:build:done': async ({ dir, assets, logger }) => {
        if (site === undefined) {
          throw new Error('@internal/marketing: astro:config:done never ran');
        }
        const outDir = fileURLToPath(dir);
        const pages = await Promise.all(
          [...assets.values()]
            .flat()
            .filter(file => file.pathname.endsWith('.html'))
            .map(async file => ({
              file: relative(outDir, fileURLToPath(file)).replaceAll('\\', '/'),
              root: parse(await readFile(file, 'utf8')),
            })),
        );
        // Astro's `assets` lists only its routes' output, not `public/` files such as `/og.png`.
        const files = (await readdir(outDir, { recursive: true, withFileTypes: true }))
          .filter(entry => entry.isFile())
          .map(entry => relative(outDir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
        const redirectsFile = new URL('_redirects', dir);
        const builtSite = {
          site,
          files,
          redirects: existsSync(redirectsFile)
            ? parseRedirects(await readFile(redirectsFile, 'utf8'))
            : [],
          servedElsewhere,
        };
        const problems = [
          ...findHeadProblems({ site, pages, sitemapUrls: await readSitemapUrls(dir) }),
          ...findHreflangProblems({ site, pages }),
          ...findRedirectProblems(builtSite),
          ...findLinkProblems({ ...builtSite, pages }),
        ];
        if (problems.length > 0) {
          throw new Error(
            `@internal/marketing: broken pages\n${problems.map(problem => `  - ${problem}`).join('\n')}`,
          );
        }
        logger.info(
          `${pages.length} pages: heads match their served URLs and the sitemap, and every same-origin link answers 200`,
        );
      },
    },
  };
};
