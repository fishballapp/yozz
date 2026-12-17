export type RelayTarget = { readonly hostname: string; readonly port: 993 | 465 };

const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const OCTET_PATTERN = /^(0|[1-9]\d{0,2})$/;
const HEXTET_PATTERN = /^[0-9a-fA-F]{1,4}$/;

const parseIpv4 = (address: string): number[] | null => {
  const octets = address.split('.');
  return octets.length === 4 &&
    octets.every(octet => OCTET_PATTERN.test(octet) && Number(octet) <= 255)
    ? octets.map(Number)
    : null;
};

const isPublicIpv4 = (firstOctet: number, secondOctet: number): boolean =>
  firstOctet > 0 &&
  firstOctet < 224 &&
  firstOctet !== 10 &&
  firstOctet !== 127 &&
  !(firstOctet === 100 && secondOctet >= 64 && secondOctet <= 127) &&
  !(firstOctet === 169 && secondOctet === 254) &&
  !(firstOctet === 172 && secondOctet >= 16 && secondOctet <= 31) &&
  !(firstOctet === 192 && secondOctet === 168);

const parseHextets = (parts: readonly string[]): number[] | null =>
  parts.every(part => HEXTET_PATTERN.test(part))
    ? parts.map(part => Number.parseInt(part, 16))
    : null;

const parseIpv6 = (rawAddress: string): number[] | null => {
  const lastColonIndex = rawAddress.lastIndexOf(':');
  if (lastColonIndex === -1) return null;

  const trailingSegment = rawAddress.slice(lastColonIndex + 1);
  const normalizedAddress = (() => {
    if (!trailingSegment.includes('.')) return rawAddress;
    const embeddedIpv4 = parseIpv4(trailingSegment);
    if (!embeddedIpv4) return null;
    const [octet0 = 0, octet1 = 0, octet2 = 0, octet3 = 0] = embeddedIpv4;
    const highHextet = ((octet0 << 8) | octet1).toString(16);
    const lowHextet = ((octet2 << 8) | octet3).toString(16);
    return `${rawAddress.slice(0, lastColonIndex)}:${highHextet}:${lowHextet}`;
  })();
  if (normalizedAddress === null) return null;

  const halves = normalizedAddress.split('::');
  if (halves.length > 2) return null;
  const [head, tail] = halves.map(half => (half ? parseHextets(half.split(':')) : []));
  if (!head || (tail === undefined ? head.length !== 8 : !tail || head.length + tail.length > 7)) {
    return null;
  }
  return tail
    ? [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail]
    : head;
};

export const isPublicIp = (address: string): boolean => {
  const trimmed = address.trim();
  const ipv4Octets = parseIpv4(trimmed);
  if (ipv4Octets) return isPublicIpv4(ipv4Octets[0] ?? 0, ipv4Octets[1] ?? 0);

  const ipv6Hextets = parseIpv6(trimmed);
  if (!ipv6Hextets || ipv6Hextets.length !== 8) return false;
  const [
    hextet0 = 0,
    hextet1 = 0,
    hextet2 = 0,
    hextet3 = 0,
    hextet4 = 0,
    hextet5 = 0,
    hextet6 = 0,
    hextet7 = 0,
  ] = ipv6Hextets;
  const hasLeadingZeroPrefix = (hextet0 | hextet1 | hextet2 | hextet3 | hextet4) === 0;
  if (hasLeadingZeroPrefix && hextet5 === 0 && hextet6 === 0 && hextet7 <= 1) return false;
  if (hasLeadingZeroPrefix && (hextet5 === 0xffff || hextet5 === 0)) {
    return isPublicIpv4((hextet6 >> 8) & 0xff, hextet6 & 0xff);
  }
  return (
    (hextet0 & 0xfe00) !== 0xfc00 && (hextet0 & 0xffc0) !== 0xfe80 && (hextet0 & 0xff00) !== 0xff00
  );
};

export const parseHostname = (rawHostname: string): string | null => {
  const hostname = rawHostname.trim().toLowerCase();
  return HOSTNAME_PATTERN.test(hostname) && !/\.\d+$/.test(hostname) ? hostname : null;
};

export const parseRelayTarget = (searchParams: URLSearchParams): RelayTarget | null => {
  const port = searchParams.get('port');
  const hostname = parseHostname(searchParams.get('host') ?? '');
  return hostname && (port === '993' || port === '465')
    ? { hostname, port: port === '993' ? 993 : 465 }
    : null;
};
