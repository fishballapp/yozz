import { describe, expect, it } from 'vitest';

/** The tests run inside workerd, which has no source tree to read, so Vite inlines the files. */
const sources = new Map(
  Object.entries(
    import.meta.glob<string>(['./**/*.ts', '!./**/*.test.ts'], {
      query: '?raw',
      import: 'default',
      eager: true,
    }),
  ),
);

const RELAY_ROUTE = './routes/relay.ts';

/** `import … from`, `export … from`, a bare `import '…'` and `import('…')`, in either quote. */
const IMPORT_SPECIFIER =
  /(?:^(?:import|export)\b[^;'"]*?\bfrom\s*|^import\s*|\bimport\s*\(\s*)(?<quote>['"])(?<specifier>[^'"]+)\k<quote>/gm;

const specifiersOf = (source: string): string[] =>
  Array.from(source.matchAll(IMPORT_SPECIFIER), ({ groups }) => groups?.specifier ?? '');

const resolveRelative = (importer: string, specifier: string): string =>
  `.${new URL(specifier, new URL(importer, 'file:///')).pathname}`;

const importsByFile = new Map(
  Array.from(sources, ([file, source]) => [
    file,
    specifiersOf(source)
      .filter(specifier => specifier.startsWith('.'))
      .map(specifier => resolveRelative(file, specifier)),
  ]),
);

const findCycles = (graph: ReadonlyMap<string, readonly string[]>): string[] => {
  const cycles = new Set<string>();
  // A file whose every path was walked has given up every cycle through it.
  const walkedFiles = new Set<string>();
  const visit = (file: string, path: readonly string[]) => {
    const cycleStart = path.indexOf(file);
    if (cycleStart !== -1) {
      cycles.add([...path.slice(cycleStart), file].join(' -> '));
      return;
    }
    if (walkedFiles.has(file)) return;
    for (const imported of graph.get(file) ?? []) visit(imported, [...path, file]);
    walkedFiles.add(file);
  };
  for (const file of graph.keys()) visit(file, []);
  return [...cycles];
};

/** Everything `file` reaches through imports, itself included. */
const reachableFrom = (file: string): Set<string> => {
  const reached = new Set([file]);
  for (const reachedFile of reached) {
    for (const imported of importsByFile.get(reachedFile) ?? []) reached.add(imported);
  }
  return reached;
};

/** Comments start their line here, so a `/*` inside a route's path is left alone. */
const withoutComments = (source: string): string =>
  source.replaceAll(/^\s*\/\*[\s\S]*?\*\//gm, '').replaceAll(/(?:^|\s)\/\/.*$/gm, '');

describe('the import graph', () => {
  it('reads every way a file imports another', () => {
    const source = [
      "import './side-effect.ts';",
      'import { one } from "./double.ts";',
      "import {\n  type Two,\n  three,\n} from './multi-line.ts';",
      "export * from './star.ts';",
      'export { four } from "./named.ts";',
      "const five = await import('./dynamic.ts');",
      "const six = 'not an import from';",
    ].join('\n');

    expect(specifiersOf(source)).toEqual([
      './side-effect.ts',
      './double.ts',
      './multi-line.ts',
      './star.ts',
      './named.ts',
      './dynamic.ts',
    ]);
  });

  it('resolves every relative import to a file of src/', () => {
    const unresolved = [...importsByFile].flatMap(([file, imports]) =>
      imports.filter(imported => !sources.has(imported)).map(imported => `${file} -> ${imported}`),
    );
    expect(importsByFile.get(RELAY_ROUTE)).toContain('./relay/pipe.ts');
    expect(unresolved).toEqual([]);
  });

  it('finds a cycle where there is one', () => {
    const graph = new Map([
      ['a', ['b']],
      ['b', ['c']],
      ['c', ['b']],
    ]);
    expect(findCycles(graph)).toEqual(['b -> c -> b']);
  });

  it('has no cycles', () => {
    expect(findCycles(importsByFile)).toEqual([]);
  });

  it('keeps db/ below the HTTP layer, through any file it imports', () => {
    const HTTP_LAYER = /^\.\/(?:routes\/|http\.ts$|http-auth\.ts$|http-middleware\.ts$)/;
    const dbFiles = [...sources.keys()].filter(file => file.startsWith('./db/'));
    const leaks = dbFiles.flatMap(file =>
      [...reachableFrom(file)]
        .filter(reached => HTTP_LAYER.test(reached))
        .map(reached => `${file} -> ${reached}`),
    );
    expect(dbFiles).toContain('./db/sql.ts');
    expect(leaks).toEqual([]);
  });
});

/**
 * TLS runs in the browser, and the relay must never be able to read what it carries: `'on'` or
 * `'starttls'` would move TLS, and every password in it, into the Worker. `relay.test.ts` checks the
 * options the route really connects with.
 */
describe('the relay socket', () => {
  const codeByFile = new Map(
    Array.from(sources, ([file, source]) => [file, withoutComments(source)]),
  );

  it('is opened in one place', () => {
    const socketFiles = [...sources]
      .filter(([, source]) => specifiersOf(source).includes('cloudflare:sockets'))
      .map(([file]) => file);
    expect(socketFiles).toEqual([RELAY_ROUTE]);
    expect(codeByFile.get(RELAY_ROUTE)?.match(/\bconnect\(/g)).toHaveLength(1);
  });

  it("only ever sets secureTransport: 'off'", () => {
    const settings = [...codeByFile].flatMap(([file, code]) =>
      Array.from(
        code.matchAll(/\bsecureTransport\b(?:['"\]]*\s*:\s*[^,}\n]+)?/g),
        ([setting]) => `${file} ${setting.trim()}`,
      ),
    );
    expect(settings).toEqual([`${RELAY_ROUTE} secureTransport: 'off'`]);
  });

  it('is never upgraded to TLS', () => {
    const upgraders = [...codeByFile]
      .filter(([, code]) => /\bstartTls\b/i.test(code))
      .map(([file]) => file);
    expect(upgraders).toEqual([]);
  });
});
