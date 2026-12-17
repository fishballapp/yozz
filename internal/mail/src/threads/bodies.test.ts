import { DEFAULT_MAX_LITERAL_BYTES } from '@yozz.app/imap';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { signMessage } from '../testing/dkim-signer.ts';
import { stubImapClient } from '../testing/fake-imap-client.ts';
import { memoryMailCache } from '../testing/memory-mail-cache.ts';
import {
  fetchBodyAt,
  fetchOpenBody,
  fetchOpenBodyAt,
  fetchRawAt,
  htmlHasWordsTextLacks,
  htmlToText,
  openBody,
  parseBody,
} from './bodies.ts';
import { MAX_CACHED_BODY_BYTES } from './body-state.ts';
import type { TxtLookup } from './dkim.ts';

const raw = (text: string) => new TextEncoder().encode(text.replace(/\n/g, '\r\n'));

const noKeys: TxtLookup = async () => [];

const parse = async (data: Uint8Array, lookupTxt: TxtLookup = noKeys) =>
  (await parseBody(data, lookupTxt)).body;

describe('parseBody', () => {
  it('an HTML-only message reduces to paragraphs but does not claim a text part', async () => {
    const body = await parse(
      raw(`Content-Type: text/html; charset=utf-8

<p>Only <b>markup</b> here.</p>
`),
    );
    expect(body.paragraphs).toEqual(['Only markup here.']);
    expect(body.hasTextPart).toBe(false);
  });

  it('prefers the text part, decodes quoted-printable, and keeps attachments with their bytes', async () => {
    const body = await parse(
      raw(`Content-Type: multipart/mixed; boundary="b"
Subject: hi

--b
Content-Type: multipart/alternative; boundary="a"

--a
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: quoted-printable

Caf=C3=A9 at 9.

See you.
--a
Content-Type: text/html; charset=utf-8

<p>Caf&eacute; at 9.</p><p>See you.</p>
--a--
--b
Content-Type: application/pdf; name="invoice.pdf"
Content-Disposition: attachment; filename="invoice.pdf"
Content-Transfer-Encoding: base64

JVBERi0=
--b--
`),
    );
    expect(body.paragraphs).toEqual(['Café at 9.', 'See you.']);
    expect(body.hasTextPart).toBe(true);
    expect(body.attachments).toHaveLength(1);
    const [file] = body.attachments;
    expect(file?.name).toBe('invoice.pdf');
    expect(file?.kind).toBe('pdf');
    expect(file?.size).toBe(5);
    expect(Array.from(file?.content ?? [])).toEqual([0x25, 0x50, 0x44, 0x46, 0x2d]);
  });
});

/** Each would be misread if the fast path took it, so it has to go to the full parser. */
describe('parseBody on mail that only looks simple', () => {
  const bytes = (text: string) => Uint8Array.from(text, character => character.charCodeAt(0));

  it('joins the soft line breaks of format=flowed text', async () => {
    const body = await parse(
      raw('Content-Type: text/plain; charset=utf-8; format=flowed\n\nOne long \nline.\n'),
    );
    expect(body.paragraphs).toEqual(['One long line.']);
  });

  it('reads legacy bytes with no charset as windows-1252, in a lone part and in an alternative', async () => {
    const lone = await parse(bytes('Subject: hi\r\n\r\ncaf\xe9\r\n'));
    expect(lone.paragraphs).toEqual(['caf\u00e9']);
    const alternative = await parse(
      bytes(
        'Content-Type: multipart/alternative; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\ncaf\xe9\r\n--b--\r\n',
      ),
    );
    expect(alternative.paragraphs).toEqual(['caf\u00e9']);
  });

  it('keeps the words after a boundary written in the middle of a line', async () => {
    const body = await parse(
      raw(`Content-Type: multipart/alternative; boundary="b"

--b
Content-Type: text/plain; charset=utf-8

Pay to --b-- this account.
--b
Content-Type: text/html; charset=utf-8

<p>Pay to --b-- this account.</p>
--b--
`),
    );
    expect(body.paragraphs).toEqual(['Pay to --b-- this account.']);
    expect(body.html).toBe('<p>Pay to --b-- this account.</p>');
  });
});

