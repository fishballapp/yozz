import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The folder rule, checked rather than remembered: `src/` is split by product noun, with `ui/`
 * below every context, `store/` composing their non-React modules, and `app/` + `routes/` on top. A
 * cycle between files always means a module is in the wrong folder. `@yozz.app/mail` is the
 * contexts' shared logic, so its files are in the graph too.
 */
const SRC = import.meta.dirname;
/** `@yozz.app/mail` exports each of its modules by path, so an import of one is followed into it. */
const MAIL_ROOT = join(SRC, '../../../internal/mail');
const MAIL_SRC = join(MAIL_ROOT, 'src');
const MAIL = '@yozz.app/mail/';
const mailSubpathImports: Record<string, string | Record<string, string>> =
  JSON.parse(readFileSync(join(MAIL_ROOT, 'package.json'), 'utf8')).imports ?? {};

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith('.d.ts')
      ? [path]
      : [];
  });

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');

/**
 * Matches Node/Vite conditional-export key order: the first condition in `entry` matching a
 * browser client build (`browser`, `import`, or `default`) wins. Putting `"default"` ahead of
 * `"browser"` therefore selects the Node target here too, rather than hiding a bundle regression.
 */
const resolveBrowserSubpathTarget = (
  entry: string | Record<string, string> | undefined,
): string | undefined => {
  if (typeof entry === 'string') return entry;
  if (entry === undefined) return undefined;
  return Object.entries(entry).find(
    ([condition]) => condition === 'browser' || condition === 'import' || condition === 'default',
  )?.[1];
};

/** Throws on an import it cannot follow: one skipped would leave the graph, and so every rule below. */
const resolveImport = (from: string, spec: string): string => {
  // Vite's `?inline` and the like say how to load the file, not which.
  const path = spec.replace(/\?.*$/, '');
  const base = (() => {
    if (path.startsWith('#') && from.startsWith(MAIL_SRC)) {
      const browserTarget = resolveBrowserSubpathTarget(mailSubpathImports[path]);
      if (browserTarget === undefined) {
        throw new Error(`cannot resolve subpath import '${spec}' from ${from}`);
      }
      return join(MAIL_ROOT, browserTarget);
    }
    return path.startsWith(MAIL)
      ? join(MAIL_SRC, path.slice(MAIL.length))
      : join(dirname(from), path);
  })();
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`]) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  throw new Error(`cannot resolve import '${spec}' from ${from}`);
};

const extractRuntimeImportSpecifiers = (source: string): string[] =>
  [
    ...stripComments(source).matchAll(
      /(?:(?:import|export)\s+(?!type\b)[\w$*{},\s]*?from\s*|\bimport\s*\(?\s*)(['"`])([^'"`\n]+)\1/g,
    ),
  ].map(match => match[2] ?? '');

