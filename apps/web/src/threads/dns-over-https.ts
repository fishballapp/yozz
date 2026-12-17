import type { TxtLookup } from '@yozz.app/mail/threads/dkim';
import { z } from 'zod';

const answerSchema = z.object({
  Status: z.number(),
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

const recordOf = (data: string) =>
  Array.from(data.matchAll(/"((?:[^"\\]|\\.)*)"/g), ([, text = '']) =>
    text.replace(/\\(\d{3}|.)/g, (_, escaped: string) =>
      escaped.length === 3 ? String.fromCharCode(Number(escaped)) : escaped,
    ),
  ).join('');

const queryTxt = async (
  fetchDoh: typeof fetch,
  name: string,
): Promise<readonly string[] | null> => {
  try {
    const url = new URL('https://cloudflare-dns.com/dns-query');
    url.searchParams.set('name', name);
    url.searchParams.set('type', 'TXT');
    const res = await fetchDoh(url, {
      headers: { accept: 'application/dns-json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const answer = answerSchema.parse(await res.json());
    if (answer.Status === 3) return [];
    if (answer.Status !== 0) return null;
    return (answer.Answer ?? [])
      .filter(({ type }) => type === 16)
      .map(({ data }) => recordOf(data));
  } catch {
    return null;
  }
};

export const createTxtLookup = (fetchDoh: typeof fetch = fetch, now = Date.now): TxtLookup => {
  const answers = new Map<
    string,
    { expiresAt: number; records: Promise<readonly string[] | null> }
  >();
  let unreachableUntil = 0;
  const reachingFetch: typeof fetch = async (input, init) => {
    try {
      return await fetchDoh(input, init);
    } catch (error) {
      unreachableUntil = now() + 60_000;
      throw error;
    }
  };
  return async name => {
    const known = answers.get(name);
    if (known !== undefined && known.expiresAt > now()) return known.records;
    if (unreachableUntil > now()) return null;
    const entry = { expiresAt: now() + 600_000, records: queryTxt(reachingFetch, name) };
    answers.set(name, entry);
    const found = await entry.records;
    if (found === null) entry.expiresAt = now() + 60_000;
    return found;
  };
};
