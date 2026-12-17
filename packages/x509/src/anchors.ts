import { sameBytes } from './bytes.ts';
import { decodeCertificate } from './certificate.ts';
import { DerError } from './der.ts';
import type { TrustAnchor, TrustAnchorSource } from './validator.ts';

const EMPTY: readonly TrustAnchor[] = [];
const hashBytes = (bytes: Uint8Array): number => {
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ (bytes[i] ?? 0), 16777619);
  return h;
};

export type AnchorIndexEntry = {
  readonly id: string;
  readonly der: Uint8Array;
  readonly subjectDer: Uint8Array;
  readonly serverDistrustAfter: Temporal.Instant | null;
};
export type CompiledAnchors = { readonly source: TrustAnchorSource; readonly size: number };

export const indexAnchors = (
  bundle: readonly {
    readonly id: string;
    readonly der: Uint8Array;
    readonly serverDistrustAfter?: Temporal.Instant | null;
  }[],
): readonly AnchorIndexEntry[] =>
  bundle.flatMap(entry => {
    try {
      return [
        {
          ...entry,
          serverDistrustAfter: entry.serverDistrustAfter ?? null,
          subjectDer: decodeCertificate(entry.der).subject.der,
        },
      ];
    } catch (error) {
      if (error instanceof DerError) return [];
      throw error;
    }
  });

export const compileAnchors = (index: readonly AnchorIndexEntry[]): CompiledAnchors => {
  type Bucket = {
    readonly subjectDer: Uint8Array;
    readonly anchor: TrustAnchor;
    readonly single: readonly TrustAnchor[];
  };
  const bySubject = new Map<number, Bucket[]>();
  for (const { id, der, subjectDer, serverDistrustAfter } of index) {
    const key = hashBytes(subjectDer);
    const anchor: TrustAnchor = { id, certificateDer: der, serverDistrustAfter };
    const item: Bucket = { subjectDer, anchor, single: [anchor] };
    const bucket = bySubject.get(key);
    if (bucket === undefined) {
      bySubject.set(key, [item]);
    } else {
      bucket.push(item);
    }
  }
  return {
    size: index.length,
    source: {
      findCandidates: ({ issuerNameDer }): readonly TrustAnchor[] => {
        const bucket = bySubject.get(hashBytes(issuerNameDer));
        if (bucket === undefined) return EMPTY;
        if (bucket.length === 1 && bucket[0] !== undefined) {
          return sameBytes(bucket[0].subjectDer, issuerNameDer) ? bucket[0].single : EMPTY;
        }
        const out: TrustAnchor[] = [];
        for (const item of bucket) {
          if (sameBytes(item.subjectDer, issuerNameDer)) out.push(item.anchor);
        }
        return out;
      },
    },
  };
};
