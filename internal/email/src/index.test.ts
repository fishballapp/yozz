import { afterEach, describe, expect, it, vi } from 'vitest';
import { createForwardEmailClient, isSuppressedRecipient } from './index';

const client = createForwardEmailClient({ alias: 'no-reply@example.app', password: 'pw' });

const okFetch = () => vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isSuppressedRecipient', () => {
  it.each([
    'crawlerrobo@gmail.com',
    'CRAWLERROBO@GMAIL.COM',
    'Robo Crawler <crawlerrobo@gmail.com>',
    'crawler.robo+play@gmail.com',
    'crawlerrobo@googlemail.com',
    'user@example.com',
    'user@sub.example.com',
    'user@example.com.',
    'user@example.org',
    'user@example.net',
    'user@foo.example',
    'user@example',
    'user@foo.test',
    'user@test',
    'user@foo.invalid',
    'user@invalid',
    'user@localhost',
    'user@sub.localhost',
    'user@example.com (work)',
    'Foo <a@example.com> (comment)',
    'nested (a (b, c) d) <crawlerrobo@gmail.com>',
  ])('suppresses %s', address => {
    expect(isSuppressedRecipient(address)).toBe(true);
  });

  it.each([
    'driver@example.app',
    'user@myexample.com',
    'user@contest.com',
    'user@notinvalid.org',
    'crawlerrobo@example.app',
    '"crawlerrobo@gmail.com" <real@example.app>',
    '"Foo (bar)" <real@example.app>',
    'alice@example.app (see jane@example.com, thanks)',
    '',
    'not-an-address',
    '@example.com',
  ])('allows %s', address => {
    expect(isSuppressedRecipient(address)).toBe(false);
  });
});

