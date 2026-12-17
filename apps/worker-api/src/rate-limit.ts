import { rejectRequest } from './http.ts';

const IPV6_HEXTETS = 8;
const IPV6_PREFIX_HEXTETS = 4;

/**
 * The rate-limit bucket of the connecting client. IPv6 clients are grouped by their `/64`, so one
 * host cannot escape its limit by rotating interface ids.
 */
export const clientIpKey = (headers: Headers): string => {
  const ip = headers.get('cf-connecting-ip')?.trim();
  if (!ip) return 'no-client-ip';
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.split('::');
  const leading = head ? head.split(':') : [];
  const trailing = tail ? tail.split(':') : [];
  const elidedCount =
    tail === undefined ? 0 : Math.max(0, IPV6_HEXTETS - leading.length - trailing.length);
  const prefix = [...leading, ...Array.from({ length: elidedCount }, () => '0'), ...trailing]
    .slice(0, IPV6_PREFIX_HEXTETS)
    .map(hextet => hextet.toLowerCase().padStart(4, '0'));
  return `${prefix.join(':')}::/64`;
};

/** Spends one of `binding`'s requests for `key`, refusing the request once they are spent. */
export const requireRateLimit = async (binding: RateLimit, key: string) => {
  const { success } = await binding.limit({ key });
  if (!success) rejectRequest(429, 'Rate limit exceeded', 'RATE_LIMITED');
};
