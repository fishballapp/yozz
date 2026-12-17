import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const IMPORT_SPECIFIER =
  /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;

const ALLOWED_DEPENDENCIES = new Set(['@internal/zk-vault', '@yozz.app/vault-contract/cli-keys']);

describe('vault architecture', () => {
  it('stays a thin namespace adapter over @internal/zk-vault and the narrow cli-keys contract', () => {
    const files = fs
      .readdirSync(SRC_DIR)
      .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map(name => path.join(SRC_DIR, name));

    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(IMPORT_SPECIFIER)) {
        const specifier = match[1] ?? '';
        if (specifier.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), specifier);
          expect(fs.existsSync(resolved), `unresolved import ${specifier} in ${file}`).toBe(true);
          continue;
        }
        expect(
          ALLOWED_DEPENDENCIES.has(specifier),
          `unexpected dependency ${specifier} in ${file}`,
        ).toBe(true);
      }
    }
  });
});
