/**
 * Two inputs, both required: `cacert.pem` carries no metadata, so a root Mozilla distrusted for new
 * issuance looks like any other; `certdata.txt` is where the date lives. To bump: change the ref,
 * run `anchors:fetch`, paste the hash, rebuild. Read what moved first.
 */

/** curl's bundle, republished on its own schedule rather than versioned. */
export const CACERT_URL = 'https://curl.se/ca/cacert.pem';
export const CACERT_SHA256 = '796f1389bfea13c0ed78f663b765baaff54a508e5483786bd6ece73c5e3e3cbe';

/**
 * The file curl extracts its bundle from, as that bundle's header says. NSS's own branch runs weeks
 * ahead of it, so a root removed there is still in the bundle and the two cannot be compared.
 */
export const CERTDATA_REPOSITORY = 'mozilla-firefox/firefox';
export const CERTDATA_PATH = 'security/nss/lib/ckfw/builtins/certdata.txt';
export const certdataUrl = (ref: string): string =>
  `https://raw.githubusercontent.com/${CERTDATA_REPOSITORY}/${ref}/${CERTDATA_PATH}`;

/** By commit: a moving trust input is what pinning exists to prevent. */
export const CERTDATA_COMMIT = '7ff62457dcf126523608e2f4b90d232d49d58185';
export const CERTDATA_URL = certdataUrl(CERTDATA_COMMIT);
export const CERTDATA_SHA256 = '3ec2b4d240dc12c747eaf450061db84af757c483bbda302f9e29ceb5d70be510';

/** Gitignored, like `.limbo/` — see .gitignore. */
export const CACERT_CACHE = new URL('../.anchors/cacert.pem', import.meta.url).pathname;
export const CERTDATA_CACHE = new URL('../.anchors/certdata.txt', import.meta.url).pathname;
