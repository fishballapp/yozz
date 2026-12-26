---
title: "Send email with Cloudflare Email Routing · YOZZ"
description: "Cloudflare Email Routing, ImprovMX Free, Porkbun and Namecheap forwarding handle incoming mail only. Compare port 465 SMTP relays, paid tiers and DNS setup."
heading: "How to send and reply with Cloudflare Email Routing (and ImprovMX, Porkbun or Namecheap)"
summary: "Why free forwarding still needs an outbound SMTP server even after Gmail kept Send as, live port 465 checks across eight hosts, and how to keep DNS aligned."
targetQuery: "cloudflare email routing send email"
publishedOn: 2026-12-12
updatedOn: 2026-12-26
kind: "guide"
answer:
  - "Cloudflare Email Routing handles incoming mail only: it forwards messages for you@yourdomain.com to another inbox and provides no SMTP server. The same is true of free email forwarding on ImprovMX, Porkbun and Namecheap. Although Google confirmed on 16 December 2026 that Gmail’s “Send as” stays supported (while POP fetch and Gmailify on the web end in January 2027), replying cleanly as your domain still needs an authenticated outbound SMTP server rather than routing through personal smtp.gmail.com."
  - "Pair free inbound forwarding with an outbound SMTP service on port 465 (such as SMTP2GO’s 1,000/month free plan, Resend’s 3,000/month free plan, Brevo’s 300/day free plan, ImprovMX Light at $50/year, or Cloudflare Email Sending on Workers Paid) and use it from Gmail “Send as”, a desktop app like Thunderbird, or a webmail client like YOZZ. One catch for YOZZ: Cloudflare Workers block outbound TCP to Cloudflare’s own IP ranges, so YOZZ cannot connect to smtp.mx.cloudflare.net."
---

## Why free forwarding still needs an outbound SMTP server

