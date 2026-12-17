import { expect, it } from 'vitest';

const sources = import.meta.glob<string>(['../src/**/*.ts', '!../src/**/*.test.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

// This suite runs inside real workerd with `cloudflare.config.ts` (`compatibilityDate >= 2026-12-01`).
// Assert that the Worker runtime exposes native Temporal (not a JS polyfill).
it('exposes native Temporal in workerd', () => {
  expect(typeof globalThis.Temporal).toBe('object');
  expect(Function.prototype.toString.call(Temporal.Instant)).toContain('[native code]');
  expect(Temporal.Instant.fromEpochMilliseconds(0).toString()).toBe('1970-01-01T00:00:00Z');
  expect(typeof Date.prototype.toTemporalInstant).toBe('function');
});

// Worker code reads the clock through `Date.now()` rather than `Temporal.Now`.
it('never reads the clock through Temporal.Now', () => {
  const withoutComments = (source: string): string =>
    source.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/\/\/.*$/gm, '');
  const offenders = Object.entries(sources)
    .filter(([, source]) => withoutComments(source).includes('Temporal.Now'))
    .map(([file]) => file);
  expect(Object.keys(sources).length).toBeGreaterThan(10);
  expect(offenders).toEqual([]);
});