describe('parseBody html', () => {
  it('keeps the html body alongside the text, inlining cid images as data URIs', async () => {
    const body = await parse(
      raw(`Content-Type: multipart/related; boundary="r"
Subject: hi

--r
Content-Type: multipart/alternative; boundary="a"

--a
Content-Type: text/plain

See the chart.
--a
Content-Type: text/html

<p>See the <img src="cid:chart@x"> chart.</p>
--a--
--r
Content-Type: image/png
Content-ID: <chart@x>
Content-Transfer-Encoding: base64
Content-Disposition: inline

iVBORw0=
--r--
`),
    );
    expect(body.paragraphs).toEqual(['See the chart.']);
    expect(body.html).toContain('src="data:image/png;base64,iVBORw0="');
    expect(body.html).not.toContain('cid:');
    expect(body.inlineImagesTruncated).toBe(false);
    // The cid part is the body's image, not a file the sender attached.
    expect(body.attachments).toHaveLength(0);
  });

  it('does not let a cid that prefixes another eat into it', async () => {
    const body = await parse(
      raw(`Content-Type: multipart/related; boundary="r"

--r
Content-Type: text/plain

two charts
--r
Content-Type: text/html

<img src="cid:a@x"><img src="cid:a@x2">
--r
Content-Type: image/png
Content-ID: <a@x>
Content-Transfer-Encoding: base64

AAAA
--r
Content-Type: image/gif
Content-ID: <a@x2>
Content-Transfer-Encoding: base64

BBBB
--r--
`),
    );
    expect(body.html).toContain('data:image/png;base64,AAAA');
    expect(body.html).toContain('data:image/gif;base64,BBBB');
    expect(body.html).not.toContain('cid:');
  });

  it('refuses a CID part whose declared type is not a safe raster image', async () => {
    const body = await parse(
      raw(`Content-Type: multipart/related; boundary="r"

--r
Content-Type: text/plain

chart
--r
Content-Type: text/html

<img src="CID:chart@x">
--r
Content-Type: image/svg+xml
Content-ID: <chart@x>
Content-Transfer-Encoding: base64

AAAA
--r--
`),
    );
    expect(body.html).toContain('src="CID:chart@x"');
    expect(body.html).not.toContain('data:image/svg+xml');
    expect(body.inlineImagesTruncated).toBe(true);
  });

  it('inlines the common image/jpg alias as a safe raster image', async () => {
    const body = await parse(
      raw(`Content-Type: multipart/related; boundary="r"

--r
Content-Type: text/html

<img src="cid:photo@x">
--r
Content-Type: image/jpg
Content-ID: <photo@x>
Content-Transfer-Encoding: base64

AAAA
--r--
`),
    );
    expect(body.html).toContain('data:image/jpg;base64,AAAA');
  });

  it('does not multiply one CID image beyond the reference ceiling', async () => {
    const references = Array.from({ length: 65 }, () => '<img src="cid:chart@x">').join('');
    const body = await parse(
      raw(`Content-Type: multipart/related; boundary="r"

--r
Content-Type: text/html

${references}
--r
Content-Type: image/png
Content-ID: <chart@x>
Content-Transfer-Encoding: base64

AAAA
--r--
`),
    );
    expect(body.html).not.toContain('data:image/png');
    expect(body.html?.match(/cid:chart@x/g)).toHaveLength(65);
    expect(body.inlineImagesTruncated).toBe(true);
  });

  it('falls back to bounded text for an oversized HTML body', async () => {
    const body = await parse(
      raw(`Content-Type: text/html

<p>${'x'.repeat(2 * 1024 * 1024)}</p>`),
    );
    expect(body.html).toBeUndefined();
    expect(body.paragraphs.join('').length).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('reduces pathologically deep HTML without overflowing the JavaScript stack', async () => {
    const body = await parse(
      raw(`Content-Type: text/html

${'<div>'.repeat(2_000)}deep<script>garbage()</script><style>.garbage{}</style>${'</div>'.repeat(2_000)}`),
    );
    expect(body.paragraphs).toContain('deep');
    expect(body.paragraphs.join(' ')).not.toContain('garbage');
  });

  describe('sender', () => {
    let keys: Record<string, readonly string[]>;
    let signing: CryptoKeyPair;

    beforeAll(async () => {
      signing = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
        'sign',
        'verify',
      ])) as CryptoKeyPair;
      const publicKey = new Uint8Array(
        await crypto.subtle.exportKey('raw', signing.publicKey),
      ).toBase64();
      keys = { 's._domainkey.news.example': [`v=DKIM1; k=ed25519; p=${publicKey}`] };
    });

    const MESSAGE = [
      'From: News <digest@news.example>',
      'To: me@x.example',
      'Subject: hi',
      'Date: Fri, 30 Oct 2026 08:00:00 +0000',
      'Content-Type: text/plain',
      '',
      'hi',
      '',
    ].join('\r\n');

    const signed = (domain = 'news.example') =>
      signMessage(MESSAGE, {
        key: signing.privateKey,
        algorithm: 'ed25519-sha256',
        domain,
        selector: 's',
      });
    const lookup: TxtLookup = async name => keys[name] ?? [];

    it('keeps the From a signature vouches for, and the domain that signed it', async () => {
      const body = await parse(new TextEncoder().encode(await signed()), lookup);
      expect(body.dkim).toEqual({ from: 'digest@news.example', domain: 'news.example' });
      expect(body.paragraphs).toEqual(['hi']);
    });

    it('keeps none when the key could not be looked up, and says the answer is not final', async () => {
      const signedBytes = new TextEncoder().encode(await signed());
      const failed = await parseBody(signedBytes, async () => null);
      expect(failed.body.dkim).toBeNull();
      expect(failed.isFinal).toBe(false);
      // A name with no key is an answer: a later check would find the same.
      const none = await parseBody(signedBytes, async () => []);
      expect(none.body.dkim).toBeNull();
      expect(none.isFinal).toBe(true);
    });

    it('opens the body while the key is still being looked up, and the check settles after', async () => {
      const key = Promise.withResolvers<readonly string[]>();
      const opened = await openBody(new TextEncoder().encode(await signed()), () => key.promise);
      // Readable now, with the lookup unanswered.
      expect(opened.body.paragraphs).toEqual(['hi']);
      expect('dkim' in opened.body).toBe(false);
      key.resolve(keys['s._domainkey.news.example'] ?? []);
      expect(await opened.check).toEqual({
        dkim: { from: 'digest@news.example', domain: 'news.example' },
        isFinal: true,
      });
    });

    it('settles to none, never a throw, when the lookup throws', async () => {
      const opened = await openBody(new TextEncoder().encode(await signed()), async () => {
        throw new Error('offline');
      });
      expect(await opened.check).toEqual({ dkim: null, isFinal: false });
    });
  });
});

