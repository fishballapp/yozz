import { expect, it } from 'vitest';
import { clientIpKey } from '../src/rate-limit.ts';

it('buckets a client by its IPv4 address or IPv6 /64 prefix, and all unidentified clients together', () => {
  const headerOf = (ip: string | undefined) =>
    new Headers(ip === undefined ? {} : { 'cf-connecting-ip': ip });

  for (const [ip, key] of [
    ['2001:db8::1', '2001:0db8:0000:0000::/64'],
    ['2001:db8:abcd:1234:5678:9abc:def0:1234', '2001:0db8:abcd:1234::/64'],
    ['2001:DB8:ABCD:1234::1', '2001:0db8:abcd:1234::/64'],
    ['2001:db8:abcd:1234::ffff', '2001:0db8:abcd:1234::/64'],
    ['2001:db8:abcd:1234:1:2:3:4', '2001:0db8:abcd:1234::/64'],
    ['198.51.100.77', '198.51.100.77'],
    [undefined, 'no-client-ip'],
    ['', 'no-client-ip'],
    ['   ', 'no-client-ip'],
  ] as const) {
    expect(clientIpKey(headerOf(ip)), String(ip)).toBe(key);
  }
});
