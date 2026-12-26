---
title: "Gmail is removing POP fetch and Gmailify (Send as stays) · YOZZ"
description: "Google confirmed on 16 December 2026 that Gmail keeps third-party Send as, while POP fetching and Gmailify on the web end in January 2027. Compare forwarding, IMAP and SMTP options."
heading: "Gmail is removing POP fetching and Gmailify in January 2027 (and keeping “Send as”)"
summary: "What ends in January 2027 after Google’s December 2026 update, why forwarding alone lacks SMTP, and how Cloudflare, ImprovMX, Porkbun, Namecheap and YOZZ compare."
targetQuery: "gmail removing send mail as pop3 alternative"
publishedOn: 2026-11-30
updatedOn: 2026-12-26
kind: "guide"
answer:
  - "On 16 December 2026, Google updated its Gmail help page to confirm that “Send as” for third-party addresses and custom domains is staying. What still ends in January 2027 on Gmail for the web is POP fetching (“Check mail from other accounts”) and Gmailify."
  - "If you use Gmail on the web to pull mail from another provider over POP, you can switch to auto-forwarding into Gmail (one-way copies that do not sync read or delete actions back), move to your provider’s webmail, use a desktop IMAP app like Thunderbird, or read every mailbox live over IMAP and SMTP in a webmail client such as YOZZ."
---

## What stops in January 2027 and what stays