describe('htmlToText', () => {
  // Sent by anyone, and a pattern that backtracks on these hangs the client, so a failure here is a
  // run that never ends.
  it.each([
    ['an unclosed template', '<template'],
    ['an unclosed link', `<a ${'x'.repeat(100)}`],
    ['many unclosed heads', '<head '.repeat(100_000)],
    ['many unclosed links', '<a>'.repeat(100_000)],
  ])('reads %s without hanging', (_name, markup) => {
    expect(htmlToText(`Hello ${markup}`).trim()).toBe('Hello');
    expect(htmlHasWordsTextLacks('Hello', `Hello ${markup}`)).toBe(false);
  });

  it('decodes the invisible characters marketing mail pads its preview with', () => {
    expect(htmlToText('Sale&zwnj;&nbsp;&rarr;&#x41;')).toBe('Sale\u200c \u2192A');
  });

  it('keeps an escaped tag inside a link as words', () => {
    expect(htmlToText('<a href="https://example.org/b">the &lt;b&gt; tag</a>')).toBe(
      'the <b> tag (https://example.org/b)',
    );
  });

  it('writes where a link points when its closing tag is missing', () => {
    expect(htmlToText('<a href="https://example.org/b">your bank')).toBe(
      'your bank (https://example.org/b)',
    );
  });

  it('reads a frameset document from its noframes fallback, as Document.body does', () => {
    expect(htmlToText('<frameset><noframes>Fallback</noframes></frameset>')).toBe('Fallback');
  });

  /** Inline SVG carries CSS and tooltips, which are never the message's text. */
  const svg = '<svg><style>.a{fill:red}</style><title>Logo</title><text>Hello</text></svg>';

  it('leaves out what is never text inside SVG, as in HTML', () => {
    expect(htmlToText(`<p>${svg} there</p>`).trim()).toBe('Hello there');
  });

  it('leaves the same out past the nesting depth, where it walks the tree flat', () => {
    const deep = `${'<span>'.repeat(200)}${svg} there${'</span>'.repeat(200)}`;
    expect(htmlToText(deep).trim()).toBe('Hello there');
  });

  describe('where a link points', () => {
    const textOf = (href: string, label = 'Pay now') =>
      htmlToText(`<p><a href="${href}">${label}</a></p>`).trim();

    it('is written beside the words, as the HTML frame would follow it', () => {
      expect(textOf('https://example.com/pay?id=7')).toBe('Pay now (https://example.com/pay?id=7)');
    });

    it.each([
      ['a javascript: link', 'javascript:alert(document.cookie)'],
      ['a script link with its scheme split by a tab', 'java\tscript:alert(1)'],
      ['a link with a name and password in it', 'https://billing.stripe.com:x@evil.top/pay'],
      ['a link with only a name in it', 'https://billing.stripe.com@evil.top/pay'],
      ['a link to YOZZ itself', 'https://yozz.app/m/inbox'],
      ['a link to a subdomain of YOZZ', 'https://api.yozz.app/pay'],
      ['a data: link', 'data:text/html,<script>alert(1)</script>'],
      ['a file: link', 'file:///etc/passwd'],
      ['a link with no scheme', '/pay?id=7'],
      ['a link whose host is not a name', 'https://evil.top\u0000.example/'],
    ])('is left out for %s, the words stay', (_what, href) => {
      expect(textOf(href)).toBe('Pay now');
    });

    it('is written as the frame would follow it', () => {
      expect(textOf('//example.com/pay')).toBe('Pay now (https://example.com/pay)');
      expect(textOf('  https://example.com/pay\n')).toBe('Pay now (https://example.com/pay)');
    });

    it('is written where the words only look like it, so the real host shows', () => {
      // A Cyrillic а in the host.
      expect(textOf('https://p\u0430ypal.com/login', 'https://p\u0430ypal.com/login')).toBe(
        'https://p\u0430ypal.com/login (https://xn--pypal-4ve.com/login)',
      );
      // An ideographic full stop, which a URL parser reads as a dot.
      expect(
        textOf('https://stripe.com\u3002evil.top/pay', 'https://stripe.com\u3002evil.top/pay'),
      ).toBe('https://stripe.com\u3002evil.top/pay (https://stripe.com.evil.top/pay)');
      expect(textOf('HTTPS://EXAMPLE.com/Pay', 'HTTPS://EXAMPLE.com/Pay')).toBe(
        'HTTPS://EXAMPLE.com/Pay (https://example.com/Pay)',
      );
    });

    it('is written where the words differ from the target by a slash a path gained', () => {
      expect(textOf('https://example.org/pay/', 'https://example.org/pay')).toBe(
        'https://example.org/pay (https://example.org/pay/)',
      );
      expect(textOf('https://example.org/pay?order=11/', 'https://example.org/pay?order=11')).toBe(
        'https://example.org/pay?order=11 (https://example.org/pay?order=11/)',
      );
    });

    it('is left out where the words are the target, with or without the slash a bare host gains', () => {
      expect(textOf('https://example.com', 'https://example.com')).toBe('https://example.com');
      expect(textOf('https://example.com/', 'https://example.com/')).toBe('https://example.com/');
    });

    it('is left out where the words already say it, and for mailto:', () => {
      expect(textOf('https://example.com/pay', 'https://example.com/pay')).toBe(
        'https://example.com/pay',
      );
      expect(textOf('mailto:billing@example.com', 'Email us')).toBe('Email us');
    });

    it('is not written at all when asked for none', () => {
      expect(
        htmlToText('<a href="https://example.com/pay">Pay now</a>', { shouldShowLinks: false }),
      ).toBe('Pay now');
    });
  });
});

