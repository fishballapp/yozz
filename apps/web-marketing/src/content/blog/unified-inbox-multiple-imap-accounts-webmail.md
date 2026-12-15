---
title: "Unified webmail inbox for multiple IMAP accounts · YOZZ"
description: "Read and reply to Gmail, work and custom-domain IMAP accounts in one inbox. Compare forwarding, desktop apps and webmail, and who gets access to your mail."
heading: "One web inbox for multiple IMAP accounts, without a second mailbox"
summary: "How to read and reply across several accounts, who can open your mail with each method, and what you give up without server sync."
targetQuery: "unified inbox multiple imap accounts webmail"
publishedOn: 2026-11-30
kind: "guide"
answer:
  - "To use several accounts on the web without moving their mail to another mail server, you need a client that reads each over IMAP, sends through its SMTP server, and does not sync your mailboxes into its own database. Ask any service that question: a unified inbox does not tell you where the mail goes."
  - "YOZZ reads each account from your browser through a relay that cannot read the connection, without copying message bodies into a server-side mailbox. The trade-off is no background sync or closed-tab notifications, and it adds no end-to-end encryption: your providers keep their access, and YOZZ sees operational metadata, detailed below."
---

## Four ways to get one inbox

| Method | Where your mail and logins go | While it is closed |
| --- | --- | --- |
| Forward everything to one provider | That provider receives a copy of each forwarded message | It keeps receiving |
| Webmail that syncs on its servers | The service holds a password or token for your accounts, and may keep copies of your mail. Check its policy | It can check mail and notify you |
| Desktop app, such as Thunderbird | The app connects from your computer and can keep mail there | Nothing is checked once the app has quit |
| [YOZZ](/) in a browser | Your browser reads each account. YOZZ stores logins and certain mail data encrypted | No sync or notifications |

The trade-off is access. A service that checks your mail while you are away needs something that
opens your mailbox while you are away. That can be worth it for alerts and server-side features.
Make it a deliberate choice.

If you want one view and do not need a browser, use a desktop app. Thunderbird is free and can
combine your inboxes without adding another web service.

Forwarding handles incoming mail only. To reply as the original address you still need
[a way to send through its SMTP service](/blog/send-email-custom-domain-smtp-webmail). Gmail users
who rely on it should also see
[what Gmail removes in January 2027](/blog/gmail-removing-send-mail-as-pop-alternative).

## What each account needs

For YOZZ, each inbox needs IMAP on **port 993** and SMTP on **port 465**, both over TLS, with a
username and password. Port 587 and OAuth sign-in are not supported.

- **Personal Gmail:** use an
  [app password](https://support.google.com/accounts/answer/185833), not your Google password.
  Google requires 2-Step Verification to make one, and does not offer app passwords on every
  account.
- **Work account:** ask whether your organisation allows IMAP, SMTP and password sign-in from
  another app. Its rules may block them. If it requires OAuth, it will not connect to YOZZ. We have
  not verified Microsoft work accounts or Exchange Online, so do not count on them.
- **Custom domain:** use the IMAP and SMTP settings from the company hosting its mail. The domain’s
  registrar may be a different company.

## Add the accounts to YOZZ

1. Create a YOZZ account and set up your vault with a passkey or password.
2. In **Add an address**, enter the first account. Check the IMAP and SMTP servers it finds, or
   enter them yourself.
3. Enter the username and password and choose **Test and add**. Both logins are checked before the
   address is stored.
4. Repeat for each account. Use **Send-only** for an address you send from but do not read here.

## Read and reply from the right address

- **Inbox** shows your connected inboxes together. Choose an address to see only its mail.
- A conversation that reached two of your addresses appears as one thread.
- A reply to received mail pre-fills **From** with the address of the mailbox it arrived in. For
  mail forwarded between accounts, that is the **destination mailbox**, so change **From** if you
  want to answer as the original address.
- **From** starts blank on a new message. The preview before Send shows the sender address and its
  SMTP host.
- A sent message is saved to that account’s Sent folder where the mailbox has one.
- Search covers your connected mailboxes. It filters what is on your device, then asks the mail
  servers for more. Trash and Junk are left out unless you ask for them.

## What you give up

- **No background sync or closed-tab notifications.** While the tab is open, YOZZ keeps an IMAP
  connection for each inbox. A hidden tab is still open; a closed one is not.
- **Not every folder.** YOZZ shows Inbox, Sent, Archive, Trash and Junk, plus its own drafts. It
  does not show your own folders, Gmail labels or Gmail’s All Mail, or drafts made in another app.
  Mail you archived in Gmail may not appear.
- **Older mail loads on request.** Each synced folder starts with its newest 200 messages. **Older
  mail** loads more.
- **A smaller app.** It is dark only, has no keyboard-shortcut layer and no native phone app. The
  web app works on a phone.

Keep your current mail app until you have checked that the folders and sign-in methods you need
work.

## Where your mail goes in YOZZ

Your unified inbox comes from YOZZ, a **zero-knowledge webmail client**: mail passwords are encrypted
on your device before YOZZ stores them, with a key only you hold, and TLS runs in your browser, so
the relay carries bytes it cannot read. **YOZZ does not create another readable copy of your
mailbox.** Your browser also keeps a mail cache on your device, which YOZZ does not encrypt.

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
