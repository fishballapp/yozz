/**
 * Two inputs, both required: `cacert.pem` carries no metadata, so a root Mozilla distrusted for new
 * issuance looks like any other; `certdata.txt` is where the date lives. To bump: change the ref,
 * run `anchors:fetch`, paste the hash, rebuild. Read what moved first.
 */

/** curl's bundle, republished on its own schedule rather than versioned. */
export const CACERT_URL = 'https://curl.se/ca/cacert.pem';
export const CACERT_SHA256 = 'e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12';

/**
 * The file curl extracts its bundle from, as that bundle's header says. NSS's own branch runs weeks
 * ahead of it, so a root removed there is still in the bundle and the two cannot be compared.
 */
export const CERTDATA_REPOSITORY = 'mozilla-firefox/firefox';
export const CERTDATA_PATH = 'security/nss/lib/ckfw/builtins/certdata.txt';
export const certdataUrl = (ref: string): string =>
  `https://raw.githubusercontent.com/${CERTDATA_REPOSITORY}/${ref}/${CERTDATA_PATH}`;

/** By commit: a moving trust input is what pinning exists to prevent. */
export const CERTDATA_COMMIT = '6fa1b15d2bfca8e1bef7516890dec7ae48f4c756';
export const CERTDATA_URL = certdataUrl(CERTDATA_COMMIT);
export const CERTDATA_SHA256 = '6d177e33ab54b338edfee24dc3868585833636716a320a725137ab4a15927292';

/** Gitignored, like `.limbo/` — see .gitignore. */
export const CACERT_CACHE = new URL('../.anchors/cacert.pem', import.meta.url).pathname;
export const CERTDATA_CACHE = new URL('../.anchors/certdata.txt', import.meta.url).pathname;
