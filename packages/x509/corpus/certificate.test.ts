/**
 * Field-for-field against OpenSSL, through the sub-commands that emit something exact: `-pubkey`,
 * `-serial`, `-startdate`, `-enddate`, `-nameopt RFC2253,oid`. `-ext` is text and the weak half.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { derFromPem } from '../harness/pem.ts';
import { LIMBO_CACHE } from '../harness/pin.ts';
import { decodeCertificate } from '../src/certificate.ts';
import { decodeDer } from '../src/der.ts';
import type { Name } from '../src/distinguished-name.ts';
import { CERTS_DIR, loadCorpus } from './load.ts';

const corpus = await loadCorpus();

const hasOpenssl = ((): boolean => {
  try {
    return execFileSync('openssl', ['version'], { encoding: 'utf8' }).startsWith('OpenSSL');
  } catch {
    return false;
  }
})();

const openssl = (file: string, ...args: string[]): string =>
  execFileSync(
    'openssl',
    ['x509', '-in', join(CERTS_DIR, file), '-inform', 'DER', '-noout', ...args],
    {
      encoding: 'utf8',
    },
  );

/** RFC 2253 as OpenSSL writes it: RDNs most-specific first, `+` inside one RDN. */
const STRING_DECODERS: Readonly<Record<number, string>> = { 12: 'utf-8', 19: 'ascii', 22: 'ascii' };

