#!/usr/bin/env node
/**
 * Checks the site's build (../web-marketing/dist), which cloudflare.config.ts serves as it is, before a
 * deploy. Its CSP (../web-marketing/public/_headers) runs only the site's own files, and gives
 * PostHog's host only to the counted pages: the landing page, the blog and the comparison pages
 * (DECISIONS.md, "The policies at /privacy and /terms carry no analytics"). So it refuses:
 *
 * - an inline script, which would silently never run (JSON-LD is data, which no CSP governs);
 * - a script from another host, which the CSP blocks;
 * - code that would fetch a script and run it: a <script> element made at runtime, or PostHog's
 *   remote loader registering itself. The bundled posthog-js has neither, and this notices if an
 *   import or a version bump brings one back;
 * - a script on any page but the counted ones;
 * - a script nothing loads, which says something untrue to a reader checking the build.
 *
 * It also needs the files the assets layer reads: 404.html, _headers and _redirects.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web-marketing/dist');

const missing = ['index.html', '404.html', '_headers', '_redirects'].filter(
  file => !existsSync(path.join(dist, file)),
);
if (missing.length > 0) {
  throw new Error(
    `../web-marketing/dist has no ${missing.join(', ')}. Run \`pnpm -F @yozz.app/web-marketing build\`.`,
  );
}

const files = readdirSync(dist, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry =>
    path.relative(dist, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'),
  )
  .map(file => ({
    file,
    text: /\.(html|js)$/.test(file) ? readFileSync(path.join(dist, file), 'utf8') : '',
  }));
const pages = files.filter(({ file }) => file.endsWith('.html'));
const scripts = files.filter(({ file }) => file.endsWith('.js'));

const isCountedPage = (file: string): boolean =>
  file === 'index.html' ||
  file === 'blog.html' ||
  file.startsWith('blog/') ||
  file.startsWith('vs/');

const isJsonLd = (attributes: string): boolean =>
  /\stype=(?:"application\/ld\+json"|'application\/ld\+json')/i.test(attributes);

/** Each <script> tag a page carries, JSON-LD aside. */
const scriptTagsIn = (html: string) =>
  [...html.matchAll(/<script\b([^>]*)>/gi)]
    .map(([tag, attributes = '']) => ({ tag, attributes }))
    .filter(({ attributes }) => !isJsonLd(attributes));

const inlineScripts = pages.flatMap(({ file, text }) =>
  scriptTagsIn(text)
    .filter(({ attributes }) => !/\ssrc\s*=/i.test(attributes))
    .map(({ tag }) => `${file}: an inline script, which the CSP blocks: ${tag}`),
);

const foreignScripts = pages.flatMap(({ file, text }) =>
  [...text.matchAll(/<script\b[^>]*\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map(([, doubleQuoted, singleQuoted]) => doubleQuoted ?? singleQuoted ?? '')
    .filter(src => !src.startsWith('/') || src.startsWith('//'))
    .map(src => `${file}: a script from another host, which the CSP blocks: ${src}`),
);

const SCRIPT_LOADERS = [
  /createElement\(\s*["'`]script["'`]\s*\)/i,
  /loadExternalDependency\s*=(?!=)/,
];
const scriptLoaders = scripts
  .filter(({ text }) => SCRIPT_LOADERS.some(pattern => pattern.test(text)))
  .map(({ file }) => `${file}: code that loads a script`);

const scriptedPages = pages
  .filter(({ file }) => !isCountedPage(file))
  .filter(({ text }) => scriptTagsIn(text).length > 0)
  .map(({ file }) => `${file}: a script on a page with no analytics`);

const unusedScripts = scripts
  .filter(({ file }) =>
    files.every(other => other.file === file || !other.text.includes(path.basename(file))),
  )
  .map(({ file }) => `${file}: a script nothing loads`);

const failures = [
  ...inlineScripts,
  ...foreignScripts,
  ...scriptLoaders,
  ...scriptedPages,
  ...unusedScripts,
];
if (failures.length > 0) throw new Error(`The site's build:\n${failures.join('\n')}`);
console.log(`Verified ${files.length} files in ../web-marketing/dist.`);
