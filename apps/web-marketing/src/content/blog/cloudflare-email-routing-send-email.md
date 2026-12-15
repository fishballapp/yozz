---
title: "Send email with Cloudflare Email Routing · YOZZ"
description: "Cloudflare Email Routing forwards incoming mail only, and Gmail removes Send mail as in January 2027. Compare port 465 SMTP options and reply as your domain."
heading: "How to send and reply with Cloudflare Email Routing, without Gmail “Send mail as”"
summary: "Why the Gmail workaround stops in January 2027, how Cloudflare Email Sending and third-party SMTP compare on port 465, and how to reply from one inbox."
targetQuery: "cloudflare email routing send email"
publishedOn: 2026-12-12
kind: "guide"
answer:
  - "Cloudflare Email Routing handles incoming mail only: it forwards messages for you@yourdomain.com to another inbox and provides no SMTP server. The common workaround of replying through Gmail’s “Send mail as” ends in January 2027, when Google removes third-party “Send mail as”, POP fetch and Gmailify."
  - "Keep sending as your domain by pairing Cloudflare Email Routing with an outbound SMTP service on port 465 (such as SMTP2GO’s 1,000/month free plan, Resend’s 3,000/month free plan, Brevo’s 300/day free plan, or Cloudflare Email Sending on Workers Paid) and a client that uses it: a desktop app like Thunderbird, or a webmail client like YOZZ. One catch for YOZZ: Cloudflare Workers block outbound TCP to Cloudflare’s own IP ranges, so YOZZ cannot connect to smtp.mx.cloudflare.net."
---

## Why the Gmail workaround stops working

