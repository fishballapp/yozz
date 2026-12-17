# YOZZ gates — every check, and what it must say

`pnpm check` + `pnpm test` from the repo root are the floor. The suites below are the ones a
change to a specific package also owes, and the numbers a green run is expected to print. **If
a number moves, something changed underneath — find out what before updating it here.**

## In `pnpm test`

```bash
pnpm -F @internal/zk-vault test         # 79. The key schedule, record crypto, the CLI key and the sealed
                                    #   box. No network, no storage. The OpenSSL control lives here:
                                    #   node:crypto re-derives the whole schedule and opens a real
                                    #   record, and the CLI key's from RFC 7748's vector
pnpm -F @yozz.app/vault test            # 6. YOZZ's namespace over it: a vault, a record, a file and a CLI
                                    #   login sealed by an earlier build still open (compat.fixture.json),
                                    #   exact sealed-record size estimation, and architecture.test.ts
pnpm -F @yozz.app/vault-contract test   # 27. The wire schemas, incl. the strict refusal of
                                    #   `revision`, `deviceId`, plaintext and secrets, passkeyRpIdOf,
                                    #   and architecture.test.ts (zero-Zod constants)
pnpm -F @yozz.app/worker-api test       # 279. Against an ISOLATED LOCAL D1 with every migration
                                    #   applied; migrations.test.ts pins the vault tables' exact
                                    #   column lists, so a new plaintext column is a red test, and
                                    #   architecture.test.ts pins db/ isolation and secureTransport: 'off'
pnpm -F @yozz.app/mail test             # 924. Threading, sync over a fake IMAP client, MIME and the
                                    #   HTML-to-text reduction (Node parse5 + jsdom adapter parity),
                                    #   draft records under CAS,
                                    #   the send state machine (a lost SMTP answer is recorded unconfirmed),
                                    #   the draft mirror, reply seeding, the record store's marks,
                                    #   the cache snapshot (restored, laid over an older cache, and synced
                                    #   on against a fake server),
                                    #   DKIM verification (RFC 8463's vectors, a mailauth-signed message),
                                    #   the sanitizer policy, the served page (under jsdom), and
                                    #   architecture.test.ts
pnpm -F @yozz.app/web test              # 656. Vault client + unlock (WebAuthn mocked), the IndexedDB
                                    #   cache, the live connection, the WebMCP tools over a fake
                                    #   port + their mount, ceilings, the frame script's pin in
                                    #   public/_headers, image consent, the screens, and architecture.test.ts
pnpm -F @yozz.app/cli test              # 245. In-process against fake Worker, IMAP and SMTP servers,
                                    #   binary encrypted cache frames, and architecture.test.ts (lazy startup)
pnpm -F @yozz.app/imap test             # 131. Transcripts, fast-path FETCH drain, IDLE state machine,
                                    #   and architecture.test.ts
pnpm -F @yozz.app/smtp test             # 55. Total reply parsing, dot-stuffing, RFC 5322 builder,
                                    #   and architecture.test.ts
pnpm -F @yozz.app/x509 test             # 214 (plus 1 skipped without `.anchors/`), incl.
                                    #   end-to-end chains signed at test time, the two authentication
                                    #   bypasses as regressions, and architecture.test.ts
pnpm -F @yozz.app/tls test              # 630. RFC 8448 byte-exact on all five traces; TLS 1.3 and
                                    #   modern TLS 1.2 OpenSSL interop rows open loopback sockets;
                                    #   and architecture.test.ts
pnpm -F @yozz.app/worker-api db:check-auth   # fails if the generated Better Auth migration has
                                    #   drifted from the plugin set. Run after any auth.ts change
```

One file of the web app: `pnpm -F @yozz.app/web exec vitest run src/compose/MarkdownView.test.tsx`,
the path relative to `apps/web`. Its component tests (`*.test.tsx`) each start with
`// @vitest-environment jsdom`; a new one without that line runs in Node and has no `document`.

## Owed when touching `packages/x509` or `packages/tls`

Neither is in `pnpm test` — limbo needs a 39MB corpus and BoGo a Go toolchain plus a pinned
BoringSSL checkout — so both fetch once and then run offline. CI runs them on every push
(`ci.yml`). Run them yourself anyway: two authentication bypasses
shipped in `@yozz.app/x509` while limbo was a command someone had to remember.

