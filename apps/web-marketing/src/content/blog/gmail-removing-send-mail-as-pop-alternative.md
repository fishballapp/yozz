---
title: "Gmail is removing Send mail as and POP: your options · YOZZ"
description: "In January 2027 Gmail removes Send as for third-party addresses, POP fetching and Gmailify. What stops, what stays, and how to keep sending from your address."
heading: "Gmail is removing “Send mail as” and POP fetching: what to use instead"
summary: "What stops in January 2027, what stays, and five ways to keep receiving and sending as your own address."
targetQuery: "gmail removing send mail as pop3 alternative"
publishedOn: 2026-11-30
kind: "guide"
answer:
  - "In January 2027, Gmail removes “Send mail as” for third-party addresses, POP fetching from other accounts, and Gmailify. Gmail can still receive mail your other provider forwards to it, but forwarding does not let you reply from that address."
  - "To keep sending as it, move the address to Google Workspace, or send from something that uses the address’s own mail service: the provider’s webmail, a desktop app such as Thunderbird, or a webmail client that connects to your IMAP and SMTP servers, such as YOZZ."
---

## What stops and what stays

Google gives the month, not a day. Its
[help page about the change](https://support.google.com/mail/answer/17101213) calls late 2026 a
transition period: the features still work, but Gmail may restrict setting up new ones.

**Stops in January 2027:**

- **“Send mail as” for third-party addresses.** If your domain’s mail is hosted outside Google,
  writing as `you@yourdomain.com` from Gmail is the thing that ends.
- **POP fetching** (“Check mail from other accounts”). Gmail stops pulling mail in from your other
  provider.
- **Gmailify**, which applies Gmail features such as spam filtering to another provider’s account.

**Stays:**

- Mail Gmail already imported. Google says it will not be deleted.
- “Send as” for Google-hosted identities: other Gmail addresses and Google Workspace aliases.
- Mail your other provider forwards to your Gmail address.
- Reading your Gmail account from other mail apps.

**Check the phone app yourself.** Google says you can keep adding and using non-Google accounts in
the Gmail mobile app as you do today. The same page says you will no longer be able to send mail
from third-party accounts in Gmail on the web or in the mobile apps. If you rely on your phone,
read Google’s wording and send a test from the setup you plan to use.

## Your options

| Option | What you get | The catch |
| --- | --- | --- |
| Google Workspace | Your domain in Gmail, as a Google-hosted address | Paid per user. You set the domain up with Google, which usually means moving its mail there |
| Your provider’s webmail | Nothing new to install, and the right From address | A separate inbox for each provider |
| Desktop app, such as Thunderbird | Many accounts in one app, over IMAP and SMTP | Set up on each computer. It is not a web inbox |
| Forwarding, plus an SMTP service | Incoming mail still lands in Gmail | Replies as your domain have to be sent from another app |
| Webmail client, such as [YOZZ](/), over your IMAP and SMTP | Many addresses in one browser tab, each sending through its own server | Another service in the path. Check where it keeps your passwords and mail |

### Google Workspace

This is the choice if you want to keep working in Gmail with your domain. Google says Workspace
“Send as” and aliases are not affected.

### A desktop mail app

Add each account with its IMAP settings for incoming mail and its SMTP settings for outgoing.
Thunderbird is free, can show every account’s inbox in one view, and connects to your mail
servers from your computer.

### Forwarding and an SMTP service

Forwarding and sending are two separate jobs. A forwarding rule at your domain’s mail service
gets incoming mail to Gmail. An SMTP service lets an app send as your domain, but it does not
put the removed From option back into Gmail. You still need an app that can sign in to that SMTP
server. See [how to send from a custom domain](/blog/send-email-custom-domain-smtp-webmail), or
[replying from a domain forwarded with Cloudflare Email Routing](/blog/cloudflare-email-routing-send-email).

## Google’s caution about outside tools

Google warns that third-party tools offering to replace “Send as” often need your email password
or access tokens. That applies to any client you give a password to, YOZZ included. Find out
where it stores the password, who can read it and where your mail goes before you add an account.

## Before January 2027

1. In Gmail on a computer, open **Settings › See all settings › Accounts and Import**. List every
   address under **Send mail as** and every account under **Check mail from other accounts**.
2. For each one, find its mail host. You need to know where its mail arrives and which SMTP server
   may send for it.
3. Decide how new mail will reach you: forwarding at the host, or an app that reads the account over
   IMAP. If a mailbox only offers POP, forwarding is the route into Gmail.
4. Get the SMTP host, username and password. Make a new app password or SMTP credential if your
   provider offers them.
5. From the new setup, send a message to an address you control, reply to it, and check the From
   address on both.

## Doing it with YOZZ

YOZZ is a webmail client over accounts you already have. It does not host mailboxes or issue
addresses.

- **No limit on addresses.** Each sends through the SMTP server you give it.
- **An address needs no inbox.** Mark it **Send-only** when its mail arrives somewhere else.
- **One inbox for the rest.** Addresses with IMAP are read together or one at a time. See
  [how a unified IMAP inbox works](/blog/unified-inbox-multiple-imap-accounts-webmail).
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

Before you move your sending addresses, know that YOZZ is a **zero-knowledge webmail client**. Your
mail passwords are encrypted on your device before YOZZ stores them, with a key only you hold, and
our relay forwards your encrypted mail connections without being able to read them.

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