[Cloudflare Email Routing](https://developers.cloudflare.com/email-service/) forwards incoming mail
for `you@yourdomain.com` to your Gmail or another destination mailbox with no volume limit, but it
gives you no outbound SMTP server.

Older tutorials told users to work around that by adding `you@yourdomain.com` in Gmail’s **Send
mail as** through `smtp.gmail.com` and a Google app password. On **16 December 2026**, Google
updated its
[third-party email support page](https://support.google.com/mail/answer/17101213) to confirm that
**“Send as” stays supported** in Gmail, while **POP fetching (“Check mail from other accounts”) and
Gmailify on the web still end in January 2027** (see
[what Gmail removes in January 2027](/blog/gmail-removing-send-mail-as-pop-alternative)).

Even with Gmail keeping “Send as”, sending custom-domain mail through personal `smtp.gmail.com`
leaves your domain’s SPF and DKIM unaligned, shows a “via gmail.com” header in many clients, and
fails stricter DMARC policies. The clean fix is a real outbound SMTP server authenticated for your
domain. Once you have one, you can use it inside Gmail’s **Send mail as**, in a desktop app like
Thunderbird, or in [YOZZ](/), a webmail client that sends as any address you own over the SMTP
server you give it while reading your real IMAP inboxes in one tab.

## Free forwarding compared: Cloudflare, ImprovMX, Porkbun and Namecheap

If you are choosing between Cloudflare Email Routing and the free forwarding built into ImprovMX or
your domain registrar, all four free plans share the same gap: **none include outbound SMTP**.

| Service | Free forwarding (receive-only) | Paid SMTP or mailbox upgrade | Outbound SMTP host (port 465) | Works with YOZZ |
| --- | --- | --- | --- | --- |
| [Cloudflare Email Routing](https://developers.cloudflare.com/email-service/) | Unlimited inbound forwards; no SMTP | [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/platform/pricing/) (beta): Workers Free sends to verified addresses only; Workers Paid ($5/month) includes 3,000 sends/month, then $0.35 per 1,000 | `smtp.mx.cloudflare.net` (username `api_token` + API token) | **No** (Cloudflare Workers block outbound TCP to Cloudflare IPs) |
| [ImprovMX](https://improvmx.com/pricing/) | 1 domain, 25 aliases, 500 forwards/day; no SMTP | **Light** ($50/year: 5 domains, 750 SMTP sends/month) or **Premium** ($9/month: 30 domains, 12,000 SMTP sends/month) | `smtp.improvmx.com` | **Yes** (Send-only on port 465; no IMAP mailbox) |
| [Porkbun](https://porkbun.com/products/email) | Up to 20 forwards/domain ($3/year per extra address, no catch-all); no SMTP | **Porkbun Email** ($36/year per mailbox, $3/month billed annually, 10 GB) | `smtp.porkbun.com` (plus `imap.porkbun.com` on 993) | **Yes** (full IMAP 993 + SMTP 465 mailbox) |
| [Namecheap](https://www.namecheap.com/hosting/email/) | Up to 100 forwards/domain on Namecheap DNS; no SMTP | **Private Email** (Launch $14.88/year for 1 mailbox / 5 GB / 10 aliases; Expand $41.88/year; Scale $71.88/year) | `mail.privateemail.com` (IMAP 993 and SMTP 465) | **Yes** (full IMAP 993 + SMTP 465 mailbox) |

Each service has a distinct trade-off if you want both receiving and sending:

- **Cloudflare Email Routing** is free with unlimited inbound volume if Cloudflare hosts your DNS,
  but outbound sending needs either a separate SMTP relay (free tiers below) or Cloudflare Email
  Sending on Workers Paid ($5/month).
- **ImprovMX** keeps forwarding and outbound SMTP under one dashboard once you move to Light
  ($50/year) or Premium ($9/month), and its [SMTP server](https://improvmx.com/guides/smtp-introduction/)
  supports port 465 implicit TLS. It does not host an IMAP mailbox.
- **Porkbun** includes 20 free forwards per domain with no catch-all; upgrading to Porkbun Email
  ($36/year per mailbox) replaces forwarding with a real 10 GB IMAP/SMTP mailbox.
- **Namecheap** includes up to 100 free forwards per domain on Namecheap DNS; upgrading to Private
  Email (from $14.88/year for 1 mailbox and 5 GB) gives you a full IMAP/SMTP mailbox, though
  Namecheap’s free forwarding and Private Email cannot run simultaneously on the same domain.

## Pairing free forwarding with a dedicated SMTP relay

If you want to stay on free inbound forwarding (Cloudflare Email Routing, ImprovMX Free, Porkbun
Free or Namecheap Free) without paying for a mailbox, add a standalone SMTP relay on port 465:

| Option | Outbound SMTP (port 465) | Plan and limits (checked 26 December 2026) | Works with |
| --- | --- | --- | --- |
| [SMTP2GO](https://www.smtp2go.com/pricing/) | `mail.smtp2go.com` | Free plan: up to 1,000 emails/month (no card) | Gmail “Send as”, desktop apps, YOZZ |
| [Resend](https://resend.com/pricing) | `smtp.resend.com` | Free plan: 3,000 emails/month (100/day) | Gmail “Send as”, desktop apps, YOZZ |
| [Brevo](https://www.brevo.com/pricing/) | `smtp-relay.brevo.com` | Free plan: up to 300 emails/day (no card) | Gmail “Send as”, desktop apps, YOZZ |
| [Forward Email](https://forwardemail.net/en/faq) | `smtp.forwardemail.net` | Enhanced Protection ($3/month): unlimited domains and aliases, 10 GB storage, IMAP + SMTP | Replaces existing MX records; Gmail “Send as”, desktop apps, YOZZ |

Provider plans were checked on 26 December 2026. Resend, Brevo and Cloudflare Email Sending are
built primarily for transactional application email, so check each provider’s sending terms before
relying on a free tier for daily personal correspondence.

### Why Cloudflare Email Sending does not work with YOZZ

If you already pay for Cloudflare Workers, `smtp.mx.cloudflare.net` on port 465 looks like the
shortest path, and it works well from Gmail’s “Send as” or a desktop mail app such as Thunderbird
or Apple Mail.

It does **not** work through YOZZ’s web app. `smtp.mx.cloudflare.net` resolves to Cloudflare’s own
IP ranges (`162.159.205.26` to `162.159.205.28` and `2606:4700:f5::14` to `2606:4700:f5::16`), and
[Cloudflare Workers block outbound TCP connections to Cloudflare IP ranges](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/).
Because YOZZ’s relay runs on Cloudflare Workers, it cannot open a socket to
`smtp.mx.cloudflare.net`. To keep using Cloudflare Email Routing with YOZZ, pick a non-Cloudflare
SMTP host on port 465.

### Port 465 checks from YOZZ’s SMTP stack

YOZZ connects only over implicit TLS on port 465 (no port 587 STARTTLS) and authenticates with
`AUTH PLAIN` or `AUTH LOGIN`. On 26 December 2026, we ran our live `@yozz.app/tls` and
`@yozz.app/smtp` probe (`pnpm -F @yozz.app/smtp live`) against eight common forwarding, registrar
and relay SMTP hosts:

| Host (port 465) | Implicit TLS + X.509 | AUTH offered | Advertised message limit (`SIZE`) | Outside Cloudflare IPs |
| --- | --- | --- | --- | --- |
| `smtp.improvmx.com` | Pass | `LOGIN`, `PLAIN` | Not advertised in `EHLO` | Yes |
| `smtp.porkbun.com` | Pass | `PLAIN`, `LOGIN`, `CRAM-MD5` | 50 MiB (52,428,800 B) | Yes |
| `mail.privateemail.com` | Pass | `PLAIN`, `LOGIN` | 80 MiB (83,886,080 B) | Yes |
| `mail.smtp2go.com` | Pass | `PLAIN`, `LOGIN` (plus SCRAM, CRAM) | 50 MiB (52,428,800 B) | Yes |
| `smtp.resend.com` | Pass | `PLAIN`, `LOGIN` | 40 MiB (41,943,040 B) | Yes |
| `smtp-relay.brevo.com` | Pass | `PLAIN`, `LOGIN`, `CRAM-MD5` | 20 MiB (20,971,520 B) | Yes |
| `smtp.forwardemail.net` | Pass | `PLAIN`, `LOGIN` | 50 MiB (52,428,800 B) | Yes |
| `smtp.mx.cloudflare.net` | Pass (direct from Node) | `PLAIN`, `LOGIN` | 25 MiB (26,214,400 B) | No (Cloudflare IP range) |

Not every transactional relay serves implicit TLS on port 465: in our earlier probe,
`smtp.postmarkapp.com` timed out after 15 seconds because Postmark uses STARTTLS ports instead.

We also probed `imap.porkbun.com` and `mail.privateemail.com` on port 993 (`@yozz.app/imap` live) on
26 December 2026; both completed implicit TLS and X.509 validation with `AUTH=PLAIN` (plus `LOGIN`
on Namecheap) and resolve outside Cloudflare’s IP ranges.

The probes run directly from Node and verify the TLS handshake, certificate chain, server banner and
capabilities. The first seven SMTP hosts resolve outside Cloudflare’s IP ranges and meet YOZZ’s port
465 and `AUTH` requirements; you still need your own verified domain and credentials at the chosen
provider to sign in and send.

## Keep your Cloudflare DNS records valid

When you turn on Cloudflare Email Routing, Cloudflare places an SPF `TXT` record on your root
domain (`@`):

```txt
v=spf1 include:_spf.mx.cloudflare.net ~all
```

RFC 7208 allows **one** `v=spf1` TXT record per hostname. Adding a second `v=spf1` record on your
root domain triggers an SPF `permerror` and causes receiving mail servers to fail your SPF check.
The same single-SPF rule applies if your DNS is at Porkbun or Namecheap.

What to change in **Cloudflare Dashboard › DNS › Records** depends on how your outbound SMTP
provider authenticates your domain:

- **Providers that use a subdomain or CNAME for Return-Path** (such as SMTP2GO’s CNAME records,
  [Resend’s domain verification](https://resend.com/docs/dashboard/domains/introduction), or
  [Cloudflare Email Sending’s `cf-bounce` subdomain](https://developers.cloudflare.com/email-service/concepts/email-authentication/)):
  leave your root `v=spf1 include:_spf.mx.cloudflare.net ~all` record untouched and publish the
  provider’s subdomain or CNAME records alongside it.
- **Providers that ask for an `include:` on your root domain:** edit the existing root TXT record so
  both `include:` mechanisms sit in one string, keeping your existing policy (`~all` or `-all`) at
  the end and staying within SPF’s 10-DNS-lookup limit:

```txt
v=spf1 include:_spf.mx.cloudflare.net include:<your-smtp-provider-spf> ~all
```

If you move off Cloudflare Email Routing to a service that replaces your MX records (such as
ImprovMX, Porkbun Email, Namecheap Private Email, Forward Email or a full mailbox host), disable
Email Routing first so Cloudflare removes its managed records, then publish the new provider’s MX,
SPF and DKIM records alone.

Also publish the **DKIM** records (`_domainkey` TXT or CNAME) your SMTP service gives you, and add a
**DMARC** TXT record at `_dmarc.yourdomain.com` if you do not have one yet:

```txt
v=DMARC1; p=none
```

Send a test message to a Gmail address you control, open the message menu and choose **Show
original** to confirm SPF, DKIM and DMARC pass, and that at least SPF or DKIM aligns with your
visible **From** domain (relays that use their own Return-Path pass DMARC through your aligned DKIM
signature). For a broader walkthrough of custom-domain DNS and SMTP settings, see
[how to send from a custom domain over SMTP](/blog/send-email-custom-domain-smtp-webmail).

## Read and reply from one inbox

With free inbound forwarding sending incoming mail to your existing mailbox (such as personal Gmail)
and an authenticated SMTP relay ready for outbound mail, you have three ways to send and reply:

- **Gmail “Send as” with your external SMTP:** stays supported after Google’s December 2026 update.
  Add `you@yourdomain.com` under **Settings › Accounts and Import › Send mail as** using your SMTP
  relay’s host, port and credentials. Keep in mind that Gmail stops fetching separate mailboxes via
  POP on the web in January 2027, so this works only for forwarded mail rather than two-way IMAP
  inboxes.
- **A desktop app (Thunderbird or Apple Mail):** add your destination mailbox over IMAP, then add
  your domain’s SMTP server (including `smtp.mx.cloudflare.net` on port 465 if you use Cloudflare
  Email Sending on Workers Paid) as an outgoing identity. Nothing sits between your computer and
  your mail servers.
- **YOZZ in a browser:** connect your destination mailbox (and any other real IMAP mailboxes, such
  as Porkbun Email or Namecheap Private Email) over IMAP 993 and SMTP 465, and add any forwarded
  domain address as **Send-only** over a non-Cloudflare port 465 SMTP server.

### Setting it up in YOZZ

1. Create a YOZZ account and set up your vault with a passkey or password.
2. Add the destination mailbox where your domain’s mail is forwarded (for personal Gmail, connect
   over IMAP port 993 and SMTP port 465 with a Google
   [app password](https://support.google.com/accounts/answer/185833); Google requires 2-Step
   Verification to create one and does not offer app passwords on every account).
3. Open **Add an address** again and enter `you@yourdomain.com`. Free forwarders such as Cloudflare
   Email Routing publish no IMAP or SMTP autoconfig, so YOZZ will not auto-fill a server for the
   domain.
4. Tick **Send-only**, then enter your outbound SMTP host (such as `mail.smtp2go.com`,
   `smtp.resend.com`, `smtp-relay.brevo.com` or `smtp.improvmx.com`) and port **465**.
5. Enter the SMTP username and password (for
   [Resend’s SMTP relay](https://resend.com/docs/send-with-smtp), the username is `resend` and the
   password is your API key; for ImprovMX, SMTP2GO and Brevo, create SMTP credentials in their
   dashboards), then choose **Test and add**. YOZZ verifies the TLS connection and login before
   storing the address.
6. Compose a message, pick `you@yourdomain.com` under **From**, check the sender address and SMTP
   host on **Preview**, and send a test to another address you own.

If you want to read several forwarded or standalone mailboxes together in the same stream, see
[one web inbox for multiple IMAP accounts](/blog/unified-inbox-multiple-imap-accounts-webmail).

## Three quirks of forwarding plus send-only

Pairing free inbound forwarding with a separate SMTP relay works well for side projects and
low-volume personal domains, as long as you plan around three trade-offs:

- **Replies pre-fill the destination mailbox in From.** When a forwarder delivers a message
  addressed to `you@yourdomain.com` into your Gmail inbox, YOZZ sees that it arrived in Gmail and
  pre-fills **From** with your Gmail address on reply. Switch **From** to `you@yourdomain.com`
  before you send.
- **Send-only mail has no provider Sent folder.** YOZZ saves mail sent from a send-only address as
  an encrypted record in your vault, which is the only copy it keeps. Because YOZZ has no vault
  recovery, losing every way to unlock your vault loses those copies. Add one of your real
  mailboxes in **Bcc** when you want a permanent copy at your mail provider.
- **Forwarded mail faces stricter spam checks.** Forwarding does not behave identically to native
  delivery: destination providers such as Gmail sometimes filter forwarded messages more strictly
  than mail arriving at a native mailbox. If that becomes frequent, moving your domain’s MX records
  to a full mailbox host (such as Porkbun Email, Namecheap Private Email, Fastmail or Forward Email)
  avoids forwarding altogether.

Check YOZZ’s own connection limits before switching too: IMAP on port 993 and SMTP on port 465 only
(no port 587 STARTTLS and no OAuth sign-in), no custom folders, Gmail labels or Gmail’s All Mail,
and no background sync or closed-tab notifications.

## What YOZZ can and cannot see

YOZZ is a **zero-knowledge webmail client**. Your IMAP and SMTP passwords are encrypted on your
device before YOZZ stores them, with a key only you hold. Your browser makes the encrypted TLS
connection to each mail server through our relay, which forwards bytes it cannot read.

The boundary:

- **It does not add end-to-end encryption to your email.** Your existing mailbox provider, your
  forwarding service and your outbound SMTP provider keep whatever access they already have.
- **We keep encrypted vault records under your key,** including mail credentials, drafts,
  attachments, send-only sent mail, mailbox header lists without bodies and remote-image choices.
- **We can see operational metadata,** such as your sign-in email, session details and which IMAP or
  SMTP hosts your browser connects to through the relay, as set out in the
  [privacy policy](/privacy).
- **We serve the code that does the encrypting,** so you can audit its
  [source](https://github.com/fishballapp/yozz), but that cannot guarantee a future web deployment
  will not be malicious.
