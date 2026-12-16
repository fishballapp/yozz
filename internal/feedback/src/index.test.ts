import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildFeedbackWebUrl,
  createIdempotencyKey,
  detectReturnPlatform,
  encodeFeedbackFragment,
  isSafeAllowedOrigin,
  isSafeReturnUrl,
  isValidFeedbackEmail,
  MAX_MESSAGE_LENGTH,
  MAX_NAME_LENGTH,
  normalizeFeedbackName,
  parseFeedbackFragment,
  pickReturnUrl,
  submitFeedback,
} from './index';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('isSafeReturnUrl', () => {
  it('accepts https URLs and custom app schemes', () => {
    expect(isSafeReturnUrl('https://fishball.app')).toBe(true);
    expect(isSafeReturnUrl('https://fishball.dynm.link/taskshuffle')).toBe(true);
    expect(isSafeReturnUrl('taskshuffle://feedback-sent')).toBe(true);
    expect(isSafeReturnUrl('ajtaxi://')).toBe(true);
    expect(isSafeReturnUrl('my.app-1+dev://open')).toBe(true);
  });

  it('rejects dangerous, non-tls, or malformed URLs', () => {
    expect(isSafeReturnUrl('')).toBe(false);
    expect(isSafeReturnUrl('http://fishball.app')).toBe(false);
    expect(isSafeReturnUrl('javascript://alert(1)')).toBe(false);
    expect(isSafeReturnUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeReturnUrl('data://text/html,hi')).toBe(false);
    expect(isSafeReturnUrl('file:///etc/passwd')).toBe(false);
    expect(isSafeReturnUrl('intent://scan/#Intent;end')).toBe(false);
    expect(isSafeReturnUrl('mailto://yo@fishball.app')).toBe(false);
    expect(isSafeReturnUrl('taskshuffle://foo\nbar')).toBe(false);
    expect(isSafeReturnUrl('https://')).toBe(false);
    expect(isSafeReturnUrl(`https://fishball.app/${'a'.repeat(520)}`)).toBe(false);
  });
});

describe('normalizeFeedbackName', () => {
  it('collapses whitespace and control characters so a name stays one line', () => {
    expect(normalizeFeedbackName('  Ada \r\nReply to: evil@example.com\u0007 ')).toBe(
      'Ada Reply to: evil@example.com',
    );
    expect(normalizeFeedbackName('陳 大文')).toBe('陳 大文');
  });

  it('strips BiDi controls while keeping RTL letters and ZWJ sequences', () => {
    expect(normalizeFeedbackName('Jo\u202e Bloggs\u2066')).toBe('Jo Bloggs');
    expect(normalizeFeedbackName('\u202e\u200f')).toBeUndefined();
    expect(normalizeFeedbackName('سارة 👩‍💻')).toBe('سارة 👩‍💻');
  });

  it('treats a blank name as absent', () => {
    expect(normalizeFeedbackName('')).toBeUndefined();
    expect(normalizeFeedbackName(' \t\n ')).toBeUndefined();
  });
});

describe('isValidFeedbackEmail', () => {
  it('accepts ordinary emails and rejects header injection or blanks', () => {
    expect(isValidFeedbackEmail('jason@fishball.app')).toBe(true);
    expect(isValidFeedbackEmail('a+tag@sub.example.co.uk')).toBe(true);
    expect(isValidFeedbackEmail('')).toBe(false);
    expect(isValidFeedbackEmail('not-an-email')).toBe(false);
    expect(isValidFeedbackEmail('a@b')).toBe(false);
    expect(isValidFeedbackEmail('a@b.com\r\nBcc: evil@example.com')).toBe(false);
    expect(isValidFeedbackEmail('user@example.co?body=injected')).toBe(false);
    expect(isValidFeedbackEmail('a@b.co?bcc=evil%40evil.com&body=hi')).toBe(false);
    expect(isValidFeedbackEmail('foo@bar..com')).toBe(false);
    expect(isValidFeedbackEmail('.foo@bar.com')).toBe(false);
    expect(isValidFeedbackEmail('foo@bar.-com')).toBe(false);
    expect(isValidFeedbackEmail('foo@bar.com/path')).toBe(false);
    expect(isValidFeedbackEmail('foo@bar.com#frag')).toBe(false);
  });
});