Google updated its
[help page on third-party email support](https://support.google.com/mail/answer/17101213) on
**16 December 2026** after customer feedback. If you saw an earlier notice warning that “Send mail
as” was ending, Google now states that third-party “Send as” stays supported and existing setups do
not need to change.

**Stops on Gmail for the web in January 2027:**

- **POP fetching (“Check mail from other accounts”).** Gmail on the web stops pulling new mail from
  third-party mailboxes over POP3. New POP setups were closed earlier in 2026; existing setups stop
  syncing in January 2027.
- **Gmailify.** Third-party accounts on the web lose Gmail spam filtering and inbox organisation.

**Stays supported:**

- **“Send as” for third-party addresses and custom domains.** Both personal Gmail and Google
  Workspace keep “Send as” on the web and in the mobile apps, including addresses configured with an
  external outgoing SMTP server.
- **Mail Gmail already imported.** Google states previously imported messages will not be deleted.
- **Auto-forwarding into Gmail.** Another provider can still forward incoming mail to your
  `@gmail.com` inbox.
- **Third-party accounts in the Gmail mobile app.** You can still add non-Google mailboxes as
  separate IMAP accounts on Android, iPhone and iPad (or POP on Android), without Gmailify features.
- **Reading Gmail from other mail apps.** External clients such as Thunderbird, Apple Mail and
  [YOZZ](/) can still connect to Gmail over IMAP and SMTP (or POP).

## Your options after POP fetching ends

If you currently pull an external mailbox into Gmail on the web, pick between forwarding copies into
Gmail or reading the mailbox live over IMAP:

| Option | How mail is read and sent | The catch |
| --- | --- | --- |
| Auto-forward to Gmail + Gmail “Send as” | Provider forwards incoming mail to Gmail; Gmail replies through your external SMTP server | One-way copy: reading, archiving or deleting in Gmail does not sync back to the source mailbox, and forwarding can trip spam filters |
| Your provider’s webmail | Native inbox and sending for that domain | A separate tab and login for every provider |
| Desktop IMAP app (Thunderbird, Apple Mail) | Live two-way IMAP sync and per-account SMTP on your computer | Installed per computer; not a browser inbox |
| Gmail mobile app | Separate IMAP accounts in one phone app | Mobile only; does not restore third-party mail in Gmail on the web |
| Webmail client over your IMAP and SMTP, such as [YOZZ](/) | Many inboxes in one browser tab over live IMAP (port 993), each sending through its own SMTP server (port 465) | Another service in the path; check where it keeps passwords and mail, plus YOZZ’s port and folder limits below |

### Auto-forwarding into Gmail

This is the smallest change if you want to stay inside Gmail on the web. Turn on automatic
forwarding at your other mail host so new messages land in Gmail, and keep using Gmail’s **Send
mail as** with that host’s SMTP server to reply.

Two limits apply. First, Gmail holds forwarded copies rather than syncing with the original mailbox,
so archiving or deleting a message in Gmail leaves it untouched at the other provider. Second, if
your domain uses a **free forwarding service** rather than a hosted mailbox, forwarding gives you no
SMTP server to plug into Gmail or any other client.

### A desktop mail app or live IMAP webmail

If you want read, starred, archive and trash actions to stay in sync across devices, switch from POP
or forwarding to **IMAP**. A desktop app such as Thunderbird connects directly from your computer
for free. If you want the same multi-account IMAP inbox in a browser without copying your mailboxes
onto another company’s servers, a zero-knowledge webmail client such as YOZZ connects over IMAP and
SMTP directly from your browser.

## Domain forwarding and SMTP: Cloudflare, ImprovMX, Porkbun and Namecheap

Many people affected by Gmail’s changes run custom domains on free forwarding or registrar email.
Free forwarding handles incoming mail only; none of these four free tiers include an outbound SMTP
server.

Provider prices and limits below were checked on 26 December 2026, and each port 465 SMTP server
(plus Porkbun and Namecheap IMAP on port 993) was verified live with YOZZ’s `@yozz.app/tls`,
`@yozz.app/smtp` and `@yozz.app/imap` stack on the same day.

| Provider | Free forwarding (receive-only) | Paid SMTP or mailbox option | Port 465 SMTP / 993 IMAP in YOZZ |
| --- | --- | --- | --- |
| [Cloudflare Email Routing](https://developers.cloudflare.com/email-service/) | Unlimited inbound forwards; no SMTP | [Cloudflare Email Sending](https://developers.cloudflare.com/email-service/platform/pricing/) (beta, `smtp.mx.cloudflare.net`): Workers Paid ($5/month) includes 3,000 sends/month to any recipient, then $0.35 per 1,000 | **Not in YOZZ** (Cloudflare Workers block outbound TCP to Cloudflare IPs); works in Gmail “Send as” or desktop apps |
| [ImprovMX](https://improvmx.com/pricing/) | 1 domain, 25 aliases, 500 forwards/day; no SMTP | **Light** ($50/year: 5 domains, 750 SMTP sends/month) or **Premium** ($9/month: 30 domains, 12,000 SMTP sends/month) via `smtp.improvmx.com` | **Pass** on SMTP 465 (`AUTH LOGIN, PLAIN`, send-only; no IMAP mailbox) |
| [Porkbun](https://porkbun.com/products/email) | Up to 20 forwards/domain ($3/year per extra address, no catch-all); no SMTP | **Porkbun Email** ($36/year per mailbox, $3/month billed annually, 10 GB) via `imap.porkbun.com` and `smtp.porkbun.com` | **Pass** on IMAP 993 (`AUTH=PLAIN`) and SMTP 465 (`AUTH PLAIN, LOGIN, CRAM-MD5`, 50 MiB limit) |
| [Namecheap](https://www.namecheap.com/hosting/email/) | Up to 100 forwards/domain on Namecheap DNS; no SMTP | **Private Email** (Launch $14.88/year for 1 mailbox / 5 GB / 10 aliases; Expand $41.88/year; Scale $71.88/year) via `mail.privateemail.com` | **Pass** on IMAP 993 (`AUTH=PLAIN, LOGIN`) and SMTP 465 (`AUTH PLAIN, LOGIN`, 80 MiB limit) |

If you stay on free inbound forwarding at Cloudflare, ImprovMX, Porkbun or Namecheap and only need
outbound SMTP for replies, pair it with a free-tier SMTP relay on port 465 (such as SMTP2GO’s
1,000/month free plan, Resend’s 3,000/month free plan, or Brevo’s 300/day free plan) and verify your
domain’s SPF and DKIM records. See
[sending and replying with Cloudflare Email Routing](/blog/cloudflare-email-routing-send-email) for
the full port 465 probe table and DNS setup, or
[how to send from a custom domain over SMTP](/blog/send-email-custom-domain-smtp-webmail).

## Before January 2027

1. In Gmail on a computer, open **Settings › See all settings › Accounts and Import**.
2. List every account under **Check mail from other accounts** (and any account linked through
   Gmailify). Those are the connections that stop syncing in January 2027.
3. For each account, decide whether to turn on auto-forwarding at its provider (keeping one-way
   copies in Gmail) or switch to live IMAP in Thunderbird, the Gmail mobile app, or a webmail client
   such as YOZZ.
4. Look up the provider’s IMAP host (port 993) and SMTP host (port 465), and create an app password
   or dedicated SMTP credential if the provider offers one.
5. Check **Send mail as** too: it continues working, so confirm each custom-domain entry points at a
   real domain-authenticated SMTP server rather than an unaligned workaround.
6. Send a test message to an address you control, reply to it, and check both the **From** address
   and whether read/archive state matches what you expect.

## Doing it with YOZZ

YOZZ is a webmail client over accounts you already have. It does not host mailboxes or issue
addresses.

- **Live IMAP instead of POP fetch.** Connect Gmail, Porkbun Email, Namecheap Private Email,
  Fastmail, Migadu or any other port 993/465 mailbox and read them together or one at a time. Read,
  archive and trash sync directly to each mailbox. See
  [how a unified IMAP inbox works](/blog/unified-inbox-multiple-imap-accounts-webmail).
- **No limit on addresses.** Each sends through the SMTP server you give it.
- **An address needs no inbox.** Mark a forwarded domain address **Send-only** over ImprovMX paid
  SMTP, SMTP2GO, Resend or Brevo when its incoming mail arrives somewhere else.
- **You see who you are sending as.** **From** starts blank on a new message, and the preview
  before Send shows the sender address and its SMTP host.

If mail for your domain is forwarded into a Gmail account you read in YOZZ, a reply pre-fills
**From** with the **Gmail address**, because that is the mailbox it arrived in. Change **From** to
your domain address before you send.

Check these limits first:

- IMAP on port 993 and SMTP on port 465 only. There is no port 587 and no OAuth sign-in.
- Gmail connects over IMAP and SMTP with an
  [app password](https://support.google.com/accounts/answer/185833), not Google sign-in.
- YOZZ does not read your own folders or labels, or Gmail’s All Mail. Mail kept only there,
  including mail you archived in Gmail, may not appear.
- Nothing syncs in the background, so there are no notifications while the tab is closed.

## What YOZZ can and cannot see

Before you connect your accounts, know that YOZZ is a **zero-knowledge webmail client**. Your mail
passwords are encrypted on your device before YOZZ stores them, with a key only you hold, and our
relay forwards your encrypted mail connections without being able to read them. **YOZZ does not
create another readable copy of your mailbox.**

The boundary:

- **It does not add end-to-end encryption to your email.** Your existing mail providers keep the
  access they already have.
- **We keep encrypted vault records under your key,** including mail credentials, drafts,
  attachments, send-only sent mail, mailbox header lists without bodies and remote-image choices.
- **We can see operational metadata,** such as your sign-in email, session details and mail server
  connections, as set out in the [privacy policy](/privacy).
- **We serve the code that does the encrypting,** so you can audit its
  [source](https://github.com/fishballapp/yozz), but that cannot guarantee a future web deployment
  will not be malicious.
