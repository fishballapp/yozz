import { expect, it } from 'vitest';

// This suite runs inside real workerd with `cloudflare.config.ts` (`compatibilityDate >= 2026-12-01`).
// Assert that the Worker runtime exposes native Temporal (not a JS polyfill) and a live `Temporal.Now` clock.
it('exposes native Temporal with a live Temporal.Now clock in workerd', () => {
  expect(typeof globalThis.Temporal).toBe('object');
  expect(Function.prototype.toString.call(Temporal.Instant)).toContain('[native code]');
  expect(Temporal.Instant.fromEpochMilliseconds(0).toString()).toBe('1970-01-01T00:00:00Z');
  expect(typeof Date.prototype.toTemporalInstant).toBe('function');
  expect(Math.abs(Temporal.Now.instant().epochMilliseconds - Date.now())).toBeLessThan(5_000);
});
