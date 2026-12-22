import { describe, expect, it } from 'vitest';
import { subjectLabel } from '../anchors/upstream.ts';
import { compileAnchors } from './anchors.ts';
import { decodeCertificate } from './certificate.ts';
import { ROOT_BUNDLE } from './root-bundle-generated.ts';

describe('the shipped root bundle', () => {
  it('holds every root curl ships, and each one decodes', () => {
    expect(ROOT_BUNDLE.length).toBe(113);
    for (const entry of ROOT_BUNDLE) {
      expect(() => decodeCertificate(entry.der)).not.toThrow();
    }
  });

  /** `cacert.pem` ships these roots unannotated; only `certdata.txt` carries the cutoffs. */
  it('carries the pinned distrust-after cutoffs from certdata.txt', () => {
    const cutoffBySubject = Object.fromEntries(
      ROOT_BUNDLE.flatMap(({ der, serverDistrustAfter }) =>
        serverDistrustAfter === null ? [] : [[subjectLabel(der), serverDistrustAfter.toString()]],
      ),
    );
    expect(cutoffBySubject).toEqual({
      'Izenpe.com': '2026-04-15T23:59:59Z',
      'DigiCert Trusted Root G4': '2026-09-14T23:59:59Z',
      'emSign Root CA - G1': '2026-11-16T23:59:59Z',
      'Autoridad de Certificacion Firmaprofesional CIF A62634068': '2026-08-06T07:01:00Z',
    });
  });

  /** Stamped on a shipped root so cutoff propagation stays covered even if a future bundle has none. */
  it('hands a distrust-after cutoff to the validator through compileAnchors', () => {
    const [root] = ROOT_BUNDLE;
    if (root === undefined) throw new Error('the bundle is empty');
    const cutoff = Temporal.Instant.from('2026-04-15T23:59:59Z');
    const { source } = compileAnchors([{ ...root, serverDistrustAfter: cutoff }]);
    const [candidate] = source.findCandidates({
      issuerNameDer: root.subjectDer,
      authorityKeyIdentifier: null,
    });
    expect(candidate?.serverDistrustAfter).toEqual(cutoff);
  });
});
