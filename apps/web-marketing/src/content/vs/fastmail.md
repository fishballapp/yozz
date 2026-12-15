---
title: "Fastmail alternative if you already have mailboxes: YOZZ vs Fastmail"
description: "YOZZ is an open-source, zero-knowledge webmail client and agent-native CLI over mailboxes you own. Fastmail hosts the mailbox. Checked December 2026."
heading: "YOZZ vs Fastmail"
checkedOn: "December 2026"
verdict:
  - "YOZZ is an open-source (AGPL-3.0), zero-knowledge webmail client and agent-native CLI over the mailboxes you already own. Read several providers in one live inbox and send from your custom domains over your own SMTP, without giving another service mail passwords it can read."
  - "Fastmail does a different job: it hosts your mailbox, calendar and contacts. A Fastmail mailbox on an IMAP-capable plan can be one of the accounts you read in YOZZ. Many people are comparing the two now because Gmail drops third-party “Send mail as” and POP fetch in January 2027, and either one can replace them."
relatedLink:
  href: "/blog/gmail-removing-send-mail-as-pop-alternative"
  label: "What Gmail is dropping in January 2027"
products:
  - name: "YOZZ"
    verdict: "YOZZ is the pick if your mailboxes already have a home and you want one open-source, zero-knowledge client over them, for you and your coding agents."
    bestFor: "YOZZ suits people with addresses at several providers who want a unified inbox, a separate SMTP server for each address, and an open-source CLI (@yozz.app/cli) built for agents."
    tradeOffs: "YOZZ connects to mailboxes and does not host them. YOZZ signs in with a password over IMAP 993 and SMTP 465, so YOZZ does not connect to Microsoft mailboxes. YOZZ is minimal by design: no calendar, address book, server-side mail rules or notifications, and its web app checks mail only while open. YOZZ’s zero-knowledge claim covers the servers YOZZ runs: it does not add end-to-end encryption, and your mail host keeps its access."
    price: "YOZZ is free while in beta and open source (AGPL-3.0). YOZZ does not include a mailbox, so you still pay your mail host."
  - name: "Fastmail"
    verdict: "Fastmail is the pick if you need somewhere for your mail to live."
    bestFor: "Fastmail suits people and teams who want email, calendar and contacts from one paid provider."
    tradeOffs: "Fastmail charges for each person. Fastmail’s servers process your mail unencrypted to run the service. Mail from accounts elsewhere is copied into Fastmail, not kept in sync."
    price: "Fastmail Individual costs $6 a month or $60 a year, with your own domain. Fastmail Business Standard costs the same for each user. Fastmail’s US prices are shown, before tax."
---

## What makes YOZZ different

