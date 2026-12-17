import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const IMPORT_SPECIFIER =
  /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;

const sourceFiles = (): string[] =>
  fs
    .readdirSync(SRC_DIR)
    .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map(name => path.join(SRC_DIR, name));

const specifiersOf = (file: string): string[] => {
  const source = fs.readFileSync(file, 'utf8');
  return [...source.matchAll(IMPORT_SPECIFIER)].map(match => match[1] ?? '');
};

describe('vault-contract architecture', () => {
  it('has no import cycles and resolves every relative import', () => {
    const graph = new Map<string, string[]>();
    for (const file of sourceFiles()) {
      const edges: string[] = [];
      for (const specifier of specifiersOf(file)) {
        if (!specifier.startsWith('.')) continue;
        const resolved = path.resolve(path.dirname(file), specifier);
        expect(fs.existsSync(resolved), `unresolved import ${specifier} in ${file}`).toBe(true);
        edges.push(resolved);
      }
      graph.set(file, edges);
    }

    const state = new Map<string, 'visiting' | 'visited'>();
    const visit = (node: string, stack: string[]) => {
      state.set(node, 'visiting');
      for (const next of graph.get(node) ?? []) {
        if (state.get(next) === 'visiting') {
          throw new Error(`Import cycle: ${[...stack, next].join(' -> ')}`);
        }
        if (!state.has(next)) visit(next, [...stack, next]);
      }
      state.set(node, 'visited');
    };
    for (const file of graph.keys()) {
      if (!state.has(file)) visit(file, [file]);
    }
  });

  it('keeps constants.ts free of zod and runtime dependencies', () => {
    const constantsFile = path.join(SRC_DIR, 'constants.ts');
    expect(specifiersOf(constantsFile)).toEqual([]);
  });

  it('depends only on zod (no internal or workspace imports)', () => {
    for (const file of sourceFiles()) {
      for (const specifier of specifiersOf(file)) {
        if (specifier.startsWith('.')) continue;
        expect(specifier, `unexpected dependency ${specifier} in ${file}`).toBe('zod');
      }
    }
  });
});
