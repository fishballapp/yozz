import { globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { parseSync } from 'rolldown/utils';
import { describe, expect, it } from 'vitest';

/**
 * Two rules about what imports what, checked rather than remembered: no file in `src/` imports its
 * way back to itself, and a start (`yozz --help` included) loads no mail, MIME or schema library,
 * which is what keeps it fast. A command reaches those through `lazily` (`command.ts`).
 */
const SRC = import.meta.dirname;

/** Workspace packages are source files of ours, so an import of one is followed into it. */
const WORKSPACE_PACKAGE = /^@(?:yozz\.app|internal)\//;

/** What only a running command may load. */
const LAZY_PACKAGE =
  /^(?:@yozz\.app\/(?:imap|smtp|tls|x509)|postal-mime|parse5|dompurify|zod)(?:\/|$)/;

type ModuleImport = Readonly<{
  specifier: string;
  /** `type` is erased before the module runs; `dynamic` waits for its `import()` to be reached. */
  kind: 'static' | 'type' | 'dynamic';
}>;

const importsOf = (file: string): readonly ModuleImport[] => {
  const source = readFileSync(file, 'utf8');
  const { module, errors } = parseSync(file, source);
  const [syntaxError] = errors;
  if (syntaxError !== undefined) throw new Error(`${file}: ${syntaxError.message}`);
  // `import { type A }` still runs the module it names, so only a whole `import type` is erased.
  const kindOf = (statement: { readonly start: number; readonly end: number }) =>
    /^(?:import|export)\s+type\b/.test(source.slice(statement.start, statement.end))
      ? 'type'
      : 'static';
  return [
    ...module.staticImports.map(
      (statement): ModuleImport => ({
        specifier: statement.moduleRequest.value,
        kind: kindOf(statement),
      }),
    ),
    ...module.staticExports.flatMap((statement): readonly ModuleImport[] =>
      statement.entries.flatMap(({ moduleRequest }) =>
        moduleRequest ? [{ specifier: moduleRequest.value, kind: kindOf(statement) }] : [],
      ),
    ),
    ...module.dynamicImports.map(
      ({ moduleRequest }): ModuleImport => ({
        // Its position covers the quotes.
        specifier: source.slice(moduleRequest.start + 1, moduleRequest.end - 1),
        kind: 'dynamic',
      }),
    ),
  ];
};

/** The file an import names, or null for a package from npm or Node, which is not followed. */
const fileOf = (specifier: string, importer: string): string | null => {
  if (specifier.startsWith('.')) return join(dirname(importer), specifier);
  return specifier.startsWith('#') || WORKSPACE_PACKAGE.test(specifier)
    ? createRequire(importer).resolve(specifier)
    : null;
};

/** Every chain of static imports from `entry` that ends in a package only a command may load. */
const lazyPackagesLoadedBy = (entry: string) => {
  const visited = new Set<string>();
  const leaks: string[] = [];
  const visit = (file: string, chain: readonly string[]) => {
    if (visited.has(file)) return;
    visited.add(file);
    if (!file.endsWith('.ts')) return;
    for (const { specifier, kind } of importsOf(file)) {
      if (kind !== 'static') continue;
      const nextChain = [...chain, specifier];
      if (LAZY_PACKAGE.test(specifier)) {
        leaks.push(nextChain.join(' -> '));
        continue;
      }
      const target = fileOf(specifier, file);
      if (target !== null) visit(target, nextChain);
    }
  };
  visit(entry, [relative(SRC, entry)]);
  return { leaks, visited };
};

describe('src/', () => {
  it('has no import cycles between files', () => {
    const files = globSync('**/*.ts', { cwd: SRC }).map(name => join(SRC, name));
    const targetsByFile = new Map(
      files.map(file => [
        file,
        importsOf(file).flatMap(({ specifier }) =>
          specifier.startsWith('.') ? [join(dirname(file), specifier)] : [],
        ),
      ]),
    );

    const cycles = new Set<string>();
    // A file whose every path was walked has given up every cycle through it.
    const walked = new Set<string>();
    const visit = (file: string, path: readonly string[]) => {
      const cycleStart = path.indexOf(file);
      if (cycleStart !== -1) {
        const cycle = [...path.slice(cycleStart), file];
        cycles.add(cycle.map(member => relative(SRC, member)).join(' -> '));
        return;
      }
      if (walked.has(file)) return;
      for (const target of targetsByFile.get(file) ?? []) visit(target, [...path, file]);
      walked.add(file);
    };
    for (const file of files) visit(file, []);
    expect([...cycles]).toEqual([]);
  });
});

describe('a start of the CLI', () => {
  const BIN = join(SRC, 'bin.ts');
  // `bin.ts` answers `--version` before it loads anything, then imports these at once.
  const loadedByBin = importsOf(BIN).flatMap(({ specifier, kind }) => {
    const target = kind === 'dynamic' ? fileOf(specifier, BIN) : null;
    return target === null ? [] : [relative(SRC, target)];
  });

  it.each([
    ...new Set([
      'bin.ts',
      ...loadedByBin,
      'app.ts',
      'command.ts',
      'account/commands.ts',
      'mail/commands.ts',
      'compose/commands.ts',
    ]),
  ])('loads no mail, MIME or schema library from %s', name => {
    expect(lazyPackagesLoadedBy(join(SRC, name)).leaks).toEqual([]);
  });

  it("reads the vault contract's constants without its schemas", () => {
    const constants = createRequire(BIN).resolve('@yozz.app/vault-contract/constants');
    expect(lazyPackagesLoadedBy(join(SRC, 'app.ts')).visited).toContain(constants);
    expect(lazyPackagesLoadedBy(constants).leaks).toEqual([]);
  });

  it('would see a library a command loads, through the workspace packages between them', () => {
    const { leaks } = lazyPackagesLoadedBy(join(SRC, 'account/login.ts'));
    expect(leaks).toContainEqual(expect.stringMatching(/ -> @yozz\.app\/.+ -> zod$/));
  });
});