- **Open-source, zero-knowledge webmail.** Your mail passwords and vault records are encrypted on
  your device with a key only you hold. Your browser opens TLS straight to your mail servers
  through a relay that only copies encrypted bytes, so YOZZ’s servers never hold a readable copy of
  your mailbox. The web app, API server, relay and CLI are [open source on
  GitHub](https://github.com/fishballapp/yozz) under AGPL-3.0, and the `tls`, `x509`, `imap` and
  `smtp` libraries under them are MIT.
- **Open-source, agent-native CLI.** `@yozz.app/cli` gives [coding agents and terminal
  workflows](/blog/ai-agent-email-imap-smtp-cli) the same encrypted vault. Sign in once with
  `yozz login`, approved in your browser, so the CLI reads your vault on your machine and agents
  can call it without putting raw IMAP or SMTP passwords into prompts or `.env` files. Commands
  print JSON, with mail kept under `untrusted` fields so an agent can tell it from instructions.
  `yozz list --wait` listens for new mail with IMAP `IDLE`. `yozz draft` is separate from
  `yozz send`, which sends only the draft version it names, so your agent’s permission rules can
  hold a message before it goes out.
- **One live inbox, with SMTP for each address.** Connect mailboxes that sign in with a password
  over IMAP on port 993 and SMTP on port 465, at Gmail, Fastmail or your own domain’s host, into
  [one unified inbox](/blog/unified-inbox-multiple-imap-accounts-webmail). It is direct and
  two-way: what you read or archive in YOZZ changes in the real mailbox. Fastmail’s [fetch from
  other addresses](https://www.fastmail.help/hc/en-us/articles/1500000278022) makes a one-way copy
  of the inbox, from up to 10 of them. In YOZZ each address also uses its own SMTP server,
  including [send-only addresses on a custom
  domain](/blog/send-email-custom-domain-smtp-webmail). Fastmail can also send through an outside
  address’s SMTP server.
- **Your mailboxes stay where they live.** There is nothing to migrate, no MX record to touch, and
  no per-seat fee to read and send across addresses you already own.

## Who can read your mail

**YOZZ** is a zero-knowledge webmail client. Your mail passwords are encrypted on your device
before YOZZ stores them, with a key only you hold. Your browser makes the encrypted connection to
your mail server, and our relay forwards bytes it cannot read.

**Fastmail** stores mail on encrypted disks and limits staff access. It also
[says](https://www.fastmail.help/hc/en-us/articles/1500000280221) its systems need to process
unencrypted data to run features such as search.

Zero-knowledge describes the servers YOZZ runs. It does not add end-to-end encryption, and your
mail provider keeps the access it has, so reading a Fastmail mailbox in YOZZ changes nothing about
what Fastmail can see. YOZZ sees operational metadata, such as your sign-in email and which mail
servers you connect to, as the [privacy policy](/privacy) lists. We serve the code that encrypts.
This describes the published code and today’s deployment, and the code is [public on
GitHub](https://github.com/fishballapp/yozz) so you can inspect it.

## What 1, 5 and 10 custom-domain addresses cost

| Per month | 1 | 5 | 10 |
| --- | --- | --- | --- |
| YOZZ while in beta, without the mailboxes | $0 | $0 | $0 |
| Fastmail Individual: one person has every address | $6 | $6 | $6 |
| Fastmail Business Standard: each address is its own user | $6 | $30 | $60 |

**YOZZ adds nothing to what you pay now.** It works over mailboxes you already have. If you have no
mail host yet, you need one first, and Fastmail is a good choice.

**Fastmail charges for people, not addresses.** One account can have [at least 600
aliases](https://www.fastmail.help/hc/en-us/articles/1500000277382), so ten addresses for yourself
cost the same as one. Paying yearly brings $6 a month down to $5. A family of up to six can share
the Family plan for $14 a month, and a business can mix in Basic users at $4, without IMAP or
SMTP.

These are [Fastmail’s US prices](https://www.fastmail.com/pricing/us/) before tax, checked
December 2026. Other countries have their own.

## When Fastmail is a different tool

Fastmail is built to be your mail provider. YOZZ is built to read and send across the IMAP (port
993) and SMTP (port 465) accounts you already have, using password sign-in (so it does not connect
to Microsoft mailboxes), and shows Inbox, Sent, Archive, Trash, Junk and drafts rather than custom
folders. Fastmail is the tool for:

- **A hosted mailbox, calendar and contacts.** Individual comes with [50 GB for all
  three](https://www.fastmail.com/pricing/us/).
- **Native phone apps.** Fastmail’s [iPhone and Android
  apps](https://www.fastmail.help/hc/en-us/articles/360060590873) notify you when mail arrives.
  YOZZ runs in your browser, on a phone too.
- **Mail handled while you are away.** Rules sort mail into folders as it arrives, Snooze brings
  it back later and Scheduled Send posts it at a time you set. [Masked
  Email](https://www.fastmail.help/hc/en-us/articles/4406536368911) makes a separate address for
  each sign-up.
- **JMAP and support.** Fastmail documents an [API](https://www.fastmail.com/dev/) on JMAP, an
  open mail standard, and lists 24/7 support on every plan.

## Use both

A Fastmail mailbox works in YOZZ beside your others, live over IMAP, so mail you read or archive in
one is read or archived in the other. You need a plan with IMAP and SMTP, which the Basic plans
leave out, and an [app password](https://www.fastmail.help/hc/en-us/articles/1500000278342). The
servers are `imap.fastmail.com` on port 993 and `smtp.fastmail.com` on port 465. YOZZ shows Inbox,
Sent, Archive, Trash, Junk and drafts, so mail that Fastmail’s rules file into a custom folder will
not appear in YOZZ.

If you are choosing because Gmail is dropping “Send mail as”, see [what ends in January
2027](/blog/gmail-removing-send-mail-as-pop-alternative). Either one can replace it.