describe('htmlHasWordsTextLacks', () => {
  it('is false for the same words laid out differently', () => {
    expect(
      htmlHasWordsTextLacks(
        'Hi Jason,\n\nDon’t forget: the meeting is at 9.\nSee https://example.com/a?b=1 for more.',
        '<p>Hi   Jason,</p><p>Don\'t forget &mdash; the <b>meeting</b> is at 9.</p><p>See <a href="https://example.com/a?b=1">https://example.com/a?b=1</a> for more.</p>',
      ),
    ).toBe(false);
  });

  it('is false when a link is rendered with its address, which the text part may leave out', () => {
    expect(
      htmlHasWordsTextLacks(
        'Read the docs.',
        '<p>Read the <a href="https://example.com/docs?utm=x">docs</a>.</p>',
      ),
    ).toBe(false);
  });

  it('keeps the words right after a link: an em dash is not part of its address', () => {
    expect(
      htmlHasWordsTextLacks(
        'Meeting',
        '<p><a href="https://example.com">Meeting</a>—cancelled</p>',
      ),
    ).toBe(true);
  });

  it('keeps CJK written straight after a link', () => {
    expect(
      htmlHasWordsTextLacks(
        '帳單',
        '<p><a href="https://example.com/bill">帳單</a>：截止日期已改為星期五</p>',
      ),
    ).toBe(true);
    expect(
      htmlHasWordsTextLacks(
        '帳單：截止日期已改為星期五',
        '<p><a href="https://example.com/bill">帳單</a>：截止日期已改為星期五</p>',
      ),
    ).toBe(false);
  });

  it('is false for a tel: or mailto: link whose visible text the text part has', () => {
    expect(
      htmlHasWordsTextLacks(
        'Call us today',
        '<p><a href="tel:+441234567890">Call us</a> <a href="mailto:a@b.co">today</a></p>',
      ),
    ).toBe(false);
  });

  it('keeps the combining marks of a word, so Devanagari words stay whole', () => {
    expect(htmlHasWordsTextLacks('दान', '<p>दान दिन दोनों</p>')).toBe(true);
    expect(htmlHasWordsTextLacks('दान दिन दोनों', '<p>दान दिन दोनों</p>')).toBe(false);
  });

  it('is false when the order differs', () => {
    expect(htmlHasWordsTextLacks('one two three', '<p>three</p><p>one two</p>')).toBe(false);
  });

  it('is true when the HTML holds a sentence the text part lacks', () => {
    expect(
      htmlHasWordsTextLacks(
        'Thanks, that works.',
        '<p>Thanks, that works.</p><p>One more thing: the deadline moved to Friday.</p>',
      ),
    ).toBe(true);
  });

  it('is false when only the text part has extra words: the HTML lost nothing', () => {
    expect(htmlHasWordsTextLacks('Hello there. Sent from my phone', '<p>Hello there.</p>')).toBe(
      false,
    );
  });

  it('compares words in any script, and is not fooled by case or width', () => {
    expect(htmlHasWordsTextLacks('ＨＥＬＬＯ 你好', '<p>hello 你好</p>')).toBe(false);
    expect(htmlHasWordsTextLacks('hello', '<p>hello 你好</p>')).toBe(true);
  });
});

