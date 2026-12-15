---
title: "Roundcube alternative with no server to run: YOZZ vs Roundcube"
description: "YOZZ is an open-source, zero-knowledge webmail client and agent-native CLI over mailboxes you own. Roundcube is PHP webmail you host. Checked December 2026."
heading: "YOZZ vs Roundcube"
checkedOn: "December 2026"
verdict:
  - "YOZZ is an open-source (AGPL-3.0), zero-knowledge webmail client and agent-native CLI over the mailboxes you already own. Read several providers in one live inbox and send from your custom domains over your own SMTP, with no server to run and no mail password our servers can read."
  - "Roundcube does a different job: it is traditional PHP webmail for a server you control, with ManageSieve filters and a large choice of plugins."
products:
  - name: "YOZZ"
    verdict: "YOZZ is the pick if you want one open-source, zero-knowledge client over mailboxes at several providers, for you and your coding agents, with no server to run."
    bestFor: "YOZZ suits people with several addresses who want a unified inbox, a separate SMTP server for each address, and an open-source CLI (@yozz.app/cli) built for agents."
    tradeOffs: "YOZZ connects to mailboxes and does not host them. YOZZ signs in with a password over IMAP 993 and SMTP 465, so YOZZ does not connect to Microsoft mailboxes. YOZZ is minimal by design: no calendar, address book, server-side mail rules, plugins or notifications, and its web app checks mail only while open. YOZZ’s zero-knowledge claim covers the servers YOZZ runs: it does not add end-to-end encryption, and your mail host keeps its access."
    price: "YOZZ is free while in beta and open source (AGPL-3.0). YOZZ does not include a mailbox."
  - name: "Roundcube"
    verdict: "Roundcube is the pick if you want to run webmail on your own PHP server, or your mail host already runs Roundcube for you."
    bestFor: "Roundcube suits people and hosting companies who want webmail on their own server, set up their way."
    tradeOffs: "Roundcube opens one mailbox per login unless you add a plugin. Whoever runs the Roundcube server installs its updates, and that server handles your password and mail."
    price: "Roundcube is free (GPL-3.0 or later). A 1 GiB server to run Roundcube on costs $6 a month at DigitalOcean. Roundcube does not include a mailbox."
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
  two-way: what you read or archive in YOZZ changes in the real mailbox. Roundcube opens one
  mailbox per login, and plugins such as
  [ident_switch](https://packagist.org/packages/gecka/ident-switch) switch between accounts. In
  YOZZ you also choose an SMTP server for each address yourself, including [send-only addresses on
  a custom domain](/blog/send-email-custom-domain-smtp-webmail). Roundcube’s is set by its
  administrator.
- **No server to run or patch.** There is no PHP, web server, database or backup to look after, and
  our servers still cannot read your mail passwords. Roundcube’s 1.7 line had [seven security
  updates](https://github.com/roundcube/roundcubemail/releases) between 24 May and 23 November
  2026, each one for whoever runs the server to install.

## Who can read your mail

**YOZZ** is a zero-knowledge webmail client. Your mail passwords are encrypted on your device
before YOZZ stores them, with a key only you hold. Your browser makes the encrypted connection to
your mail server, and our relay forwards bytes it cannot read.

**Roundcube’s server** signs in to your mailbox for you, so your password and mail pass through it
in readable form. If you run that server, that is you. If your mail host runs it, they already hold
your mail.

Zero-knowledge describes the servers YOZZ runs. It does not add end-to-end encryption, and your
mail provider keeps the access it has. YOZZ sees operational metadata, such as your sign-in email
and which mail servers you connect to, as the [privacy policy](/privacy) lists. We serve the code
that encrypts. This describes the published code and today’s deployment, and the code is [public on
GitHub](https://github.com/fishballapp/yozz) so you can inspect it.

## What 1, 5 and 10 mailboxes cost

| Per month | 1 | 5 | 10 |
| --- | --- | --- | --- |
| YOZZ while in beta | $0 | $0 | $0 |
| Roundcube on a 1 GiB DigitalOcean server | $6 | $6 | $6 |
| Roundcube already run by your mail host | $0 | $0 | $0 |

Every row leaves out the mailboxes themselves, which you pay your mail host for either way. The
server is an example at [DigitalOcean’s December 2026
price](https://www.digitalocean.com/pricing/droplets), running webmail only. Running your own mail
server too usually takes a bigger one. The larger cost of running Roundcube yourself is time: a web
server, PHP, a database, backups and updates.

## When Roundcube is a different tool

Roundcube is built to be set up and extended on your own server. YOZZ is a hosted client kept
deliberately small: Inbox, Sent, Archive, Trash, Junk and drafts, over the IMAP and SMTP accounts
you already have. Roundcube is the tool for:

- **Webmail under your control.** You decide where it lives, who can reach it and when it changes.
- **Filters and plugins.** Its [ManageSieve
  plugin](https://github.com/roundcube/roundcubemail/tree/master/plugins/managesieve) sets up rules
  that run on your mail server while you are away, and Packagist lists [more than 200
  plugins](https://packagist.org/explore/?type=roundcube-plugin), calendars and two-step sign-in included.
- **Every folder, and shared contacts.** Roundcube manages your full IMAP folder tree and has an
  [address book with groups and LDAP](https://roundcube.net/about/).
- **Microsoft 365 and port 587.** Roundcube can be set up for OAuth sign-in, which Microsoft 365
  requires, and for SMTP on port 587. YOZZ signs in with a password over IMAP on port 993 and SMTP
  on port 465, so it does not connect to Microsoft mailboxes.
- **Rich text, PGP and languages.** Roundcube has a rich text editor, spell checking and a PGP
  plugin, in over 80 languages. YOZZ is in English, and you write plain text with a few Markdown
  marks.

## Use both

You can add a mailbox to YOZZ and keep Roundcube. Both work on the same mailbox over IMAP, so
nothing moves, and mail you read or archive in one is read or archived in the other. If Roundcube
is where your filters are, keep it for that.