const renderRfc2253 = (name: Name): string =>
  [...name.relativeDistinguishedNames]
    .reverse()
    .map(rdn =>
      rdn
        .map(({ oid, valueDer }) => {
          const value = decodeDer(valueDer);
          const encoding = STRING_DECODERS[value.tagNumber];
          if (encoding === undefined) {
            throw new Error(`no decoder for string tag ${value.tagNumber}`);
          }
          const text = new TextDecoder(encoding).decode(value.content);
          const escaped = text
            .replace(/([,+"\\<>;])/g, '\\$1')
            .replace(/^([#\s])/, '\\$1')
            .replace(/(\s)$/, '\\$1');
          return `${oid}=${escaped}`;
        })
        .join('+'),
    )
    .join(',');

const spkiFromPem = (pem: string): Uint8Array =>
  new Uint8Array(
    Buffer.from(pem.replace(/-----(BEGIN|END) PUBLIC KEY-----/g, '').replace(/\s+/g, ''), 'base64'),
  );

type FieldMismatch = {
  readonly file: string;
  readonly field: string;
  readonly actual: unknown;
  readonly expected: unknown;
};

/** Records a disagreement instead of throwing, so one run names every certificate and field that differs. */
const compareField = (
  mismatches: FieldMismatch[],
  file: string,
  field: string,
  actual: unknown,
  expected: unknown,
): void => {
  if (isDeepStrictEqual(actual, expected)) return;
  mismatches.push({ file, field, actual, expected });
};

describe.skipIf(!hasOpenssl)('field-for-field against OpenSSL', () => {
  it('decodes every corpus certificate to the fields OpenSSL prints', () => {
    const mismatches: FieldMismatch[] = [];
    for (const { file, der } of corpus) {
      const certificate = decodeCertificate(der);
      const compare = (field: string, actual: unknown, expected: unknown): void =>
        compareField(mismatches, file, field, actual, expected);

      compare(
        'version',
        `${certificate.version}`,
        openssl(file, '-text').match(/Version: (\d)/)?.[1] ?? 'no version printed',
      );

      // OpenSSL prints the serial as hex of the ENCODED integer, sign included.
      const serialHex = openssl(file, '-serial').trim().replace('serial=', '');
      compare('serialNumber', certificate.serialNumber, BigInt(`0x${serialHex}`));

      // OpenSSL prints `Jan  1 00:00:00 2024 GMT`, which only `Date.parse` reads.
      compare(
        'notBefore',
        certificate.notBefore.epochMilliseconds,
        // biome-ignore lint/plugin/no-date: OpenSSL prints this date as 'Mon DD HH:MM:SS YYYY GMT', which Temporal cannot parse.
        Date.parse(openssl(file, '-startdate').trim().replace('notBefore=', '')),
      );
      compare(
        'notAfter',
        certificate.notAfter.epochMilliseconds,
        // biome-ignore lint/plugin/no-date: OpenSSL prints this date as 'Mon DD HH:MM:SS YYYY GMT', which Temporal cannot parse.
        Date.parse(openssl(file, '-enddate').trim().replace('notAfter=', '')),
      );

      compare(
        'issuer',
        renderRfc2253(certificate.issuer),
        openssl(file, '-issuer', '-nameopt', 'RFC2253,oid,-esc_msb').trim().replace('issuer=', ''),
      );
      compare(
        'subject',
        renderRfc2253(certificate.subject),
        openssl(file, '-subject', '-nameopt', 'RFC2253,oid,-esc_msb')
          .trim()
          .replace('subject=', ''),
      );

      compare(
        'subjectPublicKeyInfo',
        [...certificate.subjectPublicKeyInfo.der],
        [...spkiFromPem(openssl(file, '-pubkey'))],
      );
    }
    expect(mismatches).toEqual([]);
  }, 60_000);

  it('decodes every corpus certificate to the extensions OpenSSL prints', () => {
    const mismatches: FieldMismatch[] = [];
    for (const { file, der } of corpus) {
      const { extensions } = decodeCertificate(der);
      const text = openssl(file, '-text');
      const compare = (field: string, actual: unknown, expected: unknown): void =>
        compareField(mismatches, file, field, actual, expected);

      const printed = (name: string): string | null => {
        const match = text.match(new RegExp(`X509v3 ${name}:( critical)? *\\n((?: {16}.*\\n)+)`));
        return match?.[2]?.trim() ?? null;
      };
      const isPrintedCritical = (name: string): boolean =>
        new RegExp(`X509v3 ${name}: critical`).test(text);

      const basicConstraints = printed('Basic Constraints');
      compare(
        'basicConstraints.isCa',
        extensions.basicConstraints?.value.isCa ?? null,
        basicConstraints === null ? null : basicConstraints.startsWith('CA:TRUE'),
      );
      const printedPathLength = basicConstraints?.match(/pathlen:(\d+)/)?.[1];
      compare(
        'basicConstraints.maximumPathLength',
        extensions.basicConstraints?.value.maximumPathLength ?? null,
        printedPathLength === undefined ? null : Number(printedPathLength),
      );
      if (extensions.basicConstraints !== null) {
        compare(
          'basicConstraints.isCritical',
          extensions.basicConstraints.isCritical,
          isPrintedCritical('Basic Constraints'),
        );
      }

      // OpenSSL prints SANs as `DNS:a, DNS:b, IP Address:1.2.3.4`.
      const printedDnsNames = (printed('Subject Alternative Name') ?? '')
        .split(/,\s*/)
        .flatMap(entry => (entry.startsWith('DNS:') ? [entry.slice(4)] : []));
      compare(
        'subjectAltName.dns',
        (extensions.subjectAltName?.value ?? []).flatMap(name =>
          name.kind === 'dns' ? [name.value] : [],
        ),
        printedDnsNames,
      );

      compare(
        'subjectKeyIdentifier present',
        extensions.subjectKeyIdentifier !== null,
        printed('Subject Key Identifier') !== null,
      );
      compare(
        'nameConstraints present',
        extensions.nameConstraints !== null,
        printed('Name Constraints') !== null,
      );
    }
    expect(mismatches).toEqual([]);
  }, 60_000);
});

/** Over-rejection is what no unit test can see. A certificate we reject must belong to a case limbo expects to fail. */
describe.skipIf(!existsSync(LIMBO_CACHE))('over-rejection across x509-limbo', () => {
  it('refuses no certificate belonging to a testcase that expects SUCCESS', async () => {
    const { testcases } = z
      .object({
        testcases: z.array(
          z.object({
            id: z.string(),
            expected_result: z.enum(['SUCCESS', 'FAILURE']),
            trusted_certs: z.array(z.string()),
            untrusted_intermediates: z.array(z.string()),
            peer_certificate: z.string(),
          }),
        ),
      })
      .parse(JSON.parse(await readFile(LIMBO_CACHE, 'utf8')));

    const overRejected = testcases.flatMap(testcase => {
      if (testcase.expected_result !== 'SUCCESS') return [];
      return [
        ...testcase.trusted_certs,
        ...testcase.untrusted_intermediates,
        testcase.peer_certificate,
      ]
        .flatMap(derFromPem)
        .flatMap(der => {
          try {
            decodeCertificate(der);
            return [];
          } catch (error) {
            return [`${testcase.id}: ${String(error)}`];
          }
        });
    });
    expect(overRejected).toEqual([]);
  }, 120_000);
});
