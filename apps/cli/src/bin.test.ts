import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Logger from 'effect/Logger';
import { afterAll, describe, expect, it } from 'vitest';
import { CliLayer } from './app.ts';

const home = mkdtempSync(join(tmpdir(), 'yozz-bin-'));
afterAll(() => rmSync(home, { recursive: true }));

const feedbackDir = new URL('./', import.meta.resolve('@internal/feedback')).href;

/**
 * What the bundler resolves and Node does not: a `?iife` import (`iife-plugin.ts`), and nothing here
 * serves a page; and `@internal/feedback`'s extensionless relative imports, there alone, so one in
 * this CLI still fails here as it should.
 */
const WITHOUT_BUNDLER = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from 'node:module';
const feedbackDir = ${JSON.stringify(feedbackDir)};
registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier.endsWith('?iife')) {
      return { url: 'data:text/javascript,export default ""', shortCircuit: true };
    }
    try {
      return next(specifier, context);
    } catch (error) {
      const isFeedbackPackage = context.parentURL?.startsWith(feedbackDir) === true;
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.') || !isFeedbackPackage) {
        throw error;
      }
      return next(\`\${specifier}.ts\`, context);
    }
  },
});
`)}`;

/** The real bin, as a shell runs it, with no credentials. */
const yozz = (...args: string[]) =>
  spawnSync(
    process.execPath,
    ['--import', WITHOUT_BUNDLER, join(import.meta.dirname, 'bin.ts'), ...args],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, XDG_CONFIG_HOME: home, XDG_STATE_HOME: home },
    },
  );

describe('the bin', () => {
  it.each([
    [['whoami'], 'NotLoggedIn'],
    [['read'], 'UsageError'],
    [['--bogus'], 'UsageError'],
  ])('yozz %j fails as one JSON line on stderr, nothing on stdout, and exit 1', (args, code) => {
    const { status, stdout, stderr } = yozz(...args);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    const lines = stderr.trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ error: { code } });
  });

  it('logs to stderr, so nothing but the result reaches stdout', () => {
    expect(Effect.runSync(Effect.provide(Effect.service(Logger.LogToStderr), CliLayer))).toBe(true);
  });
});
