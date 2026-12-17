import { sameBytes } from './bytes.ts';
import { type Certificate, decodeCertificate, type SubjectPublicKeyInfo } from './certificate.ts';
import { DerError } from './der.ts';
import type { GeneralName } from './extensions.ts';
import {
  addConstraints,
  type ConstraintState,
  EMPTY_CONSTRAINTS,
  matchesPeerName,
  violatesConstraints,
} from './names.ts';
import type {
  CertificateRef,
  PathValidationRequest,
  PathValidationResult,
  ValidationFailure,
  Validator,
} from './validator.ts';
import { rejectKey, verifySignature } from './verify.ts';

/** Bounds the path search: cross-signed intermediates multiply the paths between them. */
const MAX_SEARCH_STEPS = 512;
const MAX_INTERMEDIATES = 8;
const SERVER_AUTH_OID = '1.3.6.1.5.5.7.3.1';
const ANY_EKU_OID = '2.5.29.37.0';
const EKU_OIDS: Readonly<Record<string, string>> = {
  serverAuth: SERVER_AUTH_OID,
  clientAuth: '1.3.6.1.5.5.7.3.2',
};

type Link = {
  readonly certificate: Certificate;
  readonly ref: CertificateRef;
  readonly serverDistrustAfter?: Temporal.Instant | null;
};

/** A `Name` with no RDNs is just its two-octet SEQUENCE header. */
const hasSubject = ({ subject }: Certificate): boolean => subject.der.length > 2;
const isSelfIssued = ({ issuer, subject }: Certificate): boolean =>
  sameBytes(issuer.der, subject.der);
const canSignCertificates = ({ extensions: { keyUsage } }: Certificate): boolean =>
  keyUsage === null || keyUsage.value.has('keyCertSign');

const isMalformedForRole = (
  certificate: Certificate,
  role: 'anchor' | 'issuer' | 'leaf',
): boolean => {
  const {
    authorityKeyIdentifier,
    subjectKeyIdentifier,
    subjectAltName,
    authorityInfoAccess,
    nameConstraints,
  } = certificate.extensions;
  const isSubjectPresent = hasSubject(certificate);
  return Boolean(
    authorityKeyIdentifier?.isCritical ||
      subjectKeyIdentifier?.isCritical ||
      authorityInfoAccess?.isCritical ||
      authorityKeyIdentifier?.value.hasIssuerAndSerial ||
      (!isSubjectPresent && !subjectAltName?.isCritical) ||
      (isSubjectPresent && subjectAltName?.isCritical) ||
      (role !== 'leaf' && (!isSubjectPresent || subjectKeyIdentifier === null)) ||
      (authorityKeyIdentifier !== null && authorityKeyIdentifier.value.keyIdentifier === null) ||
      (role !== 'anchor' && authorityKeyIdentifier === null) ||
      (role === 'leaf' && nameConstraints !== null),
  );
};

const hasMismatchedOwnKeyIdentifier = (certificate: Certificate): boolean => {
  const { authorityKeyIdentifier, subjectKeyIdentifier } = certificate.extensions;
  const authorityKey = authorityKeyIdentifier?.value.keyIdentifier ?? null;
  return (
    isSelfIssued(certificate) &&
    authorityKey !== null &&
    subjectKeyIdentifier !== null &&
    !sameBytes(authorityKey, subjectKeyIdentifier.value)
  );
};

const rejectWindowOrCriticalExtension = (
  { certificate: { notBefore, notAfter, extensions }, ref }: Link,
  validationTimeMs: number,
): ValidationFailure | null => {
  if (notBefore.epochMilliseconds > validationTimeMs) {
    return { code: 'certificate-not-yet-valid', certificate: ref };
  }
  if (notAfter.epochMilliseconds < validationTimeMs) {
    return { code: 'certificate-expired', certificate: ref };
  }
  if (extensions.unrecognisedCritical.length > 0) {
    return { code: 'unknown-critical-extension', certificate: ref };
  }
  return null;
};

const rejectAnchor = (anchor: Link, validationTimeMs: number): ValidationFailure | null => {
  const { certificate, ref } = anchor;
  const { basicConstraints, extendedKeyUsage } = certificate.extensions;
  if (!basicConstraints?.isCritical || !basicConstraints.value.isCa) {
    return { code: 'basic-constraints-violation', certificate: ref };
  }
  if (!canSignCertificates(certificate)) return { code: 'key-usage-violation', certificate: ref };
  if (isMalformedForRole(certificate, 'anchor') || hasMismatchedOwnKeyIdentifier(certificate)) {
    return { code: 'malformed-certificate', certificate: ref };
  }
  if (extendedKeyUsage !== null) {
    return { code: 'extended-key-usage-violation', certificate: ref };
  }
  return rejectWindowOrCriticalExtension(anchor, validationTimeMs);
};

/** What RFC 5280 §6.1 carries from one certificate to the next it issues. */
type PathState = {
  readonly issuerName: Uint8Array;
  readonly issuerKey: SubjectPublicKeyInfo;
  readonly constraints: ConstraintState;
  /** How many more intermediates that are not self-issued may follow. */
  readonly remainingIntermediates: number;
};

