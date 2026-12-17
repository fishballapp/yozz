import { globSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ImapFailure, ImapResponseCode } from './index.ts';

type AssertNotNever<T> = [T] extends [never] ? never : true;
const _imapFailureExtracts: readonly true[] = [
  true as AssertNotNever<Extract<ImapFailure, { readonly kind: 'no' }>>,
  true as AssertNotNever<Extract<ImapFailure, { readonly kind: 'bad' }>>,
  true as AssertNotNever<Extract<ImapFailure, { readonly kind: 'bye' }>>,
  true as AssertNotNever<Extract<ImapFailure, { readonly kind: 'protocol' }>>,
  true as AssertNotNever<Extract<ImapFailure, { readonly kind: 'unsupported' }>>,
  true as AssertNotNever<Extract<ImapResponseCode, { readonly kind: 'uidValidity' }>>,
  true as AssertNotNever<Extract<ImapResponseCode, { readonly kind: 'uidNext' }>>,
  true as AssertNotNever<Extract<ImapResponseCode, { readonly kind: 'alert' }>>,
];
void _imapFailureExtracts;

/**
 * This package is published by itself, under MIT, and knows nothing of YOZZ. A cycle between its
 * files means that a type or a function is in the wrong one.
 */
const SRC = import.meta.dirname;
const PACKAGE = dirname(SRC);

/** Every way to name another module: `import` and `export … from`, `import '…'` and `import('…')`. */
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"\n]+)\1/g;
/** YOZZ's own code, by package name or by path: the apps, and what they share. */
const YOZZ_ONLY = /^@internal\/|^@yozz\.app\/(?:vault|mail)|(?:^|\/)(?:internal|apps)\//;

const specifiersByFile = new Map(
  globSync('**/*.ts', { cwd: SRC }).map(file => [
    file,
    [...readFileSync(join(SRC, file), 'utf8').matchAll(IMPORT_SPECIFIER)].map(
      ([, , specifier = '']) => specifier,
    ),
  ]),
);

const importsOf = (file: string): readonly string[] =>
  (specifiersByFile.get(file) ?? [])
    .filter(specifier => specifier.startsWith('.'))
    .map(specifier => join(dirname(file), specifier));

describe('package boundaries', () => {
  it('has no import cycles between files', () => {
    const cycles: string[] = [];
    // A file whose every path was walked has given up every cycle through it.
    const walked = new Set<string>();
    const visit = (file: string, path: readonly string[]) => {
      const firstVisit = path.indexOf(file);
      if (firstVisit !== -1) {
        cycles.push([...path.slice(firstVisit), file].join(' -> '));
        return;
      }
      if (walked.has(file)) return;
      for (const imported of importsOf(file)) visit(imported, [...path, file]);
      walked.add(file);
    };
    for (const file of specifiersByFile.keys()) visit(file, []);
    expect(cycles).toEqual([]);
  });

  it('imports nothing of YOZZ, and no file outside the package', () => {
    const leaks = [...specifiersByFile].flatMap(([file, specifiers]) =>
      specifiers
        .filter(specifier => {
          const isOutside =
            specifier.startsWith('.') &&
            relative(PACKAGE, join(SRC, dirname(file), specifier)).startsWith('..');
          return isOutside || YOZZ_ONLY.test(specifier);
        })
        .map(specifier => `${file} -> ${specifier}`),
    );
    expect(leaks).toEqual([]);
  });

  it('ships with no runtime dependency, not even the libraries its harness uses', () => {
    const shippedSpecifiers = [...specifiersByFile]
      .filter(([file]) => !file.endsWith('.test.ts'))
      .flatMap(([file, specifiers]) => specifiers.map(specifier => ({ file, specifier })));
    // Guards the assertion below against a scan that finds nothing.
    expect(shippedSpecifiers.length).toBeGreaterThan(0);
    expect(
      shippedSpecifiers
        .filter(({ specifier }) => !specifier.startsWith('.'))
        .map(({ file, specifier }) => `${file} -> ${specifier}`),
    ).toEqual([]);

    const manifest: object = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'));
    expect(
      ['dependencies', 'peerDependencies', 'optionalDependencies'].filter(
        field => field in manifest,
      ),
    ).toEqual([]);
  });
});
