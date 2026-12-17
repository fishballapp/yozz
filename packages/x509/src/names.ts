import { sameBytes } from './bytes.ts';
import { DerScanner, UNIVERSAL_TAG } from './der.ts';
import type { AttributeTypeAndValue, Name } from './distinguished-name.ts';
import type { GeneralName, GeneralSubtree, NameConstraints } from './extensions.ts';
import type { PeerName } from './validator.ts';

/** Whether a name falls in a subtree; `null` when the two cannot be compared, which fails closed. */
type Verdict = boolean | null;
export type ConstraintState = {
  readonly permittedLevels: readonly (readonly GeneralSubtree[])[];
  readonly excluded: readonly GeneralSubtree[];
};
export const EMPTY_CONSTRAINTS: ConstraintState = { permittedLevels: [], excluded: [] };

const asciiDecoder = new TextDecoder('ascii', { fatal: true });
const STRING_DECODERS: Readonly<Record<number, TextDecoder>> = {
  [UNIVERSAL_TAG.utf8String]: new TextDecoder('utf-8', { fatal: true }),
  [UNIVERSAL_TAG.printableString]: asciiDecoder,
  [UNIVERSAL_TAG.teletexString]: asciiDecoder,
  [UNIVERSAL_TAG.ia5String]: asciiDecoder,
  [UNIVERSAL_TAG.bmpString]: new TextDecoder('utf-16be', { fatal: true }),
};

export const asciiLower = (text: string): string =>
  text.replace(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x20));

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const isHost = (host: string): boolean =>
  host.length > 0 &&
  host.length <= 253 &&
  host.split('.').every(label => label.length > 0 && label.length <= 63 && DNS_LABEL.test(label));

export const matchesDnsName = (presented: string, host: string): boolean => {
  const name = asciiLower(presented);
  const target = asciiLower(host);
  if (!isHost(target)) return false;
  if (!name.startsWith('*.')) return isHost(name) && name === target;
  const suffix = name.slice(2);
  if (!isHost(suffix) || !suffix.includes('.') || suffix.startsWith('xn--')) return false;
  const firstDot = target.indexOf('.');
  return firstDot > 0 && !target.startsWith('xn--') && target.slice(firstDot + 1) === suffix;
};

const parseIpv4Address = (text: string): Uint8Array | null => {
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (quad === null || /(^|\.)0\d/.test(text)) return null;
  const octets = quad.slice(1).map(Number);
  return octets.every(octet => octet <= 255) ? Uint8Array.from(octets) : null;
};

/** One side of an IPv6 address's `::` as octets; a dotted quad may close it. */
const parseIpv6Side = (side: string): readonly number[] | null => {
  if (side === '') return [];
  const groups = side.split(':');
  const lastGroup = groups.at(-1) ?? '';
  const isEndingInQuad = lastGroup.includes('.');
  const hexGroups = isEndingInQuad ? groups.slice(0, -1) : groups;
  if (!hexGroups.every(group => /^[0-9a-fA-F]{1,4}$/.test(group))) return null;
  const quad = isEndingInQuad ? parseIpv4Address(lastGroup) : [];
  if (quad === null) return null;
  return [
    ...hexGroups.flatMap(group => {
      const word = Number.parseInt(group, 16);
      return [word >> 8, word & 0xff];
    }),
    ...quad,
  ];
};

export const parseIpAddress = (text: string): Uint8Array | null => {
  if (!text.includes(':')) return parseIpv4Address(text);
  const sides = text.split('::');
  if (sides.length > 2) return null;
  const [leftSide = '', rightSide] = sides;
  const left = parseIpv6Side(leftSide);
  const right = parseIpv6Side(rightSide ?? '');
  if (left === null || right === null) return null;
  const octetCount = left.length + right.length;
  // `::` stands for at least one group.
  if (rightSide === undefined ? octetCount !== 16 : octetCount > 14) return null;
  const address = new Uint8Array(16);
  address.set(left, 0);
  address.set(right, 16 - right.length);
  return address;
};

export const matchesPeerName = (
  subjectAltNames: readonly GeneralName[],
  expected: PeerName,
): boolean => {
  if (expected.kind === 'ip') {
    const address = parseIpAddress(expected.value);
    return (
      address !== null &&
      subjectAltNames.some(name => name.kind === 'ip' && sameBytes(name.bytes, address))
    );
  }
  return subjectAltNames.some(
    name => name.kind === 'dns' && matchesDnsName(name.value, expected.value),
  );
};

const isDnsNameWithin = (name: string, constraint: string): Verdict => {
  const target = asciiLower(name);
  const base = asciiLower(constraint);
  if (base === '') return true;
  if (base.startsWith('.')) return null;
  return isHost(target) && (target === base || target.endsWith(`.${base}`));
};

const isUriWithin = (uri: string, constraint: string): Verdict => {
  const authority = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(uri)?.[1];
  if (authority === undefined) return null;
  const hostAndPort = authority.split('@').at(-1) ?? '';
  const host = /^\[(.+)\]/.exec(hostAndPort)?.[1] ?? hostAndPort.split(':')[0];
  if (!host || parseIpAddress(host) !== null) return null;
  const target = asciiLower(host);
  const base = asciiLower(constraint);
  if (!isHost(target) || base === '') return null;
  return base.startsWith('.') ? target.endsWith(base) : target === base;
};

