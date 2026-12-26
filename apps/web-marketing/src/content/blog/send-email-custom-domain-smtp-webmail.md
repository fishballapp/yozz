---
title: "Send email from a custom domain with SMTP in webmail · YOZZ"
description: "Send as you@yourdomain.com from a browser: choose an SMTP server, set up SPF, DKIM and DMARC, use port 465, and add an address even if it has no inbox."
heading: "How to send email from your custom domain over SMTP, from a browser"
summary: "What you need from your mail provider, the DNS records to set, and how to add a sending address with no inbox behind it."
targetQuery: "send email from custom domain smtp webmail"
publishedOn: 2026-11-30
kind: "guide"
answer:
  - "You need a mail service that is allowed to send for your domain, its SMTP server name and login, and the DNS records it asks for. Then use a webmail that sends through that server: your mail host’s own, one you host yourself, or a client that accepts your SMTP settings."
  - "YOZZ is one such client. It sends each address through its own SMTP server on port 465, and the address does not need an inbox connected in YOZZ."
---

## Get an SMTP server for your domain

SMTP is how your mail app hands a message to a service for delivery. Owning a domain does not
give you an SMTP server, and neither does every service that receives or forwards its mail. A
webmail client such as [YOZZ](/) takes that server’s host and login and sends through it.

- **Your current mailbox host:** find the settings in its help pages, and check that your plan
  allows SMTP from other apps.
- **[Fastmail](https://www.fastmail.help/hc/en-us/articles/1500000278342):** `smtp.fastmail.com`,
  port 465, with an app password. Basic plans do not include IMAP or SMTP.
- **[Forward Email](https://forwardemail.net/en/faq):** `smtp.forwardemail.net`, port 465. Sending
  needs a paid plan with SMTP access.
- **[Cloudflare Email Sending](https://developers.cloudflare.com/email-service/examples/email-sending/smtp/)
  (beta, desktop or non-Cloudflare clients only):** `smtp.mx.cloudflare.net`, port 465. The username
  is `api_token` and the password is an API token. Cloudflare describes it as
  [transactional email](https://developers.cloudflare.com/email-routing/), and sending to any
  recipient [needs Workers Paid](https://developers.cloudflare.com/email-service/platform/pricing/).
  It does not work with YOZZ: Cloudflare Workers block outbound TCP connections to Cloudflare’s own
  IP ranges, so YOZZ’s relay cannot reach `smtp.mx.cloudflare.net`.

Provider terms were checked on 30 November 2026.

**Cloudflare Email Routing is not a mailbox.** It forwards incoming mail, or passes it to a
Worker. You can pair it with a mailbox you already have for receiving, but you still need an
SMTP server to send. Email Sending, listed above, is a separate product. For that setup in detail,
see [sending and replying with Cloudflare Email Routing](/blog/cloudflare-email-routing-send-email).

## Set up SPF, DKIM and DMARC

Receiving servers use three DNS records to check that mail claiming to be from your domain is
allowed. Copy the values from your sending service. Your mail app does not create them.

- **SPF** is a TXT record listing who may send for a domain. Keep **one SPF record per name**. If
  you already have one, merge the new service into it as the service instructs.
- **DKIM** is a signature the sending service adds. You publish the public key records it gives
  you. Different services use different names, so they can sit side by side.
- **DMARC** is a TXT record at `_dmarc.yourdomain.com`. It passes when SPF or DKIM passes for a
  domain that matches your From address, and tells receivers what to do when neither does.

If you have no DMARC record, this one asks receivers to take no action on failures while you test:

```
v=DMARC1; p=none
```

To test, send a message to a Gmail address you control. Open it, choose **Show original** from the
message menu, and look for SPF, DKIM and DMARC results. Google lists what it expects in its
[sender guidelines](https://support.google.com/mail/answer/81126).

## Enter the connection settings

- **Host:** the SMTP server your service names.
- **Port:** 465, which uses TLS from the first byte. Apps often label it “SSL/TLS”. Many apps also
  offer port 587 with STARTTLS, but YOZZ does not.
- **Username:** often your full email address. Some services issue a different one.
- **Password:** an app password or SMTP credential where the service offers one. Some require it
  and reject your normal password. It is also one you can revoke on its own.
- **From address:** one the service lets that login send as.

Using `smtp.gmail.com` for a domain hosted elsewhere leaves SPF and DKIM unaligned and can add a
“via gmail.com” header. If you currently pull another mailbox into Gmail on the web, see
[what Gmail removes in January 2027](/blog/gmail-removing-send-mail-as-pop-alternative).

## Choose where you write

- **Your host’s webmail** is the shortest route if one provider holds the mailbox and sends its
  mail.
- **A desktop app** such as Thunderbird lets you choose an outgoing SMTP server for each identity,
  if you do not need a browser.
- **A webmail client with your own SMTP** is useful when your addresses use different services. A
  web page cannot open an ordinary SMTP connection itself, so find out what connects on its behalf
  and whether that service can read your password and messages. To read those accounts together too,
  see [one web inbox for multiple IMAP accounts](/blog/unified-inbox-multiple-imap-accounts-webmail).

## Add the address in YOZZ

1. Create a YOZZ account. Sign in with the emailed link, then set up a passkey or
   password for your vault.
2. In **Add an address**, enter `you@yourdomain.com`. YOZZ looks up server settings using only the
   domain.
3. Tick **Send-only** if you do not want YOZZ to read an inbox for this address.
4. Check the SMTP host and port. If the lookup found nothing, enter them from your provider.
5. Enter the username and password, then choose **Test and add**. YOZZ checks the SMTP login before
   it stores the address.
6. Write a message, pick the address under **From**, choose **Preview**, check the sender and SMTP
   host, then send it to yourself as a test.

If your service gives one SMTP login several permitted addresses, add each address you want to
send from. There is no limit on how many.

## If the address has no inbox

A send-only address is a normal address in YOZZ. Three things work differently:

- **Replies do not come to it inside YOZZ.** They go where your domain’s incoming mail settings
  send them. Without a mailbox or forwarding rule there, you will not receive them.
- **Forwarded mail needs a From check.** If replies are forwarded to another mailbox you read in
  YOZZ, your next reply pre-fills **From** with **that mailbox’s address**. Switch **From** to your
  domain address.
- **There is no Sent folder.** YOZZ keeps the sent message as an encrypted record in your vault,
  the only copy it makes. There is no vault recovery: lose your passkey or password and that copy is
  gone. Add one of your mailboxes as Bcc if you also want a copy there.

YOZZ needs a provider that accepts a username and password over TLS on port 465. It has no OAuth
sign-in, so a service that requires OAuth will not connect.

## What YOZZ holds when you send

When you send through YOZZ, a **zero-knowledge webmail client**, your SMTP password is encrypted on
your device before YOZZ stores it, with a key only you hold. Your browser makes the encrypted
connection to the SMTP server, and our relay forwards bytes it cannot read.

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