describe('feedback fragment encoding and decoding', () => {
  it('round-trips Unicode, CJK, and full metadata via base64url JSON', () => {
    const url = buildFeedbackWebUrl({
      app: 'taskshuffle',
      fragment: {
        kind: 'bug',
        message: 'Skipping a task 麻雀 🎲 froze briefly.',
        name: '陳大文 Tai Man',
        email: 'user@example.com',
        distinctId: '0195c1b2-aaaa-7bbb-8ccc-1234567890ab',
        appVersion: '2.4.0',
        appBuild: '16',
        platform: 'ios',
        osVersion: '18.6',
        locale: 'en-GB',
        screen: '/deck/[id]',
        environment: 'production',
        plan: 'pro',
        isFromApp: true,
      },
    });
    expect(url.startsWith('https://feedback.fishball.app/taskshuffle#v1.')).toBe(true);
    const hash = url.slice(url.indexOf('#'));
    expect(parseFeedbackFragment(hash)).toEqual({
      kind: 'bug',
      message: 'Skipping a task 麻雀 🎲 froze briefly.',
      name: '陳大文 Tai Man',
      email: 'user@example.com',
      distinctId: '0195c1b2-aaaa-7bbb-8ccc-1234567890ab',
      appVersion: '2.4.0',
      appBuild: '16',
      platform: 'ios',
      osVersion: '18.6',
      locale: 'en-GB',
      screen: '/deck/[id]',
      environment: 'production',
      plan: 'pro',
      isFromApp: true,
    });
  });

  it('keeps 4,000 CJK UTF-16 chars compact (~16 KB)', () => {
    const encoded = encodeFeedbackFragment({ message: '測'.repeat(MAX_MESSAGE_LENGTH) });
    expect(encoded.length).toBeLessThan(17_000);
    expect(parseFeedbackFragment(encoded)?.message?.length).toBe(MAX_MESSAGE_LENGTH);
  });

  it('returns null for missing, unknown version, or corrupt fragments', () => {
    expect(parseFeedbackFragment('')).toBeNull();
    expect(parseFeedbackFragment('#v2.abc')).toBeNull();
    expect(parseFeedbackFragment('#v1.!!!invalid!!!')).toBeNull();
    expect(parseFeedbackFragment('#v1.a')).toBeNull();
  });

  it('carries a name as one trimmed line, capped without splitting surrogate pairs', () => {
    const parsedName = (name: string) =>
      parseFeedbackFragment(encodeFeedbackFragment({ message: 'hi', name }))?.name;

    expect(parsedName('  Ada\n\tLovelace ')).toBe('Ada Lovelace');
    expect(parsedName(' \n ')).toBeUndefined();
    expect(parsedName('a'.repeat(MAX_NAME_LENGTH + 5))).toBe('a'.repeat(MAX_NAME_LENGTH));
    expect(parsedName(`${'a'.repeat(MAX_NAME_LENGTH - 1)}😀`)).toBe(
      'a'.repeat(MAX_NAME_LENGTH - 1),
    );
    expect(parsedName(`${'a'.repeat(MAX_NAME_LENGTH - 1)} b`)).toBe(
      'a'.repeat(MAX_NAME_LENGTH - 1),
    );
  });

  it('round-trips the OTA update under its compact keys, lowercasing the ID', () => {
    const encoded = encodeFeedbackFragment({
      otaUpdateId: '0195C1B2-AAAA-7BBB-8CCC-1234567890AB',
      otaRuntimeVersion: 'exposdk:58.0.0',
      otaChannel: 'production',
      otaIsEmbedded: false,
    });

    expect(JSON.parse(atob(encoded.slice('v1.'.length)))).toEqual({
      ou: '0195c1b2-aaaa-7bbb-8ccc-1234567890ab',
      orv: 'exposdk:58.0.0',
      oc: 'production',
      oe: 0,
    });
    expect(parseFeedbackFragment(encoded)).toEqual({
      otaUpdateId: '0195c1b2-aaaa-7bbb-8ccc-1234567890ab',
      otaRuntimeVersion: 'exposdk:58.0.0',
      otaChannel: 'production',
      otaIsEmbedded: false,
    });
    expect(parseFeedbackFragment(encodeFeedbackFragment({ otaIsEmbedded: true }))).toEqual({
      otaIsEmbedded: true,
    });
  });

  it('drops malformed OTA fields on encode and on decode', () => {
    expect(
      encodeFeedbackFragment({
        otaUpdateId: 'not-a-uuid',
        otaRuntimeVersion: 'has spaces',
        otaChannel: '-production',
      }),
    ).toBe('');
    expect(encodeFeedbackFragment({ otaRuntimeVersion: 'user@example.com' })).toBe('');
    expect(encodeFeedbackFragment({ otaRuntimeVersion: 'https://example.com' })).toBe('');
    expect(
      parseFeedbackFragment(encodeFeedbackFragment({ otaRuntimeVersion: '2.1.0(42)' })),
    ).toEqual({
      otaRuntimeVersion: '2.1.0(42)',
    });

    const wire = { m: 'hello', ou: 'not-a-uuid', orv: 'a'.repeat(129), oc: 'a b', oe: true };
    expect(parseFeedbackFragment(`#v1.${btoa(JSON.stringify(wire)).replace(/=+$/u, '')}`)).toEqual({
      message: 'hello',
    });
  });

  it('drops invalid fields while preserving valid ones', () => {
    const raw = btoa(
      JSON.stringify({ k: 'invalid', m: 'hello', s: '/deck/1?leak=1', v: '2.4.0' }),
    ).replace(/=+$/u, '');
    expect(parseFeedbackFragment(`#v1.${raw}`)).toEqual({
      message: 'hello',
      appVersion: '2.4.0',
    });
  });

  it('omits hash when fragment payload is empty', () => {
    expect(buildFeedbackWebUrl({ app: 'taskshuffle', fragment: {} })).toBe(
      'https://feedback.fishball.app/taskshuffle',
    );
  });
});