describe('fetchOpenBody size boundary', () => {
  const unusedRun = (async () => {
    throw new Error('run should not be called');
  }) as Parameters<typeof fetchOpenBody>[0];

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'refuses an invalid advertised size (%s) before connecting',
    async size => {
      await expect(fetchOpenBody(unusedRun, 'INBOX', 1, size, noKeys)).resolves.toEqual({
        ok: false,
        error: { kind: 'error', detail: 'Message size is unavailable' },
      });
    },
  );

  it('refuses an oversized message before connecting', async () => {
    await expect(
      fetchOpenBody(unusedRun, 'INBOX', 1, DEFAULT_MAX_LITERAL_BYTES + 1, noKeys),
    ).resolves.toEqual({
      ok: false,
      error: { kind: 'error', detail: 'Message is too large to open safely' },
    });
  });
});

describe('fetchBodyAt', () => {
  const message = raw('From: a@x\nSubject: Hi\n\nHello there.');
  const fetched: string[] = [];
  const runFor =
    (served: Uint8Array): Parameters<typeof fetchBodyAt>[0] =>
    task =>
      task.run({
        ...stubImapClient({
          fetchRaw: async uid => {
            fetched.push(`fetch ${uid}`);
            return { ok: true, value: served };
          },
        }),
        ensureSelected: async name => {
          fetched.push(`select ${name}`);
          return {
            ok: true,
            value: {
              name,
              exists: 1,
              uidValidity: 7,
              uidNext: 2,
              flags: [],
              permanentFlags: [],
              readOnly: false,
            },
          };
        },
      });
  const run = runFor(message);
  const synced = async () => {
    const folder = memoryMailCache().folder('archive');
    await folder.putSync({ name: 'Archive', uidValidity: 7, lastUid: 1, complete: true });
    return folder;
  };

  it('fetches the copy from its folder and caches a small body', async () => {
    fetched.length = 0;
    const folder = await synced();
    const res = await fetchBodyAt(
      run,
      folder,
      { folder: 'archive', uidValidity: 7, uid: 1 },
      100,
      noKeys,
    );
    expect(res).toMatchObject({ ok: true, value: { paragraphs: ['Hello there.'] } });
    expect(fetched).toEqual(['select Archive', 'fetch 1']);
    expect(await folder.getBody(1)).toMatchObject({ paragraphs: ['Hello there.'] });
  });

  it('looks the key up after the task has given the connection back', async () => {
    const key = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const signedMessage = await signMessage(
      [
        'From: a@x.example',
        'To: me@y.example',
        'Subject: Hi',
        'Date: Fri, 30 Oct 2026 08:00:00 +0000',
        '',
        'Hello.',
        '',
      ].join('\r\n'),
      { key: key.privateKey, algorithm: 'ed25519-sha256', domain: 'x.example', selector: 's' },
    );
    const events: string[] = [];
    const finishing: Parameters<typeof fetchBodyAt>[0] = async task => {
      const res = await runFor(new TextEncoder().encode(signedMessage))(task);
      events.push('task settled');
      return res;
    };
    await fetchBodyAt(
      finishing,
      await synced(),
      { folder: 'archive', uidValidity: 7, uid: 1 },
      100,
      async () => {
        events.push('lookup');
        return [];
      },
    );
    expect(events).toEqual(['task settled', 'lookup']);
  });

  it('keeps nothing once the cache it was fetched for has gone stale', async () => {
    const folder = await synced();
    const res = await fetchBodyAt(
      run,
      folder,
      { folder: 'archive', uidValidity: 7, uid: 1 },
      100,
      noKeys,
      () => true,
    );
    expect(res.ok).toBe(true);
    expect(await folder.getBody(1)).toBeNull();
  });

  it('hands over a body whose check got no answer but does not cache it', async () => {
    const key = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const signedMessage = await signMessage(
      ['From: a@x.example', 'Subject: Hi', '', 'Hello.', ''].join('\r\n'),
      {
        key: (key as CryptoKeyPair).privateKey,
        algorithm: 'ed25519-sha256',
        domain: 'x.example',
        selector: 's',
        headers: ['from', 'subject'],
      },
    );
    const folder = await synced();
    const res = await fetchBodyAt(
      runFor(new TextEncoder().encode(signedMessage)),
      folder,
      { folder: 'archive', uidValidity: 7, uid: 1 },
      100,
      async () => null,
    );
    expect(res).toMatchObject({ ok: true, value: { paragraphs: ['Hello.'], dkim: null } });
    expect(await folder.getBody(1)).toBeNull();
  });

  it('leaves a large body out of the cache', async () => {
    const folder = await synced();
    await fetchBodyAt(
      run,
      folder,
      { folder: 'archive', uidValidity: 7, uid: 1 },
      MAX_CACHED_BODY_BYTES + 1,
      noKeys,
    );
    expect(await folder.getBody(1)).toBeNull();
  });

  it('refuses a copy whose folder was renumbered, without fetching', async () => {
    fetched.length = 0;
    const res = await fetchBodyAt(
      run,
      await synced(),
      { folder: 'archive', uidValidity: 6, uid: 1 },
      100,
      noKeys,
    );
    expect(res).toEqual({
      ok: false,
      error: { kind: 'error', detail: 'archive was renumbered; reopen the conversation' },
    });
    expect(fetched).toEqual([]);
  });
});