const constrainedNamesOf = (certificate: Certificate): readonly GeneralName[] => [
  ...(hasSubject(certificate) ? [{ kind: 'directory' as const, name: certificate.subject }] : []),
  ...(certificate.extensions.subjectAltName?.value ?? []),
];

/** The checks every certificate below the anchor passes, leaf or not. */
const rejectLink = async (
  link: Link,
  role: 'issuer' | 'leaf',
  { issuerName, issuerKey, constraints }: PathState,
  validationTimeMs: number,
): Promise<ValidationFailure | null> => {
  const { certificate, ref } = link;
  if (!sameBytes(certificate.issuer.der, issuerName)) return { code: 'no-path-to-trust-anchor' };
  if (
    certificate.serialNumber <= 0n ||
    certificate.serialNumberOctets > 20 ||
    isMalformedForRole(certificate, role)
  ) {
    return { code: 'malformed-certificate', certificate: ref };
  }
  const failure = rejectWindowOrCriticalExtension(link, validationTimeMs);
  if (failure !== null) return failure;
  if (rejectKey(certificate.subjectPublicKeyInfo) !== null) {
    return { code: 'unsupported-signature-algorithm', certificate: ref };
  }
  const verdict = await verifySignature({
    signedDer: certificate.tbsCertificateDer,
    signature: certificate.signature,
    algorithm: certificate.signatureAlgorithm,
    issuerKey,
  });
  if (verdict === 'unsupported-algorithm' || verdict === 'unusable-key') {
    return { code: 'unsupported-signature-algorithm', certificate: ref };
  }
  if (verdict !== 'valid') return { code: 'invalid-signature', certificate: ref };
  if (
    (role === 'leaf' || !isSelfIssued(certificate)) &&
    violatesConstraints(constrainedNamesOf(certificate), constraints)
  ) {
    return { code: 'name-constraints-violation', certificate: ref };
  }
  return null;
};

/** Takes an intermediate as the next issuer. */
const descendThrough = (
  { certificate, ref }: Link,
  state: PathState,
):
  | { readonly ok: true; readonly state: PathState }
  | { readonly ok: false; readonly failure: ValidationFailure } => {
  const { basicConstraints, extendedKeyUsage, nameConstraints } = certificate.extensions;
  if (!basicConstraints?.value.isCa) {
    return { ok: false, failure: { code: 'basic-constraints-violation', certificate: ref } };
  }
  if (!canSignCertificates(certificate)) {
    return { ok: false, failure: { code: 'key-usage-violation', certificate: ref } };
  }
  if (
    extendedKeyUsage !== null &&
    !extendedKeyUsage.value.includes(SERVER_AUTH_OID) &&
    !extendedKeyUsage.value.includes(ANY_EKU_OID)
  ) {
    return { ok: false, failure: { code: 'extended-key-usage-violation', certificate: ref } };
  }
  const remainingIntermediates = state.remainingIntermediates - (isSelfIssued(certificate) ? 0 : 1);
  if (remainingIntermediates < 0) {
    return { ok: false, failure: { code: 'maximum-chain-depth-exceeded' } };
  }
  return {
    ok: true,
    state: {
      issuerName: certificate.subject.der,
      issuerKey: certificate.subjectPublicKeyInfo,
      constraints: addConstraints(state.constraints, nameConstraints?.value ?? null),
      remainingIntermediates: Math.min(
        remainingIntermediates,
        basicConstraints.value.maximumPathLength ?? MAX_INTERMEDIATES,
      ),
    },
  };
};

/** The checks on what the leaf is for, once its path to the anchor holds. */
const rejectLeaf = (
  { certificate, ref }: Link,
  anchor: Link,
  { requiredKeyUsages, requiredExtendedKeyUsages, expectedPeerName }: PathValidationRequest,
): ValidationFailure | null => {
  const { basicConstraints, keyUsage, extendedKeyUsage, subjectAltName } = certificate.extensions;
  const distrustAfter = anchor.serverDistrustAfter ?? null;
  if (
    distrustAfter !== null &&
    certificate.notBefore.epochMilliseconds > distrustAfter.epochMilliseconds
  ) {
    return { code: 'certificate-authority-distrusted', certificate: anchor.ref };
  }
  if (basicConstraints?.value.isCa) {
    return { code: 'basic-constraints-violation', certificate: ref };
  }
  if (keyUsage !== null) {
    const grantedUsages: ReadonlySet<string> = keyUsage.value;
    if (
      grantedUsages.has('keyCertSign') ||
      !requiredKeyUsages.every(usage => grantedUsages.has(usage))
    ) {
      return { code: 'key-usage-violation', certificate: ref };
    }
  }
  const purposeOids = extendedKeyUsage?.value ?? [];
  if (
    extendedKeyUsage?.isCritical ||
    purposeOids.includes(ANY_EKU_OID) ||
    !purposeOids.includes(SERVER_AUTH_OID) ||
    !requiredExtendedKeyUsages.every(usage => {
      const oid = EKU_OIDS[usage];
      return oid !== undefined && purposeOids.includes(oid);
    })
  ) {
    return { code: 'extended-key-usage-violation', certificate: ref };
  }
  if (
    expectedPeerName !== null &&
    !matchesPeerName(subjectAltName?.value ?? [], expectedPeerName)
  ) {
    return { code: 'name-mismatch' };
  }
  return null;
};

