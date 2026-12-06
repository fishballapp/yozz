import { afterEach, describe, expect, it, vi } from 'vitest';
import { createForwardEmailClient } from './index';

const client = createForwardEmailClient({ alias: 'no-reply@example.app', password: 'pw' });

const okFetch = () => vi.fn().mockResolvedValue(new Response(null, { status: 200 }));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createForwardEmailClient', () => {
  it('POSTs the provider wire shape with Basic auth from the alias', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({ to: 'driver@example.com', subject: 'hi', text: 'body' });

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.forwardemail.net/v1/emails');
    expect(init.headers.Authorization).toBe(`Basic ${btoa('no-reply@example.app:pw')}`);
    expect(JSON.parse(init.body)).toEqual({
      from: 'no-reply@example.app',
      to: 'driver@example.com',
      subject: 'hi',
      text: 'body',
    });
  });

  it('honours a display-name from and joins multiple recipients', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      from: 'Acme <no-reply@example.app>',
      to: ['a@example.com', 'b@example.com'],
      subject: 'hi',
      html: '<p>body</p>',
    });

    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toEqual({
      from: 'Acme <no-reply@example.app>',
      to: 'a@example.com, b@example.com',
      subject: 'hi',
      html: '<p>body</p>',
    });
  });

  it('rejects a body-less send before hitting the network', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await expect(client.send({ to: 'a@example.com', subject: 'hi' })).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards optional replyTo and rejects empty or multiline replyTo before hitting the network', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      to: 'yo@example.app',
      replyTo: 'user@example.com',
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({
      replyTo: 'user@example.com',
    });

    fetchMock.mockClear();
    await expect(
      client.send({ to: 'yo@example.app', replyTo: '', subject: 'hi', text: 'body' }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'yo@example.app',
        replyTo: 'user@example.com\r\nBcc: evil@example.com',
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards optional headers, omits empty headers object, and rejects invalid header names or values', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);

    await client.send({
      to: 'user@example.com',
      headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' },
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).toMatchObject({
      headers: { 'Auto-Submitted': 'auto-replied', 'X-Auto-Response-Suppress': 'All' },
    });

    fetchMock.mockClear();
    await client.send({
      to: 'user@example.com',
      headers: {},
      subject: 'hi',
      text: 'body',
    });
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1].body)).not.toHaveProperty('headers');

    fetchMock.mockClear();
    await expect(
      client.send({
        to: 'user@example.com',
        headers: { 'Bad Name': 'ok' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.com',
        headers: { 'Auto-Submitted': '' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.com',
        headers: { 'Auto-Submitted': 'auto-replied\r\nBcc: evil@example.com' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.com',
        headers: { Bcc: 'evil@example.com' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.com',
        headers: { 'Auto-Submitted': '   ' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    await expect(
      client.send({
        to: 'user@example.com',
        headers: { 'Auto-Submitted': 'ok\x00evil' },
        subject: 'hi',
        text: 'body',
      }),
    ).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws with status + body on a provider error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('quota', { status: 429 })));

    await expect(client.send({ to: 'a@example.com', subject: 'hi', text: 'x' })).rejects.toThrow(
      'forwardemail send failed: 429 quota',
    );
  });
});