```bash
pnpm -F @yozz.app/x509 limbo:fetch      # 39MB, pinned + SHA-256 verified into gitignored .limbo/
pnpm -F @yozz.app/x509 limbo:ours       # @yozz.app/x509 itself, ~4s. Exits non-zero if the set of
                                    #   disagreements differs from harness/expected-disagreements.txt
                                    #   in EITHER direction
pnpm -F @yozz.app/x509 exec vitest run corpus/anchors.test.ts corpus/certificate.test.ts corpus/decoder.test.ts
                                    # runs the three limbo-gated describes once `.limbo/` is on disk
                                    #   (those describes skip under `pnpm test`; `ci.yml` runs this too)
pnpm -F @yozz.app/x509 limbo            # the OpenSSL control, for the comparison row
node packages/x509/harness/limbo.ts --validator=yozz --anchors=unindexed   # the M5 gate: the
                                    #   plain anchor source must score identically to the compiled one

pnpm -F @yozz.app/tls bogo:fetch        # the pinned boringssl checkout, 337MB, into gitignored .bogo/
pnpm -F @yozz.app/tls bogo              # 497 in-scope tests (TLS 1.3 + modern TLS 1.2), ~25s. Needs Go
pnpm -F @yozz.app/tls bogo:record       # re-record expected.txt after a fix or a pin bump
pnpm -F @yozz.app/tls bogo:inventory    # ~3.5min. REBUILD manifest.txt after a pin bump or after the
                                    #   shim learns a flag. Run it alone, never through `head`:
                                    #   a truncated sweep is refused (BORINGSSL_TEST_COUNT in pin.ts)
```

| | must ACCEPT | must REJECT | disagreements |
| --- | --- | --- | --- |
| `@yozz.app/x509` | **902/902** | **8827/8837** | **10** — each attributed in `expected-disagreements.txt` |
| OpenSSL 3.6.3 (control) | 784/902 | 8765/8837 | 190 |
| `@yozz.app/tls` BoGo | 497 pass | 0 fail | 0 skip — every exclusion is a rule in `harness/bogo/scope.ts` |

All ten x509 disagreements are over-ACCEPTS, the dangerous direction for a verifier. Treat the
count as debt, not a score.

## The vault in a real browser

```bash
pnpm -F @yozz.app/web vault:drive       # both unlock modes through headless Chromium against wrangler
                                    #   dev + local D1, incl. a real WebAuthn PRF ceremony on CDP's
                                    #   virtual authenticator. Needs both dev servers up
                                    #   (AGENTS.md, "Run it"). Ends with the CLI
                                    #   approval: a loopback listener stands in for `yozz login`,
                                    #   approve (from a locked tab, through Log in and back), deny,
                                    #   a day-old sign-in confirming first, the CLI opening the
                                    #   vault and reading a record, revoke in Settings. All ✓
```

## A vault draft in the composer

```bash
pnpm -F @yozz.app/web draft:drive       # writes a draft record the way `save_draft` does, then opens it
                                    #   both ways a user can: a fresh load of `?compose=draft:<key>`
                                    #   and a client-side navigation from the Drafts list. Reads the
                                    #   To/Subject/Body back as both DOM property and attribute, since
                                    #   an agent reading a page snapshot only ever sees the attribute.
                                    #   Same dev servers as `vault:drive`.
```

## A draft's files in a real browser

```bash
pnpm -F @yozz.app/web attachments:drive  # the real Worker under `wrangler dev` with local D1 and R2,
                                    #   real Chromium through the app, the real CLI bundle: the
                                    #   cross-origin PUT, a reload, a second profile, Send (25 MiB too, under Gmail's `SIZE`), a refusal over `SIZE` and the draft back,
                                    #   the received bytes intact, a send-only Sent chip that downloads,
                                    #   failed and full uploads, collection, `draft --attach`, `send`,
                                    #   `read --save-attachments`, and a new profile, then one with an older
                                    #   cache, whose mail server never answers showing the inbox from the
                                    #   vault's list snapshot.
                                    #   Starts and stops its own servers;
                                    #   needs 465 and 993 free. 49 checks, all ✓; about a minute.
                                    #   The mail servers are local, under a test CA, through a WebSocket
                                    #   route in place of the relay. `YOZZ_CAPTURES=<dir>` saves screenshots.
```

## Received HTML in real browsers