/** Validates one candidate path; `chain` runs from the certificate the anchor issued to the leaf. */
const rejectPath = async (
  anchor: Link,
  chain: readonly Link[],
  request: PathValidationRequest,
): Promise<ValidationFailure | null> => {
  // Certificate times have whole seconds.
  const validationTimeMs = Math.floor(request.validationTime.epochMilliseconds / 1000) * 1000;
  const anchorFailure = rejectAnchor(anchor, validationTimeMs);
  if (anchorFailure !== null) return anchorFailure;
  const leaf = chain.at(-1);
  if (leaf === undefined) return { code: 'no-path-to-trust-anchor' };

  const { subject, subjectPublicKeyInfo, extensions } = anchor.certificate;
  let state: PathState = {
    issuerName: subject.der,
    issuerKey: subjectPublicKeyInfo,
    constraints: addConstraints(EMPTY_CONSTRAINTS, extensions.nameConstraints?.value ?? null),
    remainingIntermediates: Math.min(
      request.maximumIntermediateCount ?? MAX_INTERMEDIATES,
      MAX_INTERMEDIATES,
      extensions.basicConstraints?.value.maximumPathLength ?? MAX_INTERMEDIATES,
    ),
  };
  for (const intermediate of chain.slice(0, -1)) {
    const failure = await rejectLink(intermediate, 'issuer', state, validationTimeMs);
    if (failure !== null) return failure;
    const descended = descendThrough(intermediate, state);
    if (!descended.ok) return descended.failure;
    state = descended.state;
  }
  return (
    (await rejectLink(leaf, 'leaf', state, validationTimeMs)) ?? rejectLeaf(leaf, anchor, request)
  );
};

const tryDecode = (der: Uint8Array): Certificate | null => {
  try {
    return decodeCertificate(der);
  } catch (error) {
    if (error instanceof DerError) return null;
    throw error;
  }
};

export const YOZZ_VALIDATOR: Validator = {
  name: '@yozz.app/x509',
  validatePath: async (request: PathValidationRequest): Promise<PathValidationResult> => {
    const peer = tryDecode(request.peerCertificateDer);
    if (peer === null) {
      return {
        ok: false,
        reason: { code: 'malformed-certificate', certificate: { source: 'peer' } },
      };
    }
    const intermediates = request.untrustedIntermediateDer.flatMap((der, inputIndex): Link[] => {
      const certificate = tryDecode(der);
      return certificate === null
        ? []
        : [{ certificate, ref: { source: 'intermediate', inputIndex } }];
    });
    let firstFailure: ValidationFailure | null = null;
    let remainingSteps = MAX_SEARCH_STEPS;

    const search = async (chain: readonly Link[]): Promise<PathValidationResult | null> => {
      const head = chain[0];
      if (head === undefined || --remainingSteps <= 0) return null;
      const issuerName = head.certificate.issuer.der;
      const candidates = request.trustAnchors.findCandidates({
        issuerNameDer: issuerName,
        authorityKeyIdentifier:
          head.certificate.extensions.authorityKeyIdentifier?.value.keyIdentifier ?? null,
      });
      for (const { id, certificateDer, serverDistrustAfter } of candidates) {
        const certificate = tryDecode(certificateDer);
        if (certificate === null || !sameBytes(certificate.subject.der, issuerName)) continue;
        remainingSteps--;
        const failure = await rejectPath(
          { certificate, ref: { source: 'trust-anchor', id }, serverDistrustAfter },
          chain,
          request,
        );
        if (failure === null) {
          return {
            ok: true,
            path: {
              leafSubjectPublicKeyInfoDer: peer.subjectPublicKeyInfo.der,
              intermediates: chain.slice(0, -1).map(({ certificate: { der } }) => der),
              trustAnchorId: id,
            },
          };
        }
        firstFailure ??= failure;
      }
      if (chain.length > MAX_INTERMEDIATES) return null;
      for (const intermediate of intermediates) {
        const { subject, der } = intermediate.certificate;
        const isIssuer = sameBytes(subject.der, issuerName);
        if (!isIssuer || chain.some(link => sameBytes(link.certificate.der, der))) continue;
        const found = await search([intermediate, ...chain]);
        if (found !== null) return found;
      }
      return null;
    };

    return (
      (await search([{ certificate: peer, ref: { source: 'peer' } }])) ?? {
        ok: false,
        reason: firstFailure ?? { code: 'no-path-to-trust-anchor' },
      }
    );
  },
};
