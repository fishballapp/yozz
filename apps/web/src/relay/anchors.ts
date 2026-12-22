import { compileAnchors, ROOT_BUNDLE, type TrustAnchorSource } from '@yozz.app/x509';

let cachedAnchors: TrustAnchorSource | null = null;

/** Memoised at module level; a failed compile is not cached. */
export const trustAnchors = async (): Promise<TrustAnchorSource> => {
  // ponytail: 113 roots parsed synchronously once per page load; upgrade to a Worker if needed.
  cachedAnchors ??= compileAnchors(ROOT_BUNDLE).source;
  return cachedAnchors;
};