describe('fetchOpenBodyAt', () => {
  const copy = { folder: 'archive', uidValidity: 7, uid: 1 } as const;
  const synced = async () => {
    const folder = memoryMailCache().folder('archive');
    await folder.putSync({ name: 'Archive', uidValidity: 7, lastUid: 1, complete: true });
    return folder;
  };
  /** A message signed by x.example, and a lookup that answers when told to. */
  const signedByX = async () => {
    const key = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicKey = new Uint8Array(
      await crypto.subtle.exportKey('raw', key.publicKey),
    ).toBase64();
    const signed = await signMessage(
      ['From: a@x.example', 'Subject: Hi', '', 'Hello.', ''].join('\r\n'),
      {
        key: key.privateKey,
        algorithm: 'ed25519-sha256',
        domain: 'x.example',
        selector: 's',
        headers: ['from', 'subject'],
      },
    );
    const answer = Promise.withResolvers<readonly string[]>();
    return {
      raw: new TextEncoder().encode(signed),
      answer,
      publish: () => answer.resolve([`v=DKIM1; k=ed25519; p=${publicKey}`]),
    };
  };
  const servedRun =
    (served: Uint8Array): Parameters<typeof fetchOpenBodyAt>[0] =>
    task =>
      task.run({
        ...stubImapClient({ fetchRaw: async () => ({ ok: true, value: served }) }),
        ensureSelected: async name => ({
          ok: true,
          value: {
            name,
            exists: 1,
            uidValidity: 7,
            uidNext: 2,
            flags: [],
            permanentFlags: [],
            readOnly: false,
          },
        }),
      });

  it('hands the body over before the check lands, and caches it only once it has', async () => {
    const folder = await synced();
    const cached = Promise.withResolvers<void>();
    const trackedFolder = {
      ...folder,
      putBody: async (uid: number, body: Parameters<typeof folder.putBody>[1]) => {
        await folder.putBody(uid, body);
        cached.resolve();
      },
    };
    const signed = await signedByX();
    const res = await fetchOpenBodyAt(
      servedRun(signed.raw),
      trackedFolder,
      copy,
      100,
      () => signed.answer.promise,
    );
    if (!res.ok) throw new Error('not fetched');
    expect(res.value.body.paragraphs).toEqual(['Hello.']);
    // Pending: not kept, so a reload cannot find a body claiming to be unchecked or unsigned.
    expect(await folder.getBody(1)).toBeNull();

    signed.publish();
    expect((await res.value.check).dkim).toEqual({ from: 'a@x.example', domain: 'x.example' });
    await cached.promise;
    expect(await folder.getBody(1)).toMatchObject({
      paragraphs: ['Hello.'],
      dkim: { from: 'a@x.example', domain: 'x.example' },
    });
  });

  it('keeps nothing when the cache went stale while the check was pending', async () => {
    const folder = await synced();
    const putBody = vi.fn(folder.putBody);
    const signed = await signedByX();
    let isStale = false;
    const res = await fetchOpenBodyAt(
      servedRun(signed.raw),
      { ...folder, putBody },
      copy,
      100,
      () => signed.answer.promise,
      () => isStale,
    );
    if (!res.ok) throw new Error('not fetched');
    isStale = true;
    signed.publish();
    await res.value.check;
    await Promise.resolve();
    expect(putBody).not.toHaveBeenCalled();
    expect(await folder.getBody(1)).toBeNull();
  });

  it('shows a lookup that got no answer as not verified but keeps nothing, so the next open checks again', async () => {
    const folder = await synced();
    const putBody = vi.fn(folder.putBody);
    const signed = await signedByX();
    const res = await fetchOpenBodyAt(
      servedRun(signed.raw),
      { ...folder, putBody },
      copy,
      100,
      async () => null,
    );
    if (!res.ok) throw new Error('not fetched');
    expect(await res.value.check).toEqual({ dkim: null, isFinal: false });
    await Promise.resolve();
    expect(putBody).not.toHaveBeenCalled();
    expect(await folder.getBody(1)).toBeNull();
  });

  it('keeps a body whose signer has no key: that answer is final', async () => {
    const folder = await synced();
    const cached = Promise.withResolvers<void>();
    const trackedFolder = {
      ...folder,
      putBody: async (uid: number, body: Parameters<typeof folder.putBody>[1]) => {
        await folder.putBody(uid, body);
        cached.resolve();
      },
    };
    const signed = await signedByX();
    const res = await fetchOpenBodyAt(
      servedRun(signed.raw),
      trackedFolder,
      copy,
      100,
      async () => [],
    );
    if (!res.ok) throw new Error('not fetched');
    await res.value.check;
    await cached.promise;
    expect(await folder.getBody(1)).toMatchObject({ dkim: null });
  });

  it('withholds verification when a signed MIME header puts whitespace before its colon', async () => {
    const key = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicKey = new Uint8Array(
      await crypto.subtle.exportKey('raw', key.publicKey),
    ).toBase64();
    const lookup: TxtLookup = async () => [`v=DKIM1; k=ed25519; p=${publicKey}`];
    const signWith = (contentTypeHeader: string) =>
      signMessage(
        ['From: a@x.example', 'Subject: Hi', contentTypeHeader, '', '<p>Hello</p>', ''].join(
          '\r\n',
        ),
        {
          key: key.privateKey,
          algorithm: 'ed25519-sha256',
          domain: 'x.example',
          selector: 's',
          headers: ['from', 'subject', 'content-type'],
        },
      );

    const clean = await openBody(
      new TextEncoder().encode(await signWith('Content-Type: text/html; charset=utf-8')),
      lookup,
    );
    expect(clean.body.html).toContain('<p>Hello</p>');
    expect(await clean.check).toEqual({
      dkim: { from: 'a@x.example', domain: 'x.example' },
      isFinal: true,
    });

    const ambiguous = await openBody(
      new TextEncoder().encode(await signWith('Content-Type : text/html; charset=utf-8')),
      lookup,
    );
    expect(ambiguous.body.html).toBeUndefined();
    expect(await ambiguous.check).toEqual({ dkim: null, isFinal: true });
  });
});

