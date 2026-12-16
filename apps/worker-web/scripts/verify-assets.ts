#!/usr/bin/env node
/**
 * Checks the app's build (../web/dist), which cloudflare.config.ts serves as it is, before a deploy. It
 * refuses a page that would run a script the origin did not ship (an inline one, which the CSP in
 * apps/web/public/_headers blocks, or one from another host), and a script nothing loads: a file
 * on the origin that nothing runs says something untrue to a reader checking the build.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
if (!existsSync(path.join(dist, 'index.html'))) {
  throw new Error(
    '@yozz.app/web is not built (no ../web/dist/index.html). Run `pnpm -F @yozz.app/web build`.',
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

const inlineScripts = pages.flatMap(({ file, text }) =>
  [...text.matchAll(/<script\b([^>]*)>/gi)]
    .filter(([, attributes = '']) => !/\ssrc\s*=/i.test(attributes))
    .map(([tag]) => `${file}: an inline script, which the CSP blocks: ${tag}`),
);

const foreignScripts = pages.flatMap(({ file, text }) =>
  [...text.matchAll(/<script\b[^>]*\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)]
    .map(([, doubleQuoted, singleQuoted]) => doubleQuoted ?? singleQuoted ?? '')
    .filter(src => !src.startsWith('/') || src.startsWith('//'))
    .map(src => `${file}: a script from another host, which the CSP blocks: ${src}`),
);

const unusedScripts = files
  .filter(({ file }) => file.endsWith('.js'))
  .filter(({ file }) =>
    files.every(other => other.file === file || !other.text.includes(path.basename(file))),
  )
  .map(({ file }) => `${file}: a script nothing loads`);

const failures = [...inlineScripts, ...foreignScripts, ...unusedScripts];
if (failures.length > 0) throw new Error(`The app's build:\n${failures.join('\n')}`);
console.log(`Verified ${files.length} files in ../web/dist.`);
