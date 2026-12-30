import { z } from 'zod';
import { isPublicIp } from './target.ts';

const DNS_RECORD_TYPE_A = 1;
const DNS_RECORD_TYPE_AAAA = 28;
const DNS_RCODE_NOERROR = 0;
const DNS_RCODE_NXDOMAIN = 3;

export const DNS_LOOKUP_TIMEOUT_MS = 5_000;

const DnsAnswerSchema = z.object({ type: z.number(), data: z.string() });
const DnsResponseSchema = z.object({
  Status: z.number(),
  Answer: z.array(DnsAnswerSchema).optional(),
});

export type DnsAnswer = z.output<typeof DnsAnswerSchema>;
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type DnsQueryResult =
  | {
      readonly status: 'ok';
      readonly dnsStatus: typeof DNS_RCODE_NOERROR | typeof DNS_RCODE_NXDOMAIN;
      readonly answers: readonly DnsAnswer[];
    }
  | { readonly status: 'dns-error'; readonly dnsStatus: number }
  | { readonly status: 'failed'; readonly error: string };

export type ResolvePublicAddressResult =
  | { readonly status: 'ok'; readonly address: string }
  | { readonly status: 'host-not-found'; readonly error?: string }
  | { readonly status: 'not-public' }
  | { readonly status: 'lookup-failed'; readonly error: string };

type DnsQueryOptions = {
  readonly fetchFn?: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

const combineSignal = (signal?: AbortSignal, timeoutMs?: number): AbortSignal | undefined => {
  if (signal !== undefined && timeoutMs !== undefined) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  }
  if (signal !== undefined) return signal;
  return timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
};

export const queryDns = async (
  name: string,
  type: 'A' | 'AAAA' | 'MX' | 'SRV',
  { fetchFn = fetch, timeoutMs, signal }: DnsQueryOptions = {},
): Promise<DnsQueryResult> => {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`;
  const requestSignal = combineSignal(signal, timeoutMs);
  try {
    const response = await fetchFn(url, {
      headers: { accept: 'application/dns-json' },
      ...(requestSignal !== undefined && { signal: requestSignal }),
    });
    if (!response.ok) return { status: 'failed', error: `DNS HTTP ${response.status}` };
    const parsed = DnsResponseSchema.safeParse(await response.json());
    if (!parsed.success) return { status: 'failed', error: 'Malformed DNS response' };
    const { Status: dnsStatus, Answer: answers } = parsed.data;
    if (dnsStatus !== DNS_RCODE_NOERROR && dnsStatus !== DNS_RCODE_NXDOMAIN) {
      return { status: 'dns-error', dnsStatus };
    }
    return { status: 'ok', dnsStatus, answers: answers ?? [] };
  } catch (error) {
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

export const resolvePublicAddress = async (
  hostname: string,
  { fetchFn = fetch, timeoutMs = DNS_LOOKUP_TIMEOUT_MS, signal }: DnsQueryOptions = {},
): Promise<ResolvePublicAddressResult> => {
  const ipv4Query = await queryDns(hostname, 'A', { fetchFn, timeoutMs, signal });
  if (ipv4Query.status === 'failed') {
    return { status: 'lookup-failed', error: ipv4Query.error };
  }
  if (ipv4Query.status === 'dns-error') {
    return { status: 'host-not-found', error: `DNS status ${ipv4Query.dnsStatus}` };
  }
  if (ipv4Query.dnsStatus === DNS_RCODE_NXDOMAIN) {
    return { status: 'host-not-found' };
  }
  // Filter to A records so a bare CNAME pointing at an IPv6-only host still falls through to AAAA.
  const ipv4Addresses = ipv4Query.answers
    .filter(answer => answer.type === DNS_RECORD_TYPE_A)
    .map(answer => answer.data);
  const publicIpv4 = ipv4Addresses.find(isPublicIp);
  if (publicIpv4 !== undefined) return { status: 'ok', address: publicIpv4 };
  if (ipv4Addresses.length > 0) return { status: 'not-public' };

  const ipv6Query = await queryDns(hostname, 'AAAA', { fetchFn, timeoutMs, signal });
  if (ipv6Query.status === 'failed') {
    return { status: 'lookup-failed', error: ipv6Query.error };
  }
  if (ipv6Query.status === 'dns-error') {
    return { status: 'host-not-found', error: `DNS status ${ipv6Query.dnsStatus}` };
  }
  const ipv6Addresses = ipv6Query.answers
    .filter(answer => answer.type === DNS_RECORD_TYPE_AAAA)
    .map(answer => answer.data);
  const publicIpv6 = ipv6Addresses.find(isPublicIp);
  if (publicIpv6 !== undefined) return { status: 'ok', address: publicIpv6 };
  return ipv6Addresses.length > 0 ? { status: 'not-public' } : { status: 'host-not-found' };
};
