import { type DerNode, decodeDer, decodeOid, ecdsaDerToP1363 } from '@yozz.app/x509';
import { concat, toBufferSource, utf8Encoder } from './bytes.ts';
import {
  type AlertDescription,
  type NamedGroup,
  SIGNATURE_SCHEMES,
  TLS_1_2_SIGNATURE_SCHEMES,
} from './wire.ts';

export const PUBLIC_KEY_OIDS = {
  rsa: '1.2.840.113549.1.1.1',
  ec: '1.2.840.10045.2.1',
  ed25519: '1.3.101.112',
} as const;
const P256_CURVE_OID = '1.2.840.10045.3.1.7';
const P384_CURVE_OID = '1.3.132.0.34';

/** RFC 9846 §4.5.2: what a CertificateVerify signs, ahead of the transcript hash. */
const CERTIFICATE_VERIFY_PREFIX = concat(
  new Uint8Array(64).fill(0x20),
  utf8Encoder.encode('TLS 1.3, server CertificateVerify'),
  Uint8Array.of(0),
);

const SEQUENCE_TAG = 16;
const OID_TAG = 6;
const isSequence = (node: DerNode): node is Extract<DerNode, { readonly isConstructed: true }> =>
  node.tagClass === 'universal' && node.tagNumber === SEQUENCE_TAG && node.isConstructed;

/** `undefined` for an SPKI that does not parse, down to the content of its OIDs. */
const readSpkiAlgorithm = (spkiDer: Uint8Array) => {
  try {
    const spki = decodeDer(spkiDer);
    const algorithm = isSequence(spki) ? spki.children[0] : undefined;
    if (algorithm === undefined || !isSequence(algorithm)) return undefined;
    const [oid, parameters] = algorithm.children;
    if (oid === undefined) return undefined;
    const isNamedCurve = parameters?.tagClass === 'universal' && parameters.tagNumber === OID_TAG;
    return { oid: decodeOid(oid), curveOid: isNamedCurve ? decodeOid(parameters) : undefined };
  } catch {
    return undefined;
  }
};

type SchemeSpec = {
  readonly requiredOid: string;
  readonly requiredCurveOid?: string;
  readonly importParams: RsaHashedImportParams | EcKeyImportParams | AlgorithmIdentifier;
  readonly verifyParams: RsaPssParams | EcdsaParams | AlgorithmIdentifier;
  readonly ecdsaScalarLength?: 32 | 48;
  readonly tls13Allowed?: true;
};

const rsaPss = (hash: string, saltLength: number): SchemeSpec => ({
  requiredOid: PUBLIC_KEY_OIDS.rsa,
  importParams: { name: 'RSA-PSS', hash },
  verifyParams: { name: 'RSA-PSS', saltLength },
  tls13Allowed: true,
});
const rsaPkcs1 = (hash: string): SchemeSpec => ({
  requiredOid: PUBLIC_KEY_OIDS.rsa,
  importParams: { name: 'RSASSA-PKCS1-v1_5', hash },
  verifyParams: { name: 'RSASSA-PKCS1-v1_5' },
});
const ecdsa = (
  requiredCurveOid: string,
  namedCurve: string,
  hash: string,
  ecdsaScalarLength: 32 | 48,
): SchemeSpec => ({
  requiredOid: PUBLIC_KEY_OIDS.ec,
  requiredCurveOid,
  importParams: { name: 'ECDSA', namedCurve },
  verifyParams: { name: 'ECDSA', hash },
  ecdsaScalarLength,
  tls13Allowed: true,
});

/**
 * An ECDSA row's curve binds TLS 1.3 alone: under TLS 1.2 the code names a hash only (RFC 5246
 * §7.4.1.4.1). An id-RSASSA-PSS key belongs to `rsa_pss_pss_*`, which is not offered.
 */
const SCHEME_SPECS: Readonly<Record<number, SchemeSpec>> = {
  [SIGNATURE_SCHEMES.rsa_pss_rsae_sha256]: rsaPss('SHA-256', 32),
  [SIGNATURE_SCHEMES.rsa_pss_rsae_sha384]: rsaPss('SHA-384', 48),
  [SIGNATURE_SCHEMES.rsa_pss_rsae_sha512]: rsaPss('SHA-512', 64),
  [SIGNATURE_SCHEMES.ecdsa_secp256r1_sha256]: ecdsa(P256_CURVE_OID, 'P-256', 'SHA-256', 32),
  [SIGNATURE_SCHEMES.ecdsa_secp384r1_sha384]: ecdsa(P384_CURVE_OID, 'P-384', 'SHA-384', 48),
  [SIGNATURE_SCHEMES.ed25519]: {
    requiredOid: PUBLIC_KEY_OIDS.ed25519,
    importParams: { name: 'Ed25519' },
    verifyParams: { name: 'Ed25519' },
    tls13Allowed: true,
  },
  [TLS_1_2_SIGNATURE_SCHEMES.rsa_pkcs1_sha256]: rsaPkcs1('SHA-256'),
  [TLS_1_2_SIGNATURE_SCHEMES.rsa_pkcs1_sha384]: rsaPkcs1('SHA-384'),
  [TLS_1_2_SIGNATURE_SCHEMES.rsa_pkcs1_sha512]: rsaPkcs1('SHA-512'),
};

const ECDSA_CURVES: Readonly<
  Record<
    string,
    {
      readonly group: NamedGroup;
      readonly namedCurve: 'P-256' | 'P-384';
      readonly scalarLength: 32 | 48;
    }
  >
> = {
  [P256_CURVE_OID]: { group: 'secp256r1', namedCurve: 'P-256', scalarLength: 32 },
  [P384_CURVE_OID]: { group: 'secp384r1', namedCurve: 'P-384', scalarLength: 48 },
};