describe('createForwardEmailClient', () => {
  it('POSTs the provider wire shape with Basic auth from the alias', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({ to: 'driver@example.app', subject: 'hi', text: 'body' });

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.forwardemail.net/v1/emails');
    expect(init.headers.Authorization).toBe(`Basic ${btoa('no-reply@example.app:pw')}`);
    expect(JSON.parse(init.body)).toEqual({
      from: 'no-reply@example.app',
      to: 'driver@example.app',
      subject: 'hi',
      text: 'body',
    });
  });

  it('honours a display-name from and joins multiple recipients', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      from: 'Acme <no-reply@example.app>',
      to: ['a@example.app', 'b@example.app'],
      subject: 'hi',
      text: 'body',
      html: '<p>body</p>',
    });

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toEqual({
      from: 'Acme <no-reply@example.app>',
      to: 'a@example.app, b@example.app',
      subject: 'hi',
      text: 'body',
      html: '<p>body</p>',
    });
  });

  it('drops sends when all recipients are suppressed, without hitting the network', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({ to: 'crawlerrobo@gmail.com', subject: 'hi', text: 'body' });
    await client.send({
      to: ['user@example.com', 'qa@app.test', 'dead@foo.invalid'],
      subject: 'hi',
      text: 'body',
    });
    await client.send({
      to: 'Robo <crawler.robo+1@googlemail.com>, test@example.org',
      subject: 'hi',
      text: 'body',
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('strips suppressed recipients from mixed lists while preserving quoted display names', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      to: ['real@example.app', 'crawlerrobo@gmail.com', 'user@example.net'],
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body).to).toBe('real@example.app');

    fetchMock.mockClear();
    await client.send({
      to: '"Doe, Jane" <jane@example.app>, crawlerrobo@gmail.com, bob@foo.test',
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body).to).toBe('"Doe, Jane" <jane@example.app>');

    fetchMock.mockClear();
    await client.send({
      to: 'alice@example.app (see jane@example.com, thanks)',
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body).to).toBe(
      'alice@example.app (see jane@example.com, thanks)',
    );

    fetchMock.mockClear();
    await client.send({
      to: 'a@example.app,b@example.app',
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body).to).toBe('a@example.app,b@example.app');
  });

  it('does not suppress a deliverable send whose replyTo is suppressed', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      to: 'yo@example.app',
      replyTo: 'crawlerrobo@gmail.com',
      subject: 'feedback',
      text: 'xkslhn',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({
      to: 'yo@example.app',
      replyTo: 'crawlerrobo@gmail.com',
    });
  });

  it('validates input before dropping a suppressed recipient', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      client.send({ to: 'user@example.com', subject: 'hi', text: '   ', html: '<p>body</p>' }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({ to: 'crawlerrobo@gmail.com', replyTo: '', subject: 'hi', text: 'body' }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.com',
        messageId: 'receipt@example.app',
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@foo.test',
        headers: { Bcc: 'evil@example.app' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still surfaces provider errors for empty to instead of silently dropping', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('missing to', { status: 400 })));

    await expect(client.send({ to: [], subject: 'hi', text: 'body' })).rejects.toThrow(
      'forwardemail send failed: 400 missing to',
    );
  });

  it('forwards optional replyTo and rejects empty or multiline replyTo before hitting the network', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      to: 'yo@example.app',
      replyTo: 'user@example.app',
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({
      replyTo: 'user@example.app',
    });

    fetchMock.mockClear();
    await expect(
      client.send({ to: 'yo@example.app', replyTo: '', subject: 'hi', text: 'body' }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'yo@example.app',
        replyTo: 'user@example.app\r\nBcc: evil@example.app',
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards optional messageId, omits it when unset, and rejects malformed values before hitting the network', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    const validMessageId = '<receipt-0123456789abcdef@example.app>';
    await client.send({
      to: 'user@example.app',
      messageId: validMessageId,
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({
      messageId: validMessageId,
    });

    fetchMock.mockClear();
    const maxLengthMessageId = `<${'a'.repeat(986 - '<@example.app>'.length)}@example.app>`;
    expect(maxLengthMessageId).toHaveLength(986);
    await client.send({
      to: 'user@example.app',
      messageId: maxLengthMessageId,
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({
      messageId: maxLengthMessageId,
    });

    fetchMock.mockClear();
    await client.send({ to: 'user@example.app', subject: 'hi', text: 'body' });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).not.toHaveProperty('messageId');

    fetchMock.mockClear();
    const tooLongMessageId = `<${'a'.repeat(987 - '<@example.app>'.length)}@example.app>`;
    expect(tooLongMessageId).toHaveLength(987);
    const malformedMessageIds = [
      '',
      'receipt@example.app',
      '<receipt@example.app',
      'receipt@example.app>',
      '<>',
      '<a@b.example><c@d.example>',
      tooLongMessageId,
      ' <a@b.example>',
      '<a@b.example> ',
      '<a b@b.example>',
      '<a@b .example>',
      '<a@b.example>\r\nBcc: evil@example.app',
      '<a\r@b.example>',
      '<a\n@b.example>',
      '<a\x00@b.example>',
      '<a@b.example\x7f>',
      '<<a@b.example>>',
      '<a<b@c.example>',
      '<a@b>c.example>',
      '<a@b@c.example>',
      '<@b.example>',
      '<a@>',
      '<.a@b.example>',
      '<a.@b.example>',
      '<a..b@c.example>',
      '<a@.b.example>',
      '<a@b.example.>',
      '<a@b..example>',
      '<café@b.example>',
      '<a@b.exámple>',
    ];
    for (const invalidMessageId of malformedMessageIds) {
      await expect(
        client.send({
          to: 'user@example.app',
          messageId: invalidMessageId,
          subject: 'hi',
          text: 'body',
        }),
      ).rejects.toThrow(TypeError);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards optional headers, omits empty headers object, and rejects invalid header names or values', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      to: 'user@example.app',
      headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' },
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({
      headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' },
    });

    fetchMock.mockClear();
    await client.send({
      to: 'user@example.app',
      headers: {},
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).not.toHaveProperty('headers');

    fetchMock.mockClear();
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { 'Bad Name': 'ok' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { 'Auto-Submitted': '' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { 'Auto-Submitted': 'auto-replied\r\nBcc: evil@example.app' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { Bcc: 'evil@example.app' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { 'Message-ID': '<a@b.example>' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { 'message-id': '<a@b.example>' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { 'Auto-Submitted': '   ' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.app',
        headers: { 'Auto-Submitted': 'ok\x00evil' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws with status + body on a provider error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('quota', { status: 429 })));

    await expect(client.send({ to: 'a@example.app', subject: 'hi', text: 'x' })).rejects.toThrow(
      'forwardemail send failed: 429 quota',
    );
  });
});
