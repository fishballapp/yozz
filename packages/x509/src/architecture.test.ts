import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ValidationFailure } from './index.ts';

type AssertNotNever<T> = [T] extends [never] ? never : true;
const _x509FailureExtracts: readonly true[] = [
  true as AssertNotNever<Extract<ValidationFailure, { readonly code: 'certificate-expired' }>>,
  true as AssertNotNever<Extract<ValidationFailure, { readonly code: 'malformed-certificate' }>>,
  true as AssertNotNever<Extract<ValidationFailure, { readonly code: 'name-mismatch' }>>,
  true as AssertNotNever<Extract<ValidationFailure, { readonly code: 'rejected-by-policy' }>>,
];
void _x509FailureExtracts;

/**
 * The package rules, checked rather than remembered. This library is MIT and published on its own,
 * so it may not reach the AGPL app code around it, and it sits below every other `@yozz.app` library.
 */
const SRC = import.meta.dirname;
const PACKAGE = dirname(SRC);

const SPECIFIERS = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"]+)\1/g;
const specifiersIn = (source: string): string[] =>
  [...source.matchAll(SPECIFIERS)].map(([, , specifier = '']) => specifier);

/** Skips dependencies, build output and the downloaded suites (`.limbo/`). */
const typescriptFilesIn = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || ['node_modules', 'dist'].includes(entry.name)) return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return typescriptFilesIn(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });

type Import = { readonly file: string; readonly specifier: string };
const importsOf = (files: readonly string[]): Import[] =>
  files.flatMap(file =>
    specifiersIn(readFileSync(file, 'utf8')).map(specifier => ({ file, specifier })),
  );
const isRelative = ({ specifier }: Import): boolean => specifier.startsWith('.');
const describeImport = ({ file, specifier }: Import): string =>
  `${relative(PACKAGE, file)} -> ${specifier}`;

const packageImports = importsOf(typescriptFilesIn(PACKAGE));
const sourceFiles = typescriptFilesIn(SRC);
const shippedImports = importsOf(sourceFiles.filter(file => !file.endsWith('.test.ts')));

describe('the import scanner', () => {
  it('reads imports and re-exports in either quote, and nothing that only looks like one', () => {
    const source = `
      import { a } from './a.ts';
      import type { B } from "./b.ts";
      import './c.ts';
      export { d } from "./d.ts";
      export * from './e.ts';
      const f = await import('./f.ts');
      import {
        g,
      } from './g.ts';
      Temporal.Instant.from('2026-01-01T00:00:00Z');
    `;
    expect(specifiersIn(source)).toEqual([
      './a.ts',
      './b.ts',
      './c.ts',
      './d.ts',
      './e.ts',
      './f.ts',
      './g.ts',
    ]);
  });
});

describe('src/', () => {
  it('has no import cycles', () => {
    const importsByFile = new Map(
      sourceFiles.map(file => [
        file,
        importsOf([file])
          .filter(isRelative)
          .map(({ specifier }) => join(dirname(file), specifier)),
      ]),
    );
    const cycles = new Set<string>();
    const walked = new Set<string>();
    const visit = (file: string, path: readonly string[]): void => {
      const firstVisit = path.indexOf(file);
      if (firstVisit !== -1) {
        const cycle = [...path.slice(firstVisit), file];
        cycles.add(cycle.map(member => relative(SRC, member)).join(' -> '));
        return;
      }
      if (walked.has(file)) return;
      for (const imported of importsByFile.get(file) ?? []) visit(imported, [...path, file]);
      walked.add(file);
    };
    for (const file of sourceFiles) visit(file, []);
    expect([...cycles]).toEqual([]);
  });

  it('ships with no runtime dependency, @yozz.app/tls, imap and smtp above all', () => {
    expect(shippedImports.length).toBeGreaterThan(0);
    expect(shippedImports.filter(each => !isRelative(each)).map(describeImport)).toEqual([]);
  });
});

describe('the package', () => {
  it('never imports the app code around it, its tests and harness included', () => {
    const APP_CODE = /^(?:@yozz\.app\/(?:vault|mail)|@internal\/|internal\/|apps\/)/;
    expect(
      packageImports.filter(({ specifier }) => APP_CODE.test(specifier)).map(describeImport),
    ).toEqual([]);
  });

  it('never reaches out of its own directory by path', () => {
    const escapes = packageImports
      .filter(isRelative)
      .filter(({ file, specifier }) =>
        relative(PACKAGE, join(dirname(file), specifier)).startsWith('..'),
      );
    expect(escapes.map(describeImport)).toEqual([]);
  });
});