export const spkiEcNamedGroup = (spkiDer: Uint8Array): NamedGroup | undefined => {
  const algorithm = readSpkiAlgorithm(spkiDer);
  return algorithm?.oid === PUBLIC_KEY_OIDS.ec && algorithm.curveOid !== undefined
    ? ECDSA_CURVES[algorithm.curveOid]?.group
    : undefined;
};

export type ImportKeyResult =
  | { readonly ok: true; readonly key: CryptoKey }
  | { readonly ok: false; readonly description: AlertDescription };
export type VerifyCertificateVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly description: AlertDescription };

const importKey = async (
  spkiDer: Uint8Array,
  params: RsaHashedImportParams | EcKeyImportParams | AlgorithmIdentifier,
): Promise<ImportKeyResult> => {
  try {
    return {
      ok: true,
      key: await crypto.subtle.importKey('spki', toBufferSource(spkiDer), params, false, [
        'verify',
      ]),
    };
  } catch {
    return { ok: false, description: 'bad_certificate' };
  }
};

export const importLeafKey = async (
  spkiDer: Uint8Array,
  scheme: number,
  algorithmOid?: string,
): Promise<ImportKeyResult> => {
  const algorithm = readSpkiAlgorithm(spkiDer);
  const oid = algorithmOid ?? algorithm?.oid;
  if (oid === undefined) return { ok: false, description: 'bad_certificate' };
  const spec = SCHEME_SPECS[scheme];
  // RFC 9846 §4.5.2: an ECDSA scheme names its curve, so a mismatch is the peer's `illegal_parameter`
  // rather than a failed import.
  if (
    spec === undefined ||
    !spec.tls13Allowed ||
    oid !== spec.requiredOid ||
    (spec.requiredCurveOid !== undefined &&
      algorithm !== undefined &&
      algorithm.curveOid !== spec.requiredCurveOid)
  ) {
    return { ok: false, description: 'illegal_parameter' };
  }
  return importKey(spkiDer, spec.importParams);
};

const verifySignature = async (
  key: CryptoKey,
  verifyParams: RsaPssParams | EcdsaParams | AlgorithmIdentifier,
  signature: Uint8Array,
  signedData: Uint8Array,
  ecdsaScalarLength?: number,
): Promise<VerifyCertificateVerifyResult> => {
  try {
    const webCryptoSignature =
      ecdsaScalarLength === undefined ? signature : ecdsaDerToP1363(signature, ecdsaScalarLength);
    const isValid = await crypto.subtle.verify(
      verifyParams,
      key,
      toBufferSource(webCryptoSignature),
      toBufferSource(signedData),
    );
    return isValid ? { ok: true } : { ok: false, description: 'decrypt_error' };
  } catch {
    return { ok: false, description: 'decrypt_error' };
  }
};

export const verifyCertificateVerify = async ({
  scheme,
  signature,
  spkiDer,
  algorithmOid,
  transcriptHash,
}: {
  readonly scheme: number;
  readonly signature: Uint8Array;
  readonly spkiDer: Uint8Array;
  readonly algorithmOid?: string;
  readonly transcriptHash: Uint8Array;
}): Promise<VerifyCertificateVerifyResult> => {
  const importedKey = await importLeafKey(spkiDer, scheme, algorithmOid);
  if (!importedKey.ok) return importedKey;
  const spec = SCHEME_SPECS[scheme];
  return spec === undefined
    ? { ok: false, description: 'illegal_parameter' }
    : verifySignature(
        importedKey.key,
        spec.verifyParams,
        signature,
        concat(CERTIFICATE_VERIFY_PREFIX, transcriptHash),
        spec.ecdsaScalarLength,
      );
};

/**
 * RFC 5246 §7.4.3, RFC 8422 §5.4. Unlike `verifyCertificateVerify`, RSA-PKCS1 is allowed and an ECDSA
 * scheme does not fix the key's curve; neither relaxation may reach TLS 1.3.
 */
export const verifyServerKeyExchange = async ({
  scheme,
  signature,
  spkiDer,
  algorithmOid,
  clientRandom,
  serverRandom,
  serverParams,
}: {
  readonly scheme: number;
  readonly signature: Uint8Array;
  readonly spkiDer: Uint8Array;
  readonly algorithmOid?: string;
  readonly clientRandom: Uint8Array;
  readonly serverRandom: Uint8Array;
  readonly serverParams: Uint8Array;
}): Promise<VerifyCertificateVerifyResult> => {
  const spec = SCHEME_SPECS[scheme];
  if (spec === undefined) return { ok: false, description: 'illegal_parameter' };
  const parsed = readSpkiAlgorithm(spkiDer);
  if (parsed === undefined) return { ok: false, description: 'bad_certificate' };
  if ((algorithmOid ?? parsed.oid) !== spec.requiredOid) {
    return { ok: false, description: 'illegal_parameter' };
  }
  let importParams = spec.importParams;
  let ecdsaScalarLength = spec.ecdsaScalarLength;
  if (spec.requiredOid === PUBLIC_KEY_OIDS.ec) {
    const curve = parsed.curveOid === undefined ? undefined : ECDSA_CURVES[parsed.curveOid];
    if (curve === undefined) return { ok: false, description: 'illegal_parameter' };
    importParams = { name: 'ECDSA', namedCurve: curve.namedCurve };
    ecdsaScalarLength = curve.scalarLength;
  }
  const importedKey = await importKey(spkiDer, importParams);
  return importedKey.ok
    ? verifySignature(
        importedKey.key,
        spec.verifyParams,
        signature,
        concat(clientRandom, serverRandom, serverParams),
        ecdsaScalarLength,
      )
    : importedKey;
};