```bash
pnpm -F @yozz.app/web html:security     # Chromium + Firefox + WebKit: loads the real DOMParser
                                    #   html-text/bodies and sanitizer modules under public/_headers'
                                    #   host CSP, verifies DOM clobbering, template/nesting bombs,
                                    #   zero-fetch resource probes and browser parity, then proves
                                    #   the srcdoc CSP,
                                    #   positive frame auto-sizing, opaque sandbox, script stripping,
                                    #   URL-bearing CSS removal, outward-link isolation and
                                    #   referrer-free image opt-in; direct DOM probes prove the
                                    #   child CSP independently blocks unlisted images and scripts;
                                    #   then the attachment policy and chips against hostile files
                                    #   (HTML as an image and a PDF, a PDF polyglot, SVG with script,
                                    #   markup as text, a U+202E name), image + PDF URL revocation,
                                    #   and which blob types stay inert, in full Chromium and Firefox
                                    #   with pdf.js on so each engine's PDF viewer is in play.
                                    #   Six ✓ lines. Build first: it also rejects inline scripts in dist.
                                    #   Linux WebKit alone has no PDF viewer: there PDFs must SAVE,
                                    #   leaving no document, and its line says "PDFs saved".
pnpm -F @yozz.app/cli html:security     # `yozz read --serve-html` from the built dist/bin.js against a
                                    #   local IMAP server and fake Worker, in Chromium + Firefox +
                                    #   WebKit, judged by what local listeners heard and what the page
                                    #   holds: remote images and pixels silent, withheld boxes inert,
                                    #   a link opening its own tab with no Referer while the page stays put,
                                    #   unsafe and YOZZ links refused, a hostile mail contained (each layer
                                    #   probed alone too), --remote-images loading with no Referer or
                                    #   secret, every wrong request a bare 404, loopback only, IMAP
                                    #   logged out before any page, only BODY.PEEK, SIGTERM. Needs 993
                                    #   free (on Linux, low ports opened: see ci.yml). Eight ✓ lines,
                                    #   then "All N checks passed". `YOZZ_CAPTURES=<dir>` saves screenshots.
```

This gate runs in `ci.yml` on every push. It needs
`pnpm -F @yozz.app/web exec playwright install chromium firefox webkit` once on a new machine; CI
runs it in Playwright's image of the catalog's version, which already holds all three.

## Network, by hand, never CI

```bash
pnpm -F @yozz.app/smtp live             # nine submission hosts over 465: banner + EHLO. 9/9 ok. With
                                    #   YOZZ_SMTP_HOST/USER/PASSWORD(/TO): auth, then one real send
pnpm -F @yozz.app/tls live              # ten mail servers over node:net (9 TLS 1.3 + imap.larksuite.com TLS 1.2);
                                    #   prints each host's SPKI pin. Takes host names to run fewer. A red line is usually THEIR outage
pnpm -F @yozz.app/tls browser           # the same ten in Chromium, Gecko and WebKit over a WebSocket
                                    #   to the spike Worker under local workerd. Needs
                                    #   `playwright install`, no Cloudflare credential.
                                    #   --engine webkit for one; --bridge wss://… for a deployed relay.
                                    #   Exits non-zero if the engines derive different pins for a host

pnpm -F @yozz.app/x509 anchors:fetch    # curl's cacert.pem + NSS certdata.txt, pinned by SHA-256 into
                                    #   gitignored .anchors/. A hash mismatch is a TRUST CHANGE —
                                    #   read what moved before pasting a new hash
pnpm -F @yozz.app/x509 anchors:build    # recompile src/root-bundle-generated.ts (COMMITTED)
pnpm -F @yozz.app/x509 anchors:check    # upstream today vs what we ship; the daily cron
                                    #   (trust-store.yml) runs exactly this
pnpm -F @yozz.app/x509 corpus:harvest   # only to REBUILD the corpus — network + openssl
pnpm -F @yozz.app/worker-api db:migrate:local   # apply migrations to wrangler dev's local D1
```

Expect 40 handshakes, 40 IMAP greetings from `live` (10) + `browser` (30 across Chromium, Firefox
and WebKit) together, with one pin per host across engines. `imap.larksuite.com` negotiates TLS 1.2;
the other nine negotiate TLS 1.3; none offers P-521.

## Mutation discipline

A security change is not done until its mutation bites: apply one mutation, run the focused
suite, confirm it goes red, revert. A test that stays green under the mutation it was written for
measures nothing. The vault, BoGo and pinning suites were all built this way.