describe('fetchRawAt and live SELECT UIDVALIDITY', () => {
  const copy = { folder: 'archive', uidValidity: 7, uid: 1 } as const;
  const synced = async () => {
    const folder = memoryMailCache().folder('archive');
    await folder.putSync({ name: 'Archive', uidValidity: 7, lastUid: 1, complete: true });
    return folder;
  };
  const makeRun = ({
    selectUidValidity,
    bytes = new TextEncoder().encode('From: a@x.example\r\n\r\nhello\nraw'),
    calls,
  }: {
    readonly selectUidValidity: number | null;
    readonly bytes?: Uint8Array;
    readonly calls: {
      select: number;
      ensureSelected: number;
      freshEnsureSelected: number;
      fetchRaw: number;
    };
  }): Parameters<typeof fetchRawAt>[0] => {
    const selected = (name: string) => ({
      ok: true as const,
      value: {
        name,
        exists: 1,
        uidValidity: selectUidValidity,
        uidNext: 2,
        flags: [],
        permanentFlags: [],
        readOnly: false,
      },
    });
    return task =>
      task.run({
        ...stubImapClient({
          select: async name => {
            calls.select += 1;
            return selected(name);
          },
          fetchRaw: async () => {
            calls.fetchRaw += 1;
            return { ok: true, value: bytes };
          },
        }),
        ensureSelected: async (name, options) => {
          calls.ensureSelected += 1;
          if (options?.isFresh === true) calls.freshEnsureSelected += 1;
          return selected(name);
        },
      });
  };

  it('returns exact untouched bytes and issues fresh ensureSelected when requested', async () => {
    const raw = new Uint8Array([0x46, 0x72, 0x6f, 0x6d, 0x3a, 0x20, 0x61, 0x0a, 0x00, 0xff]);
    const calls = { select: 0, ensureSelected: 0, freshEnsureSelected: 0, fetchRaw: 0 };
    const result = await fetchRawAt(
      makeRun({ selectUidValidity: 7, bytes: raw, calls }),
      await synced(),
      copy,
      raw.byteLength,
      { isFreshSelect: true },
    );
    expect(result).toEqual({ ok: true, value: raw });
    if (result.ok) {
      expect(result.value.buffer).toBeInstanceOf(ArrayBuffer);
      expect(result.value).not.toBe(raw);
    }
    expect(calls).toEqual({ select: 0, ensureSelected: 1, freshEnsureSelected: 1, fetchRaw: 1 });
  });

  it('rejects mismatched or null live SELECT UIDVALIDITY before fetching raw bytes', async () => {
    for (const liveUidValidity of [8, null]) {
      const calls = { select: 0, ensureSelected: 0, freshEnsureSelected: 0, fetchRaw: 0 };
      const run = makeRun({ selectUidValidity: liveUidValidity, calls });
      const folder = await synced();
      const expected = {
        ok: false,
        error: { kind: 'error', detail: 'archive was renumbered; reopen the conversation' },
      };
      expect(await fetchRawAt(run, folder, copy, 100)).toEqual(expected);
      expect(await fetchBodyAt(run, folder, copy, 100, async () => [])).toEqual(expected);
      expect(await fetchOpenBodyAt(run, folder, copy, 100, async () => [])).toEqual(expected);
      expect(calls.fetchRaw).toBe(0);
    }
  });

  it('rejects an oversized fetched literal even when expectedRawSize was missing or small', async () => {
    const calls = { select: 0, ensureSelected: 0, freshEnsureSelected: 0, fetchRaw: 0 };
    const oversized = new Uint8Array(DEFAULT_MAX_LITERAL_BYTES + 1);
    const result = await fetchRawAt(
      makeRun({ selectUidValidity: 7, bytes: oversized, calls }),
      await synced(),
      copy,
      10,
    );
    expect(result).toEqual({
      ok: false,
      error: { kind: 'error', detail: 'Message is too large to open safely' },
    });
  });

  it('caches a small fetched body when expectedRawSize is absent and skips caching when actual bytes exceed the cap', async () => {
    const small = new TextEncoder().encode('From: a@x.example\r\nSubject: Hi\r\n\r\nHello.\r\n');
    const smallFolder = await synced();
    const smallCalls = { select: 0, ensureSelected: 0, freshEnsureSelected: 0, fetchRaw: 0 };
    const smallRes = await fetchBodyAt(
      makeRun({ selectUidValidity: 7, bytes: small, calls: smallCalls }),
      smallFolder,
      copy,
      undefined,
      async () => [],
    );
    expect(smallRes.ok).toBe(true);
    expect(await smallFolder.getBody(1)).not.toBeNull();

    const header = new TextEncoder().encode('From: a@x.example\r\nSubject: Big\r\n\r\n');
    const large = new Uint8Array(MAX_CACHED_BODY_BYTES + 1);
    large.fill(0x61);
    large.set(header);
    const largeFolder = await synced();
    const largeCalls = { select: 0, ensureSelected: 0, freshEnsureSelected: 0, fetchRaw: 0 };
    const largeRes = await fetchBodyAt(
      makeRun({ selectUidValidity: 7, bytes: large, calls: largeCalls }),
      largeFolder,
      copy,
      100,
      async () => [],
    );
    expect(largeRes.ok).toBe(true);
    expect(await largeFolder.getBody(1)).toBeNull();
  });
});
