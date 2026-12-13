import { describe, expect, it } from 'vitest';
import { compileAnchors } from './anchors.ts';
import { decodeCertificate } from './certificate.ts';
import { ROOT_BUNDLE } from './root-bundle-generated.ts';

describe('the shipped root bundle', () => {
  it('holds every root curl ships, and each one decodes', () => {
    expect(ROOT_BUNDLE.length).toBe(118);
    for (const entry of ROOT_BUNDLE) {
      expect(() => decodeCertificate(entry.der)).not.toThrow();
    }
  });

  /** `cacert.pem` ships this root unannotated; only `certdata.txt` carries the cutoff. */
  it('carries the pinned distrust-after cutoff from certdata.txt', () => {
    const distrusted = ROOT_BUNDLE.filter(entry => entry.serverDistrustAfter !== null);
    expect(distrusted.length).toBe(1);
    const [entry] = distrusted;
    expect(entry?.serverDistrustAfter?.toString()).toBe('2026-04-15T23:59:59Z');
    const subject = String.fromCharCode(...(entry?.subjectDer ?? new Uint8Array()));
    expect(subject).toContain('Izenpe');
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