Most guides for sending from [Cloudflare Email Routing](https://developers.cloudflare.com/email-service/)
still tell you to add `you@yourdomain.com` under Gmail’s **Send mail as** using `smtp.gmail.com` and
a Google app password.

That route ends in **January 2027**. Google’s
[help page about the change](https://support.google.com/mail/answer/17101213) states that Gmail is
removing **“Send mail as” for third-party addresses**, POP fetching and Gmailify after a late-2026
transition period that may already restrict new setups. See
[what Gmail removes in January 2027](/blog/gmail-removing-send-mail-as-pop-alternative) for the
full list of what stops and what stays.

Cloudflare Email Routing itself keeps working: incoming mail for `you@yourdomain.com` still forwards
to your Gmail (or any other destination inbox) with no volume limit. What you need to replace is the
outbound half: an SMTP server allowed to send for your domain, and a mail client that lets you pick
`you@yourdomain.com` as **From**. [YOZZ](/) is a webmail client that does the second part: it sends as any address you own over the SMTP server you give it.

## Four ways to send as your domain

| Option | Outbound SMTP (port 465) | Plan and limits | Works with |
| --- | --- | --- | --- |
| [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/examples/email-sending/smtp/) (beta) | `smtp.mx.cloudflare.net` (username `api_token` + API token; domain onboarded for Email Sending) | Workers Free sends to verified destination addresses only; [Workers Paid](https://developers.cloudflare.com/email-service/platform/pricing/) ($5/month) includes 3,000 emails/month to any recipient, then $0.35 per 1,000 | Desktop apps (Thunderbird, Apple Mail) and scripts; **not YOZZ** |
| Dedicated SMTP relay ([SMTP2GO](https://www.smtp2go.com/pricing/), [Resend](https://resend.com/pricing), [Brevo](https://www.brevo.com/pricing/)) | `mail.smtp2go.com`, `smtp.resend.com`, `smtp-relay.brevo.com` | Free plans: SMTP2GO up to 1,000/month (no card); Resend 3,000/month (100/day, up to 3 domains); Brevo 300/day | Desktop apps and webmail clients over your SMTP, including YOZZ |
| Forwarding with SMTP ([Forward Email](https://forwardemail.net/en/faq)) | `smtp.forwardemail.net` | Paid plan with SMTP access | Replaces Cloudflare’s MX records; desktop apps and YOZZ |
| Full mailbox host (Fastmail, Migadu, Google Workspace) | Provider’s own IMAP and SMTP | Paid mailbox plan | Replaces Cloudflare’s MX records; provider’s webmail, desktop apps, or YOZZ (with password login on 993/465) |

Provider plans were checked on 12 December 2026. Resend and Cloudflare Email Sending are built
primarily for transactional application email, so check each provider’s sending terms before relying
on a free tier for daily personal correspondence.

### Why Cloudflare Email Sending does not work with YOZZ

If you already pay for Cloudflare Workers, `smtp.mx.cloudflare.net` on port 465 looks like the
shortest path, and it works well from a desktop mail app such as Thunderbird or Apple Mail.

It does **not** work through YOZZ’s web app. `smtp.mx.cloudflare.net` resolves to Cloudflare’s own
IP ranges (`162.159.205.26` to `162.159.205.28` and `2606:4700:f5::14` to `2606:4700:f5::16`), and
[Cloudflare Workers block outbound TCP connections to Cloudflare IP ranges](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/).
Because YOZZ’s relay runs on Cloudflare Workers, it cannot open a socket to
`smtp.mx.cloudflare.net`. To keep using Cloudflare Email Routing with YOZZ, pick a non-Cloudflare
SMTP host on port 465.

### Port 465 checks from YOZZ’s SMTP stack

YOZZ connects only over implicit TLS on port 465 (no port 587 STARTTLS) and authenticates with
`AUTH PLAIN` or `AUTH LOGIN`. On 12 December 2026, we ran our live `@yozz.app/tls` and
`@yozz.app/smtp` probe (`pnpm -F @yozz.app/smtp live`) against common outbound SMTP hosts:

| Host (port 465) | Implicit TLS + X.509 | AUTH offered | Advertised message limit (`SIZE`) | Outside Cloudflare IPs |
| --- | --- | --- | --- | --- |
| `mail.smtp2go.com` | Pass | `PLAIN`, `LOGIN` (plus SCRAM, CRAM) | 50 MiB (52,428,800 B) | Yes |
| `smtp.resend.com` | Pass | `PLAIN`, `LOGIN` | 40 MiB (41,943,040 B) | Yes |
| `smtp-relay.brevo.com` | Pass | `PLAIN`, `LOGIN`, `CRAM-MD5` | 20 MiB (20,971,520 B) | Yes |
| `smtp.forwardemail.net` | Pass | `PLAIN`, `LOGIN` | 50 MiB (52,428,800 B) | Yes |
| `smtp.mx.cloudflare.net` | Pass (direct from Node) | `PLAIN`, `LOGIN` | 25 MiB (26,214,400 B) | No (Cloudflare IP range) |

Not every transactional relay serves implicit TLS on port 465: in the same probe,
`smtp.postmarkapp.com` timed out after 15 seconds because Postmark uses STARTTLS ports instead.

The probe ran directly from Node and verifies the TLS handshake, certificate chain, server banner
and `EHLO` capabilities. The first four hosts resolve outside Cloudflare’s IP ranges and meet
YOZZ’s port 465 and `AUTH` requirements; you still need your own verified domain and credentials at
the chosen provider to sign in and send.

## Keep your Cloudflare DNS records valid

When you turn on Cloudflare Email Routing, Cloudflare places an SPF `TXT` record on your root
domain (`@`):

```txt
v=spf1 include:_spf.mx.cloudflare.net ~all
```

RFC 7208 allows **one** `v=spf1` TXT record per hostname. Adding a second `v=spf1` record on your
root domain triggers an SPF `permerror` and causes receiving mail servers to fail your SPF check.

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
Forward Email or a full mailbox host), disable Email Routing first so Cloudflare removes its
managed records, then publish the new provider’s SPF and DKIM records alone.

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

With Cloudflare Email Routing forwarding incoming mail to your existing mailbox (such as personal
Gmail) and an SMTP relay ready for outbound mail, you need a client that holds both:

- **A desktop app (Thunderbird or Apple Mail):** add your destination mailbox over IMAP, then add
  your domain’s SMTP server (including `smtp.mx.cloudflare.net` on port 465 if you use Cloudflare
  Email Sending on Workers Paid) as an outgoing identity. Nothing sits between your computer and
  your mail servers.
- **YOZZ in a browser:** connect your destination mailbox over IMAP and SMTP, and add
  `you@yourdomain.com` as a **Send-only** address over your non-Cloudflare port 465 SMTP server.

### Setting it up in YOZZ

1. Create a YOZZ account and set up your vault with a passkey or password.
2. Add the destination mailbox where Cloudflare forwards your domain’s mail (for personal Gmail,
   connect over IMAP port 993 and SMTP port 465 with a Google
   [app password](https://support.google.com/accounts/answer/185833); Google requires 2-Step
   Verification to create one and does not offer app passwords on every account).
3. Open **Add an address** again and enter `you@yourdomain.com`. Cloudflare Email Routing publishes
   no IMAP or SMTP autoconfig, so YOZZ will not auto-fill a server for the domain.
4. Tick **Send-only**, then enter your outbound SMTP host (such as `mail.smtp2go.com`,
   `smtp.resend.com` or `smtp-relay.brevo.com`) and port **465**.
5. Enter the SMTP username and password (for
   [Resend’s SMTP relay](https://resend.com/docs/send-with-smtp), the username is `resend` and the
   password is your API key; for SMTP2GO and Brevo, enable SMTP/transactional access and use the
   SMTP credentials created in their dashboards), then choose **Test and add**. YOZZ verifies the
   TLS connection and login before storing the address.
6. Compose a message, pick `you@yourdomain.com` under **From**, check the sender address and SMTP
   host on **Preview**, and send a test to another address you own.

If you want to read several forwarded or standalone mailboxes together in the same stream, see
[one web inbox for multiple IMAP accounts](/blog/unified-inbox-multiple-imap-accounts-webmail).

## Three quirks of forwarding plus send-only

Pairing free inbound forwarding with a separate SMTP relay works well for side projects and
low-volume personal domains, as long as you plan around three trade-offs:

- **Replies pre-fill the destination mailbox in From.** When Cloudflare forwards a message addressed
  to `you@yourdomain.com` into your Gmail inbox, YOZZ sees that it arrived in Gmail and pre-fills
  **From** with your Gmail address on reply. Switch **From** to `you@yourdomain.com` before you
  send.
- **Send-only mail has no provider Sent folder.** YOZZ saves mail sent from a send-only address as
  an encrypted record in your vault, which is the only copy it keeps. Because YOZZ has no vault
  recovery, losing every way to unlock your vault loses those copies. Add one of your real
  mailboxes in **Bcc** when you want a permanent copy at your mail provider.
- **Forwarded mail faces stricter spam checks.** Forwarding does not behave identically to native
  delivery: destination providers such as Gmail sometimes filter forwarded messages more strictly
  than mail arriving at a native mailbox. If that becomes frequent, moving your domain’s MX records
  to a full mailbox host avoids forwarding altogether.

Check YOZZ’s own connection limits before switching too: IMAP on port 993 and SMTP on port 465 only
(no port 587 STARTTLS and no OAuth sign-in), no custom folders, Gmail labels or Gmail’s All Mail,
and no background sync or closed-tab notifications.

## What YOZZ can and cannot see

YOZZ is a **zero-knowledge webmail client**. Your IMAP and SMTP passwords are encrypted on your
device before YOZZ stores them, with a key only you hold. Your browser makes the encrypted TLS
connection to each mail server through our relay, which forwards bytes it cannot read.

The boundary:

- **It does not add end-to-end encryption to your email.** Your existing mailbox provider,
  Cloudflare Email Routing and your outbound SMTP provider keep whatever access they already have.
- **We keep encrypted vault records under your key,** including mail credentials, drafts,
  attachments, send-only sent mail, mailbox header lists without bodies and remote-image choices.
- **We can see operational metadata,** such as your sign-in email, session details and which IMAP or
  SMTP hosts your browser connects to through the relay, as set out in the
  [privacy policy](/privacy).
- **We serve the code that does the encrypting,** so you can audit its
  [source](https://github.com/fishballapp/yozz), but that cannot guarantee a future web deployment
  will not be malicious.
