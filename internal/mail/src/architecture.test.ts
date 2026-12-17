import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = import.meta.dirname;
const PACKAGE_ROOT = join(SRC, '..');

type SubpathImports = Record<string, string | Record<string, string>>;
const subpathImports: SubpathImports =
  JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).imports ?? {};

const resolveSubpathTargets = (specifier: string): readonly string[] => {
  const entry = subpathImports[specifier];
  if (entry === undefined) return [];
  const targets = typeof entry === 'string' ? [entry] : Object.values(entry);
  return targets.map(target => join(PACKAGE_ROOT, target));
};

type Import = { readonly specifier: string; readonly isDynamic: boolean };

const stripComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');

/** `import … from`, `export … from`, a bare `import` and `import()`, in quotes or backticks. */
const IMPORT = /(?:\bfrom\s*|\bimport\s*(\()?\s*)(['"`])([^'"`\n]+)\2/g;
const importsIn = (source: string): readonly Import[] =>
  [...stripComments(source).matchAll(IMPORT)].map(([, openingParenthesis, , specifier = '']) => ({
    specifier,
    isDynamic: openingParenthesis !== undefined,
  }));

const sourceFiles = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter(path => path.endsWith('.ts'))
  .map(path => join(SRC, path));
const nameOf = (file: string) => relative(SRC, file).split(sep).join('/');
const isProduction = (file: string) =>
  !file.endsWith('.test.ts') && !nameOf(file).startsWith('testing/');

const importsByFile = new Map(
  sourceFiles.map(file => [file, importsIn(readFileSync(file, 'utf8'))]),
);
const localImportsOf = (file: string): readonly string[] =>
  (importsByFile.get(file) ?? []).flatMap(({ specifier }) => {
    if (specifier.startsWith('.')) return [join(dirname(file), specifier)];
    if (specifier.startsWith('#')) return resolveSubpathTargets(specifier);
    return [];
  });

/** Every import a production file of `layer` makes into one of `forbidden`, however many files away. */
const leaksFrom = (layer: string, forbidden: readonly string[]): readonly string[] => {
  const pathsOut = (file: string, path: readonly string[], visited: Set<string>): string[] => {
    if (visited.has(file)) return [];
    visited.add(file);
    return localImportsOf(file).flatMap(target => {
      const pathToTarget = [...path, nameOf(target)];
      return forbidden.some(other => nameOf(target).startsWith(`${other}/`))
        ? [pathToTarget.join(' -> ')]
        : pathsOut(target, pathToTarget, visited);
    });
  };
  return sourceFiles
    .filter(file => isProduction(file) && nameOf(file).startsWith(`${layer}/`))
    .flatMap(file => pathsOut(file, [nameOf(file)], new Set()));
};

describe('@yozz.app/mail architecture', () => {
  // Not relative paths: this file is read with the rest, and they would count as its own imports.
  it('reads every form of import', () => {
    const source = [
      `import { a } from 'example/a';`,
      `import type { b } from "example/b";`,
      `export {\n  c,\n} from 'example/c';`,
      `export * from "example/d";`,
      `import 'example/e';`,
      `await import('example/f');`,
      `await import(/* @vite-ignore */ 'example/g');`,
      'await import(`example/h`);',
    ].join('\n');
    expect(importsIn(source)).toEqual([
      { specifier: 'example/a', isDynamic: false },
      { specifier: 'example/b', isDynamic: false },
      { specifier: 'example/c', isDynamic: false },
      { specifier: 'example/d', isDynamic: false },
      { specifier: 'example/e', isDynamic: false },
      { specifier: 'example/f', isDynamic: true },
      { specifier: 'example/g', isDynamic: true },
      { specifier: 'example/h', isDynamic: true },
    ]);
  });

  // A path none of the rules below can follow would pass them all.
  it('resolves every relative and #subpath import to a file of this package', () => {
    const unresolved = sourceFiles.flatMap(file => [
      ...(importsByFile.get(file) ?? [])
        .filter(
          ({ specifier }) =>
            specifier.startsWith('#') && resolveSubpathTargets(specifier).length === 0,
        )
        .map(({ specifier }) => `${nameOf(file)} -> ${specifier}`),
      ...localImportsOf(file)
        .filter(target => !importsByFile.has(target))
        .map(target => `${nameOf(file)} -> ${nameOf(target)}`),
    ]);
    expect(unresolved).toEqual([]);
  });

  it('has no import cycles', () => {
    const cycles = new Set<string>();
    const finished = new Set<string>();
    const visit = (file: string, path: readonly string[]) => {
      const cycleStart = path.indexOf(file);
      if (cycleStart !== -1) {
        cycles.add([...path.slice(cycleStart), file].map(nameOf).join(' -> '));
        return;
      }
      if (finished.has(file)) return;
      for (const target of localImportsOf(file)) visit(target, [...path, file]);
      finished.add(file);
    };
    for (const file of sourceFiles) visit(file, []);
    expect([...cycles]).toEqual([]);
  });

  // One way: compose/ -> threads/ -> message/. The vault stores records without knowing what they
  // are, and what reads every feature's records, such as `collect-files.ts`, sits above them all.
  it.each([
    { layer: 'message', forbidden: ['threads', 'compose', 'addresses', 'vault'] },
    { layer: 'threads', forbidden: ['compose'] },
    { layer: 'addresses', forbidden: ['threads', 'compose'] },
    { layer: 'vault', forbidden: ['threads', 'compose', 'addresses', 'message'] },
  ])('keeps $layer/ free of $forbidden', ({ layer, forbidden }) => {
    expect(sourceFiles.some(file => nameOf(file).startsWith(`${layer}/`))).toBe(true);
    expect(leaksFrom(layer, forbidden)).toEqual([]);
  });

  // DOMPurify needs a DOM, and every CLI command would pay to load it.
  it('imports dompurify statically from threads/html.ts alone', () => {
    const importers = sourceFiles
      .filter(file =>
        (importsByFile.get(file) ?? []).some(
          ({ specifier, isDynamic }) => specifier === 'dompurify' && !isDynamic,
        ),
      )
      .map(nameOf);
    expect(importers).toEqual(['threads/html.ts']);
  });

  // Web bundles resolve `#html-tree` to native `DOMParser`, so `parse5` stays Node-only.
  it('imports parse5 from threads/html-tree.node.ts alone', () => {
    const importers = sourceFiles
      .filter(file =>
        (importsByFile.get(file) ?? []).some(({ specifier }) => specifier === 'parse5'),
      )
      .map(nameOf);
    expect(importers).toEqual(['threads/html-tree.node.ts']);
  });
});
