import { z } from 'zod';
import { isPublicIp } from './target.ts';

const DNS_RECORD_TYPE_A = 1;
const DNS_RECORD_TYPE_AAAA = 28;

const DnsResponseSchema = z.object({
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const queryDns = async (
  name: string,
  type: 'A' | 'AAAA' | 'MX' | 'SRV',
  fetchFn: FetchLike = fetch,
  timeoutMs?: number,
) => {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`;
  const init = {
    headers: { accept: 'application/dns-json' },
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  };
  try {
    const response = await fetchFn(url, init);
    const parsed = response.ok ? DnsResponseSchema.safeParse(await response.json()) : null;
    return parsed?.success ? (parsed.data.Answer ?? []) : [];
  } catch {
    return [];
  }
};

export const resolvePublicAddress = async (hostname: string): Promise<string | null> => {
  const ipv4Answers = await queryDns(hostname, 'A');
  const publicIpv4 = ipv4Answers.find(
    answer => answer.type === DNS_RECORD_TYPE_A && isPublicIp(answer.data),
  )?.data;
  if (publicIpv4 || ipv4Answers.length > 0) return publicIpv4 ?? null;

  const ipv6Answers = await queryDns(hostname, 'AAAA');
  return (
    ipv6Answers.find(answer => answer.type === DNS_RECORD_TYPE_AAAA && isPublicIp(answer.data))
      ?.data ?? null
  );
};