const isMailboxWithin = (mailbox: string, constraint: string): Verdict => {
  const host = mailbox.split('@').at(-1);
  if (!host || constraint === '') return null;
  const target = asciiLower(host);
  if (constraint.includes('@')) {
    const [constraintLocalPart, constraintHost = ''] = constraint.split('@');
    return mailbox.split('@')[0] === constraintLocalPart && target === asciiLower(constraintHost);
  }
  const base = asciiLower(constraint);
  return base.startsWith('.') ? target.endsWith(base) : target === base;
};

/** An iPAddress constraint is the network address followed by its mask. */
const isIpAddressWithin = (address: Uint8Array, constraint: Uint8Array): Verdict => {
  if (constraint.length !== address.length * 2) {
    return constraint.length === 8 || constraint.length === 32 ? false : null;
  }
  return address.every((octet, i) => {
    const mask = constraint[address.length + i] ?? 0;
    return (octet & mask) === ((constraint[i] ?? 0) & mask);
  });
};

/** The attribute as text to compare, or `null` for one with no text form we decode. */
const canonicalAttribute = ({ oid, valueDer }: AttributeTypeAndValue): string | null => {
  try {
    const scanner = new DerScanner(valueDer);
    scanner.scanTlv(0, valueDer.length, 0);
    const { tagNumber, contentStart, contentEnd } = scanner;
    const decoder = contentEnd === valueDer.length ? STRING_DECODERS[tagNumber] : undefined;
    if (decoder === undefined) return null;
    const text = decoder.decode(valueDer.subarray(contentStart, contentEnd));
    return `${oid}=${text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()}`;
  } catch {
    return null;
  }
};

const isDirectoryNameWithin = (subject: Name, constraint: Name): Verdict => {
  const constraintRdns = constraint.relativeDistinguishedNames;
  const subjectRdns = subject.relativeDistinguishedNames;
  if (constraintRdns.length > subjectRdns.length) return false;
  for (const [index, constraintRdn] of constraintRdns.entries()) {
    const subjectRdn = subjectRdns[index];
    if (subjectRdn === undefined || constraintRdn.length !== subjectRdn.length) return false;
    const constraintAttributes = constraintRdn.map(canonicalAttribute).sort();
    const subjectAttributes = subjectRdn.map(canonicalAttribute).sort();
    if (constraintAttributes.includes(null) || subjectAttributes.includes(null)) return null;
    if (constraintAttributes.some((attribute, i) => attribute !== subjectAttributes[i])) {
      return false;
    }
  }
  return true;
};

/** A wildcard stands for every name under its suffix: permitted needs all of them, excluded any. */
const isWildcardWithin = (suffix: string, constraint: string, isExcluded: boolean): Verdict => {
  const isSuffixWithin = isDnsNameWithin(suffix, constraint);
  if (!isExcluded) return isSuffixWithin;
  const isConstraintWithin = isDnsNameWithin(constraint, suffix);
  return isSuffixWithin === null || isConstraintWithin === null
    ? null
    : isSuffixWithin || isConstraintWithin;
};

const isWithinSubtree = (name: GeneralName, base: GeneralName, isExcluded: boolean): Verdict => {
  if (name.kind !== base.kind) return false;
  if (name.kind === 'dns' && base.kind === 'dns') {
    return name.value.startsWith('*.')
      ? isWildcardWithin(name.value.slice(2), base.value, isExcluded)
      : isDnsNameWithin(name.value, base.value);
  }
  if (name.kind === 'ip' && base.kind === 'ip') return isIpAddressWithin(name.bytes, base.bytes);
  if (name.kind === 'rfc822' && base.kind === 'rfc822') {
    return isMailboxWithin(name.value, base.value);
  }
  if (name.kind === 'directory' && base.kind === 'directory') {
    return isDirectoryNameWithin(name.name, base.name);
  }
  if (name.kind === 'uri' && base.kind === 'uri') return isUriWithin(name.value, base.value);
  return null;
};

export const addConstraints = (
  state: ConstraintState,
  added: NameConstraints | null,
): ConstraintState =>
  added === null
    ? state
    : {
        permittedLevels:
          added.permitted.length === 0
            ? state.permittedLevels
            : [...state.permittedLevels, added.permitted],
        excluded: [...state.excluded, ...added.excluded],
      };

/** Names times constraints is the issuer's to choose, so the comparisons are bounded. */
const MAX_COMPARISONS = 250_000;

export const violatesConstraints = (
  names: readonly GeneralName[],
  { excluded, permittedLevels }: ConstraintState,
): boolean => {
  if (excluded.length === 0 && permittedLevels.length === 0) return false;
  let remainingComparisons = MAX_COMPARISONS;
  const permittedByKind = permittedLevels.map(level => Map.groupBy(level, ({ base }) => base.kind));
  for (const name of names) {
    for (const { base } of excluded) {
      if (remainingComparisons-- <= 0 || isWithinSubtree(name, base, true) !== false) return true;
    }
    for (const byKind of permittedByKind) {
      const isPermitted =
        byKind
          .get(name.kind)
          ?.some(
            ({ base }) => remainingComparisons-- > 0 && isWithinSubtree(name, base, false) === true,
          ) ?? true;
      if (!isPermitted) return true;
    }
  }
  return false;
};
