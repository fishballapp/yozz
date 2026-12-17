export type PeerName = { readonly kind: 'dns' | 'ip'; readonly value: string };

export type TrustAnchorSource = {
  readonly findCandidates: (query: {
    readonly issuerNameDer: Uint8Array;
    readonly authorityKeyIdentifier: Uint8Array | null;
  }) => readonly TrustAnchor[];
};

export type TrustAnchor = {
  readonly id: string;
  readonly certificateDer: Uint8Array;
  readonly serverDistrustAfter: Temporal.Instant | null;
};

export type PathValidationRequest = {
  readonly peerCertificateDer: Uint8Array;
  readonly untrustedIntermediateDer: readonly Uint8Array[];
  readonly trustAnchors: TrustAnchorSource;
  readonly validationTime: Temporal.Instant;
  readonly expectedPeerName: PeerName | null;
  readonly requiredKeyUsages: readonly string[];
  readonly requiredExtendedKeyUsages: readonly string[];
  readonly maximumIntermediateCount: number | null;
};

export type CertificateRef =
  | { readonly source: 'peer' }
  | { readonly source: 'intermediate'; readonly inputIndex: number }
  | { readonly source: 'trust-anchor'; readonly id: string };

export type ValidationFailure =
  | { readonly code: 'malformed-certificate'; readonly certificate: CertificateRef }
  | { readonly code: 'certificate-expired'; readonly certificate: CertificateRef }
  | { readonly code: 'certificate-not-yet-valid'; readonly certificate: CertificateRef }
  | { readonly code: 'unsupported-signature-algorithm'; readonly certificate: CertificateRef }
  | { readonly code: 'unknown-critical-extension'; readonly certificate: CertificateRef }
  | { readonly code: 'basic-constraints-violation'; readonly certificate: CertificateRef }
  | { readonly code: 'key-usage-violation'; readonly certificate: CertificateRef }
  | { readonly code: 'extended-key-usage-violation'; readonly certificate: CertificateRef }
  | { readonly code: 'name-constraints-violation'; readonly certificate: CertificateRef }
  | { readonly code: 'invalid-signature'; readonly certificate: CertificateRef }
  | { readonly code: 'certificate-authority-distrusted'; readonly certificate: CertificateRef }
  | { readonly code: 'name-mismatch' }
  | { readonly code: 'no-path-to-trust-anchor' }
  | { readonly code: 'maximum-chain-depth-exceeded' }
  | { readonly code: 'rejected-by-policy' };

export type ValidatedPath = {
  readonly leafSubjectPublicKeyInfoDer: Uint8Array;
  readonly intermediates: readonly Uint8Array[];
  readonly trustAnchorId: string;
};

export type PathValidationResult =
  | { readonly ok: true; readonly path: ValidatedPath }
  | { readonly ok: false; readonly reason: ValidationFailure };

export type Validator = {
  readonly name: string;
  readonly validatePath: (request: PathValidationRequest) => Promise<PathValidationResult>;
};
