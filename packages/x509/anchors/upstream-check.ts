/**
 * The cron: fetch what upstream publishes today, diff it against the shipped store, and exit
 * non-zero with the hashes to paste. It reports rather than updates: an automated bump would let
 * whoever controls `curl.se` change what YOZZ trusts unattended.
 */

import { createHash } from 'node:crypto';
import { ROOT_BUNDLE } from '../src/root-bundle-generated.ts';
import { CACERT_URL, CERTDATA_PATH, certdataUrl } from './pin.ts';
import {
  describeChange,
  diffTrustStore,
  resolveCertdataCommit,
  UPSTREAM_CERTDATA_REF,
} from './upstream.ts';

const fetchText = async (url: string): Promise<{ text: string; sha256: string }> => {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`fetch failed: ${url} -> ${response.status} ${response.statusText}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    text: Buffer.from(bytes).toString('utf8'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
};

const cacert = await fetchText(CACERT_URL);
const certdata = await fetchText(certdataUrl(UPSTREAM_CERTDATA_REF));

/** Best effort: a rate-limited API must not turn a trust change into a job that reports nothing. */
const commit = await resolveCertdataCommit(async url => {
  const response = await fetch(url, { headers: { accept: 'application/vnd.github+json' } });
  if (!response.ok) throw new Error(`${response.status}`);
  return response.json();
});

const changes = diffTrustStore({
  shipped: ROOT_BUNDLE,
  upstreamCacertPem: cacert.text,
  upstreamCertdata: certdata.text,
});

if (changes.length === 0) {
  console.log(`upstream matches the shipped trust store — ${ROOT_BUNDLE.length} roots, no change`);
  process.exit(0);
}

/** Cutoffs first: a root gaining one is a CA being retired while its certificates stay in the bundle. */
const order = { 'cutoff-changed': 0, 'root-removed': 1, 'root-added': 2 } as const;
const sorted = [...changes].sort((a, b) => order[a.kind] - order[b.kind]);

console.error(`upstream has moved: ${changes.length} change(s) against the shipped trust store\n`);
for (const change of sorted) console.error(`  ${describeChange(change)}`);
console.error(
  [
    '',
    'Read what moved before shipping it. To ship:',
    '',
    '  1. anchors/pin.ts — paste all three:',
    `       CACERT_SHA256    = '${cacert.sha256}'`,
    `       CERTDATA_COMMIT  = '${commit ?? '<unresolved — see below>'}'`,
    `       CERTDATA_SHA256  = '${certdata.sha256}'`,
    '  2. pnpm -F @yozz.app/x509 anchors:fetch && pnpm -F @yozz.app/x509 anchors:build',
    '  3. commit src/root-bundle-generated.ts — the diff IS the trust change',
    '',
    ...(commit === null
      ? [
          'The commit did NOT resolve (GitHub API unreachable or rate-limited), and the hash',
          `above was read from the \`${UPSTREAM_CERTDATA_REF}\` branch. A hash without its ref is not a pin — find`,
          `the commit that last touched ${CERTDATA_PATH} before pasting it.`,
        ]
      : [
          'CERTDATA_COMMIT is the commit that last touched certdata.txt, not the branch tip:',
          'pinning a tip makes every unrelated Firefox commit read as a trust change.',
        ]),
  ].join('\n'),
);
process.exit(1);