const files = [...walk(SRC), ...walk(MAIL_SRC)];
const imports = new Map(
  files.map(file => [
    file,
    [
      ...stripComments(readFileSync(file, 'utf8')).matchAll(
        /(?:from\s*|\bimport\s*\(?\s*)(['"`])((?:\.\.?\/|@yozz\.app\/mail\/|#)[^'"`\n]+)\1/g,
      ),
    ].map(match => resolveImport(file, match[2] ?? '')),
  ]),
);

/**
 * What a module needs before it can run: `import type` and `export type` are erased and `import()`
 * is a chunk of its own, so neither is here. A bare specifier stays a package name, except a module
 * of `@yozz.app/mail` or its browser `#subpath` imports.
 */
const staticImportsOf = (file: string): string[] =>
  [
    ...stripComments(readFileSync(file, 'utf8')).matchAll(
      /^(?:(?:import|export)\s+(?!type\b)[\w$*{},\s]*?from\s*|import\s*)(['"`])([^'"`\n]+)\1/gm,
    ),
  ].map(match => {
    const spec = match[2] ?? '';
    return spec.startsWith('.') || spec.startsWith(MAIL) || spec.startsWith('#')
      ? resolveImport(file, spec)
      : spec;
  });

/** Every runtime import (static and dynamic) from `file`, following browser `#subpath` imports. */
const allRuntimeImportsOf = (file: string): string[] =>
  extractRuntimeImportSpecifiers(readFileSync(file, 'utf8')).map(spec =>
    spec.startsWith('.') || spec.startsWith(MAIL) || spec.startsWith('#')
      ? resolveImport(file, spec)
      : spec,
  );

const rel = (file: string) =>
  file.startsWith(MAIL_SRC) ? `${MAIL}${relative(MAIL_SRC, file)}` : relative(SRC, file);
const folderOf = (file: string) => {
  if (file.startsWith(MAIL_SRC)) return 'mail';
  return rel(file).includes('/') ? (rel(file).split('/')[0] ?? '') : 'root';
};

const leaksFrom = (
  fromPredicate: (file: string) => boolean,
  forbiddenTarget: (target: string) => boolean,
): string[] =>
  files
    .filter(fromPredicate)
    .flatMap(file =>
      (imports.get(file) ?? [])
        .filter(forbiddenTarget)
        .map(target => `${rel(file)} -> ${rel(target)}`),
    );

describe('the import graph', () => {
  it('fails on an import it cannot follow', () => {
    const from = join(SRC, 'app.tsx');
    expect(() => resolveImport(from, './no-such-module')).toThrow('./no-such-module');
    expect(() => resolveImport(from, `${MAIL}no/such-module`)).toThrow(`${MAIL}no/such-module`);
  });

  it('respects conditional export key order and sees commented or backtick imports', () => {
    expect(resolveBrowserSubpathTarget({ default: './node.ts', browser: './browser.ts' })).toBe(
      './node.ts',
    );
    expect(resolveBrowserSubpathTarget({ browser: './browser.ts', default: './node.ts' })).toBe(
      './browser.ts',
    );
    expect(
      extractRuntimeImportSpecifiers(
        [
          `import { /* kept */ parse } from 'parse5';`,
          `await import(/* @vite-ignore */ 'parse5/extra');`,
          'await import(`parse5/backtick`);',
        ].join('\n'),
      ),
    ).toEqual(['parse5', 'parse5/extra', 'parse5/backtick']);
  });
});

describe('src/ folder rule', () => {
  it('has no import cycles between files', () => {
    const cycles = new Set<string>();
    // A file whose every path was walked has given up every cycle through it.
    const walked = new Set<string>();
    const visit = (file: string, stack: readonly string[]) => {
      const at = stack.indexOf(file);
      if (at !== -1) {
        cycles.add([...stack.slice(at), file].map(rel).join(' -> '));
        return;
      }
      if (walked.has(file)) return;
      for (const next of imports.get(file) ?? []) visit(next, [...stack, file]);
      walked.add(file);
    };
    for (const file of files) visit(file, []);
    expect([...cycles]).toEqual([]);
  });

  it('keeps ui/ free of every context', () => {
    expect(
      leaksFrom(
        file => folderOf(file) === 'ui',
        target => folderOf(target) !== 'ui',
      ),
    ).toEqual([]);
  });

  it('lets only routes/, app/ and dev/ reach app/ and routes/', () => {
    expect(
      leaksFrom(
        file => !['routes', 'app', 'dev', 'root'].includes(folderOf(file)),
        target => ['routes', 'app'].includes(folderOf(target)),
      ),
    ).toEqual([]);
  });

  it('keeps store/ free of feedback/', () => {
    expect(
      leaksFrom(
        file => folderOf(file) === 'store',
        target => folderOf(target) === 'feedback',
      ),
    ).toEqual([]);
  });

  it('keeps feedback/ free of threads/', () => {
    expect(
      leaksFrom(
        file => folderOf(file) === 'feedback',
        target => folderOf(target) === 'threads',
      ),
    ).toEqual([]);
  });

  it('keeps vault/ free of compose/', () => {
    expect(
      leaksFrom(
        file => folderOf(file) === 'vault',
        target => folderOf(target) === 'compose',
      ),
    ).toEqual([]);
  });

  it('keeps compose/ free of threads/triage', () => {
    const triageFile = join(SRC, 'threads/triage.tsx');
    expect(
      leaksFrom(
        file => folderOf(file) === 'compose',
        target => target === triageFile,
      ),
    ).toEqual([]);
  });
});

describe('the entry chunk', () => {
  // DECISIONS.md, "A reload paints the shell, then the cache, and only then loads the TLS stack".
  // Routes count as reached: their code-splitting is the router plugin's, not a rule of ours.
  // The MIME parser rides with it: it would put tens of kilobytes in front of the first paint.
  it('reaches the TLS stack and the MIME parser only through import()', () => {
    const CONNECTION = join(SRC, 'relay/connection.ts');
    const STACK = /^(@yozz\.app\/(tls|x509|imap|smtp)|postal-mime|parse5)(?:\/.*)?$/;
    const reached = new Map<string, string[]>();
    const visit = (file: string) => {
      if (reached.has(file) || !file.startsWith('/')) return;
      const next = staticImportsOf(file);
      reached.set(file, next);
      for (const target of next) visit(target);
    };
    // `main.tsx` only gates the Temporal polyfill and the reload; the app it imports is what the page loads with.
    visit(join(SRC, 'app.tsx'));
    const named = (file: string) => (file.startsWith('/') ? rel(file) : file);
    const leaks = [...reached]
      .filter(([file]) => file !== CONNECTION)
      .flatMap(([file, targets]) =>
        targets
          .filter(target => target === CONNECTION || STACK.test(target))
          .map(target => `${named(file)} -> ${named(target)}`),
      );
    expect(leaks).toEqual([]);
  });

  // A static import would run before the polyfill in Safari, and every other gate runs where Temporal is native.
  it('imports nothing statically from main.tsx', () => {
    expect(staticImportsOf(join(SRC, 'main.tsx'))).toEqual([]);
  });

  // Browsers already ship a native WHATWG HTML5 parser (`DOMParser`), so `parse5` never ships to web.
  it('never reaches parse5 from any web module, even via import()', () => {
    const reached = new Map<string, string[]>();
    const visit = (file: string) => {
      if (reached.has(file) || !file.startsWith('/')) return;
      const next = allRuntimeImportsOf(file);
      reached.set(file, next);
      for (const target of next) visit(target);
    };
    for (const file of walk(SRC)) visit(file);
    const leaks = [...reached].flatMap(([file, targets]) =>
      targets
        .filter(target => target === 'parse5' || target.startsWith('parse5/'))
        .map(target => `${rel(file)} -> ${target}`),
    );
    expect(leaks).toEqual([]);
  });
});
