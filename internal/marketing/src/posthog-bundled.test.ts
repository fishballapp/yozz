import { COOKIE_CONSENT_KEY, setConsent } from '@internal/cookie-consent';
import type { PostHogConfig } from 'posthog-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const posthog = vi.hoisted(() => ({
  init: vi.fn(),
  capture: vi.fn(),
  opt_in_capturing: vi.fn(),
  opt_out_capturing: vi.fn(),
}));
vi.mock('posthog-js/dist/module.slim.no-external', () => ({ default: posthog }));

const { initBundledPostHog, startBundledPostHog } = await import('./posthog-bundled');

const storage = new Map<string, string>();

beforeEach(() => {
  vi.resetAllMocks();
  storage.clear();
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The config `init` was given, after a start under the stored choice. */
const start = (): Partial<PostHogConfig> => {
  initBundledPostHog({ apiKey: 'phc_test', host: 'https://eu.i.posthog.com' });
  const config = posthog.init.mock.calls[0]?.[1];
  if (config === undefined) throw new Error('posthog.init was not called');
  return config;
};

describe('initBundledPostHog', () => {
  it("sets PostHog's cookie on the page's own host, not every sibling host", () => {
    expect(start().cross_subdomain_cookie).toBe(false);
  });

  it('counts cookieless by default and disables external script loading and flags for CSP', () => {
    const config = start();

    expect(config).toMatchObject({
      cookieless_mode: 'on_reject',
      opt_out_capturing_by_default: true,
      disable_external_dependency_loading: true,
      advanced_disable_flags: true,
    });
    expect(config.before_send).toBeUndefined();
  });

  it("drops an earlier Accept's cookie when the visitor rejects", () => {
    storage.set(COOKIE_CONSENT_KEY, 'granted');
    start();
    expect(posthog.opt_in_capturing).toHaveBeenCalledExactlyOnceWith({ captureEventName: false });

    setConsent('denied');

    expect(posthog.opt_out_capturing).toHaveBeenCalledOnce();
  });
});

describe('startBundledPostHog', () => {
  it('skips localhost and 127.0.0.1 so dev visits stay out of analytics', () => {
    for (const hostname of ['localhost', '127.0.0.1']) {
      vi.stubGlobal('location', { hostname });
      startBundledPostHog();
    }
    expect(posthog.init).not.toHaveBeenCalled();
  });

  it('reads api key and host from meta tags and throws when one is missing', () => {
    vi.stubGlobal('location', { hostname: 'example.com' });
    const metaValues: Record<string, string> = {
      'meta[name="posthog-api-key"]': 'phc_live',
      'meta[name="posthog-host"]': 'https://eu.i.posthog.com',
    };
    vi.stubGlobal('document', {
      querySelector: (selector: string) => {
        const content = metaValues[selector];
        return content === undefined ? null : { content };
      },
    });

    startBundledPostHog();
    expect(posthog.init).toHaveBeenCalledWith(
      'phc_live',
      expect.objectContaining({ api_host: 'https://eu.i.posthog.com' }),
    );

    vi.stubGlobal('document', { querySelector: () => null });
    expect(() => startBundledPostHog()).toThrow('PostHogBundled: no <meta name="posthog-api-key">');
  });
});
