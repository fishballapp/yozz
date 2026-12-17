import { describe, expect, it } from 'vitest';
import { asciiToString, stringToBytes } from './bytes.ts';
import { createImapClient } from './client.ts';

/** A client whose server answers each line it is sent with the text `answers` holds for it. */
const connect = async (answers: Readonly<Record<string, string>>) => {
  const incoming = new TransformStream<Uint8Array, Uint8Array>(undefined, undefined, {
    highWaterMark: 16,
  });
  const reader = incoming.readable.getReader();
  const writer = incoming.writable.getWriter();
  const say = (text: string) => writer.write(stringToBytes(text));
  const sent: string[] = [];
  const client = createImapClient({
    read: async () => (await reader.read()).value ?? null,
    write: async bytes => {
      const line = asciiToString(bytes).trimEnd();
      sent.push(line);
      const answer = answers[line];
      if (answer !== undefined) void say(answer);
    },
  });
  void say('* OK [CAPABILITY IMAP4rev1 IDLE] ready\r\n');
  await client.greeting();
  return { client, sent };
};

describe('IDLE', () => {
  it('sends DONE once however often, and however early, it is asked to stop', async () => {
    const { client, sent } = await connect({
      'A0001 IDLE': '+ idling\r\n',
      DONE: 'A0001 OK done\r\n',
    });
    const idle = client.idle();
    const results = await Promise.all([idle.done(), idle.done()]);
    results.push(await idle.done());
    expect(results).toEqual(Array.from({ length: 3 }, () => ({ ok: true, value: undefined })));
    expect(sent).toEqual(['A0001 IDLE', 'DONE']);
  });

  it.each([
    ['a second continuation', '+ a\r\n+ b\r\n', 'Unexpected continuation while IDLE'],
    [
      'a completion nobody asked for',
      '+ a\r\nA0001 OK\r\n',
      'Tagged response while IDLE before DONE',
    ],
    ['a completion with no continuation', 'A0001 OK\r\n', 'IDLE completed without a continuation'],
  ])('closes the connection on %s', async (_, answer, detail) => {
    const { client, sent } = await connect({ 'A0001 IDLE': answer });
    const idle = client.idle();
    expect(await idle.ended).toEqual({ ok: false, reason: { kind: 'protocol', detail } });
    expect(await idle.done()).toEqual(await idle.ended);
    expect(await client.noop()).toEqual({ ok: false, reason: { kind: 'closed' } });
    expect(sent).toEqual(['A0001 IDLE']);
  });
});