describe('return platform resolution', () => {
  it('detects platform from UA and prefers explicit hint with web fallback', () => {
    expect(detectReturnPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X)')).toBe(
      'ios',
    );
    expect(detectReturnPlatform('Mozilla/5.0 (Linux; Android 16; Pixel 9)')).toBe('android');
    expect(detectReturnPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('macos');
    expect(detectReturnPlatform('Mozilla/5.0 (X11; Linux x86_64)')).toBe('web');

    const urls = {
      ios: 'taskshuffle://feedback-sent',
      android: 'taskshuffle://feedback-sent',
      web: 'https://fishball.app',
    };
    expect(pickReturnUrl({ returnUrls: urls, platformHint: 'ios', userAgent: 'Linux' })).toEqual({
      url: 'taskshuffle://feedback-sent',
      platform: 'ios',
    });
    expect(pickReturnUrl({ returnUrls: urls, userAgent: 'Macintosh' })).toEqual({
      url: 'https://fishball.app',
      platform: 'web',
    });
  });
});

describe('submitFeedback', () => {
  it('posts JSON and parses 201 and 200 duplicate responses', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'fb_0123456789abcdef01234567', isDuplicate: false }), {
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'fb_0123456789abcdef01234567', isDuplicate: true }), {
          status: 200,
        }),
      );

    const payload = {
      message: 'Nice app',
      source: 'in_app' as const,
      environment: 'production' as const,
      platform: 'ios' as const,
      idempotencyKey: createIdempotencyKey(),
    };

    const first = await submitFeedback({
      baseUrl: 'https://feedback.fishball.app/',
      app: 'taskshuffle',
      payload,
      fetchImpl: fetchMock,
    });
    expect(first).toEqual({
      ok: true,
      id: 'fb_0123456789abcdef01234567',
      isDuplicate: false,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://feedback.fishball.app/api/v1/apps/taskshuffle/feedback',
    );

    const second = await submitFeedback({ app: 'taskshuffle', payload, fetchImpl: fetchMock });
    expect(second).toEqual({
      ok: true,
      id: 'fb_0123456789abcdef01234567',
      isDuplicate: true,
    });
  });

  it('maps 429 rate-limit response and network errors cleanly', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Too many requests', retryAfterSeconds: 45 }), {
        status: 429,
      }),
    );

    const rateLimited = await submitFeedback({
      app: 'taskshuffle',
      payload: {
        message: 'hi',
        source: 'in_app',
        environment: 'production',
        platform: 'android',
      },
      fetchImpl: fetchMock,
    });
    expect(rateLimited).toEqual({
      ok: false,
      reason: 'rate_limited',
      message: 'Too many requests',
      retryAfterSeconds: 45,
    });

    const failingFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('offline'));
    const offline = await submitFeedback({
      app: 'taskshuffle',
      payload: {
        message: 'hi',
        source: 'in_app',
        environment: 'production',
        platform: 'android',
      },
      fetchImpl: failingFetch,
    });
    expect(offline.ok).toBe(false);
    if (!offline.ok) expect(offline.reason).toBe('network');
  });
});

describe('isSafeAllowedOrigin', () => {
  it('accepts an https origin, or http on loopback, exactly as a browser sends it', () => {
    expect(isSafeAllowedOrigin('https://yozz.app')).toBe(true);
    expect(isSafeAllowedOrigin('https://app.yozz.app:8443')).toBe(true);
    expect(isSafeAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(isSafeAllowedOrigin('http://127.0.0.1:8080')).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['over 256 chars', `https://${'a'.repeat(250)}.app`],
    ['a trailing slash', 'https://yozz.app/'],
    ['a path', 'https://yozz.app/app'],
    ['a query', 'https://yozz.app?x=1'],
    ['a hash', 'https://yozz.app#x'],
    ['credentials', 'https://user:pass@yozz.app'],
    ['an uppercase host', 'https://Yozz.app'],
    ['a redundant default port', 'https://yozz.app:443'],
    ['whitespace', 'https://yozz.app '],
    ['a control character', 'https://yozz.app\n'],
    ['plain http off loopback', 'http://yozz.app'],
    ['http on an IPv6 loopback', 'http://[::1]:3000'],
    ['a wildcard', 'https://*.yozz.app'],
    ['the null origin', 'null'],
    ['a custom scheme', 'yozz://open'],
    ['a non-URL', 'yozz.app'],
  ])('rejects %s', (_, origin) => {
    expect(isSafeAllowedOrigin(origin)).toBe(false);
  });
});
