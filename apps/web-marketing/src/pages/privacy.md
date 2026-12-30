---
layout: ../layouts/Policy.astro
title: Privacy policy
description: What YOZZ's servers hold and can read, what they cannot, what your browser keeps, who else handles your data, why, for how long, and how to delete it.
updated: 30 December 2026
---

YOZZ is a zero-knowledge webmail client: a client over mail accounts you already have. Our servers
cannot read your mail passwords, the encrypted records YOZZ keeps for you, or mail crossing our
relay. They can see some things, and this page lists them. It covers the app at mail.yozz.app, its
server at api.yozz.app, the `yozz` command-line tool, and this site at yozz.app with its blog,
its comparison pages and these policy pages.

Zero-knowledge describes the servers we run. It is not end-to-end encrypted email: your mail
provider keeps whatever access it already has. And because we serve the code that encrypts, this
describes the published code and today's deployment, which you can check at
[github.com/fishballapp/yozz](https://github.com/fishballapp/yozz).

## Who we are

YOZZ is made by Fishball Ltd, a company registered in England and Wales (company number 16287336),
with its registered office at 66 Paul Street, London, EC2A 4NA. It is the controller of the
personal data described here. Write to us at [yo@fishball.app](mailto:yo@fishball.app).

## What our servers cannot read

- **Your mail passwords and server settings.** Your device encrypts them before YOZZ stores them,
  with a key made from your password or your passkey. That key never reaches us.
- **Your vault key during device pairing.** When you link another browser with a QR code or link,
  the unlocked browser wraps your vault key under an ephemeral key agreed directly between the two
  browsers. Our servers relay that ciphertext for up to 60 seconds and cannot open it.
- **Mail crossing the relay.** Your browser opens the encrypted connection (TLS) to your mail
  server itself. The relay copies bytes it has no key for, and stores none of them.
- **What we store for you, sealed under your key:**
  - your drafts, and the files you attach to them;
  - mail sent from an address with no mailbox, of which YOZZ keeps the only copy;
  - a copy of each mailbox's list, so a new device shows it at once: for every folder YOZZ syncs
    except Junk (Inbox, Sent, Archive, Trash and Drafts), each message's sender and recipients
    (to, cc and bcc), subject, date, size, flags, message IDs and attachment names, and no bodies;
  - which messages and senders you have allowed remote images for.

Your mail's bodies, subjects and senders, and your mail passwords, never reach our servers in the
clear.

## What our servers can see

- **The email address you sign in with**, and when your account was made. It cannot be changed.
- **How you sign in**: a password or a passkey. With a password, we keep a hash of a value your
  device derives from it, which cannot open your vault.
- **Each sign-in session**: when it started, when it was last renewed and when it ends, and the IP
  address and browser (user agent) it was made from. A session created by linking from another
  device inherits the approving session's start time for sensitive account actions.
- **Your passkeys**: each one's public key, the name it is shown under (made from your browser and
  device, such as "Chrome on Mac", unless you rename it), the kind of authenticator, whether it is
  synced, how it connects (such as USB or built in) and when it was added.
- **Each `yozz` command-line tool you approve**: the name you gave it, its public keys, when it was
  approved and when it was last used.
- **Your encrypted records and files**: how many you keep, the kind of each record (an address, a
  draft and so on), their sizes and when they changed.
- **A sign-in link or passkey sign-in in progress**: the address or account it is for, and a
  random code that matches it.
- **A device pairing in progress**: a random pairing ID, which side started it,
  a hash of a single-use polling token, the ephemeral public keys exchanged by the two browsers,
  the wrapped vault key once approved, when it expires, and (once tied to an account) your account
  ID and the approving session's ID and start time.
- **Which mail servers you connect to through the relay**, when, and how many bytes cross. Our
  servers keep none of this beyond the logs below.
- **The domain of an address you add**, when YOZZ looks up its mail settings for you.

### Logs

Our servers run on Cloudflare, which keeps logs of requests to them for 7 days: a request's time,
the address it asked for and its result. A connection through the relay names the mail server and
port in its address, and a settings lookup names the domain. When a relay connection fails, the log
also records the mail server's hostname, port, resolved IP address (when looked up), failure code
and reason, how long the attempt took, and any connection error message. Cloudflare sees your IP
address with every request, as any host does.

## Analytics, on the home page, blog and comparison pages only

We count visits to the home page, yozz.app/, the blog, yozz.app/blog and its posts, and the
comparison pages under yozz.app/vs, with PostHog, in PostHog's EU cloud: page views, time on the
page, and clicks on their sign-up ("Start using YOZZ") and "Log in" links. Nothing else is recorded: no session recordings, no
heatmaps, no automatic click tracking, no scroll depth.

- **Before you choose** in the cookie banner, we count your visit without cookies, and nothing is
  stored in your browser. PostHog tells visitors apart by a hash of your IP address and browser,
  made with a value that changes every day and is then deleted, so it cannot follow you from one
  day to the next.
- **If you accept**, PostHog stores a random ID in a cookie and in your browser's storage, so it
  can tell a returning visitor from a new one, and it records that you accepted. It also works out
  your country and city from your IP address before discarding the address.
- **If you reject**, we keep counting your visits without cookies, as before you chose. If you
  had accepted before, PostHog's cookie and its stored ID are removed; an ID for the browser tab
  stays in session storage until you close the tab. PostHog keeps a note in your browser that you
  declined.

Each count carries the full address of the page, including any campaign tags in it (such as
`utm_source`), with advertising click IDs masked; the page's title; the page you came from; your
browser's user agent, which names your browser, operating system and their versions; the kind of
device; your browser's language and time zone; the size of your screen and of the browser window;
and the time. After you accept, it also carries the random ID and IDs for your visit and browser
tab, and the page and referrer you arrived with.

PostHog receives your IP address with each count, as any server does. Our project is set to discard
it, so PostHog does not store it.

Change your mind any time with "Cookie settings" at the foot of any of these pages, or at
[yozz.app/?cookie-settings](/?cookie-settings), which opens the choice. A visit to that page is
counted only if you accept.

The app at mail.yozz.app, these policy pages, error pages and the command-line tool send nothing to
PostHog. The app runs at its own address, apart from yozz.app, so PostHog's code never runs on the
app's address or beside what mail.yozz.app stores.

## Feedback you choose to send

The app's Send feedback dialog (and Report a problem, beside some errors) sends a note to Fishball
Feedback at feedback.fishball.app, a service Fishball Ltd runs for all its apps. Nothing is sent
until you press Send feedback. A note is not part of your encrypted vault: it is stored in plain
text, and we can read it.

- **Technical details of a mail error, only if you include them:** when you open Report a problem
  beside an error from one of your mail servers, the dialog offers Include technical details. It
  is off until you tick it, and View details shows the exact text first. Ticked, the note adds:
  the step that failed (such as storing a copy in Sent), your mail server's host and port, the
  standard kind of folder involved (such as Sent or Archive; this field never holds your own
  folder names), the protocol code the server answered with, and one short line of the server's
  reply. Before that line leaves your device, email addresses, message IDs, quoted text, IP
  addresses and long codes are removed from it, and so are the addresses, logins, passwords and
  recipients YOZZ knows for that message; it is then cut to 120 characters. A server can still
  word its reply in ways we cannot predict, so read the text under View details before you send.
- **From the `yozz` command-line tool:** when one of your mail servers fails, the tool may print a
  `reportUrl`: a link to the feedback page at feedback.fishball.app, pre-filled with the same
  technical details, the tool's version and the command that failed. The tool never opens it or
  sends anything itself. The details sit after the `#` in the link, so they reach no server when
  the page loads; the page shows the exact text, you can change it there, and nothing is sent
  unless you submit it. A tool pointed at a server other than api.yozz.app prints no such link.
- **What a note carries:** your message; the topic, if you pick one (bug, idea or other); a reply
  email, if you leave one (the dialog fills in the address you sign in with, and you can change or
  clear it); and any files you attach, up to 10, as you chose them, with their names. With them
  go the app (YOZZ), the platform (web), whether it is the live app or a development build, the
  kind of screen you opened the dialog on (such as `/settings/new` or `/m/[view]`, never the page
  address itself, which holds email addresses and message IDs), and your browser's language.
- **What it does not carry:** your account ID, any analytics ID, your device or operating system
  version, your mail servers (unless you include technical details), which message you were
  reading, or anything from your mailboxes.
- **Where it goes:** the note and its files are stored on Cloudflare, in a database and a private
  file store. To limit how often notes can be sent, the service keeps a keyed hash of your IP
  address (not the address itself) with each note and file, and clears it after 48 hours. On the
  live app, subject to hourly rate limits, Forward Email sends a plain-text copy of each note to
  yo@fishball.app: your message, the reply email if you gave one, the details above, the names of
  any files and a private signed link to view the note and its files (valid for 90 days; files are
  not attached to the email). When you leave a reply email on the live app, Forward Email also
  attempts one short plain-text confirmation from `noreply@feedback.fishball.app` (without
  repeating your message or attachments), subject to per-address and hourly rate limits.
- **How long:** a note and its files are deleted 365 days after you send them. Files uploaded but
  never sent with a note are deleted after about 2 hours. The email copy stays in our mailbox until
  we delete it: the 365-day deletion does not reach it.
- **Deleting it sooner:** Delete account does not remove feedback you have already sent: it is
  kept apart from your account. Write to [yo@fishball.app](mailto:yo@fishball.app), with the
  reference the dialog showed you (`fb_` and 24 characters) if you have it, and we will delete the
  note, its files and the email copy.

## Cookies and what your browser keeps

On **api.yozz.app**:

- `__Secure-better-auth.session_token` keeps you signed in. It lasts 7 days and is renewed, at most
  once a day, while you use YOZZ. Logging out ends it.
- `__Secure-better-auth-passkey` lasts 5 minutes, while you sign in with a passkey or add one. It
  matches your browser to that sign-in.

On **yozz.app**, the site, only for its cookie choice and analytics:

- `ph_<project key>_posthog`, a cookie, only if you accept analytics: PostHog's random ID. It lasts
  1 year, belongs to yozz.app alone, and is never sent to mail.yozz.app or api.yozz.app.
- `fishball.cookie-consent`, in local storage: your cookie banner choice. It has no expiry: it stays
  until you clear this site's data in your browser.
- PostHog's `__ph_opt_in_out_<project key>`, in local storage: a note of whether you accepted or
  declined, once you choose; and, if you accept, `ph_<project key>_posthog`, the same random ID as
  the cookie.
- PostHog's `ph_<project key>_posthog` and `ph_<project key>_window_id`, in session storage, which
  goes when you close the tab, only if you accept.

On **mail.yozz.app**, the app, with no analytics and no cookies of its own. In the browser's local
storage:

- The app's layout: pane widths (`yozz:rail-width`, `yozz:list-width`), how messages are shown
  (`yozz:reading-mode`) and whether to ask before loading remote images
  (`yozz:ask-before-remote-images`).
- `yozz:draft:<account ID>`, a readable copy of the message you are writing, so a reload does not
  lose it. It goes when you send or discard the message. Logging out and deleting your account
  leave it.

In its session storage, which goes when you close the tab:

- `yozz:reloaded-for-preload`, the time the app last reloaded itself after an update.

In its IndexedDB database `yozz-device-state`:

- Your unlock keys, in a form the page cannot export.
- A cache of your mailbox lists and of the messages the app has fetched, kept readable on the
  device as any mail app's cache is, not encrypted by YOZZ.
- Revision marks: for each of your encrypted records, the version this device last saw. No content.
- TLS session tickets, one for each mail server (host and port) you have connected to, so
  reconnecting is faster. Each is used once.

Until 1 December 2026 the app was served from yozz.app itself. A browser that used it before then
keeps what the app stored there (including its old `yozz-signed-in` cookie), under yozz.app, until
you clear that site's data; the site never reads it.

The **`yozz` command-line tool** keeps, on the computer it runs on: its sign-in key, in
`credentials.json` under your config folder (usually `~/.config/yozz/`); its revision marks, under
`~/.local/state/yozz/`; and its mail cache, encrypted, under `~/.cache/yozz/`.

### What logging out and deleting remove from your devices

- **Logging out** in the app ends the session, and in this browser deletes your unlock keys and
  the mail cache. It leaves the revision marks, the TLS session tickets, the layout settings, any
  copy of a message you were writing, and, on yozz.app, your cookie choice and PostHog's storage.
  Your other devices are not touched.
- **Deleting your account** in the app does the same in this browser, and also deletes the
  revision marks. On your other devices it ends every session, but what each browser keeps stays
  there until you clear mail.yozz.app's data in it.
- **`yozz logout`** revokes the tool's key and deletes its files on that computer (the sign-in key,
  unless it came from the `YOZZ_CLI_KEY` environment variable, the revision marks and the cache). Deleting your account revokes every tool's key, but leaves their files until you
  run `yozz logout` on each computer or delete the folders above.

## Who else handles your data

- **Cloudflare** hosts yozz.app, mail.yozz.app and api.yozz.app: the site, the app, our database,
  the encrypted files, the relay and the logs above. It also hosts feedback.fishball.app and the
  feedback you send to it. Everything listed under "What our servers can see" is held there.
  [Privacy policy](https://www.cloudflare.com/privacypolicy/)
- **Cloudflare's DNS resolver** (cloudflare-dns.com) answers lookups. Our servers ask it for your
  mail servers' addresses and for an added domain's mail records. In the app, your browser asks it
  directly for the keys that check who sent a message, so it sees the domains of the mail you
  open, from your IP address.
- **Forward Email** (forwardemail.net) sends your sign-in links, the email copy of feedback you
  send, and the short confirmation email when you leave a reply address. It receives your email
  address and the link, and the feedback emails described above.
  [Privacy policy](https://forwardemail.net/en/privacy)
- **Mail settings lookups.** When you add an address, our servers ask for its mail settings:
  Mozilla's Thunderbird settings database (autoconfig.thunderbird.net), the domain's own settings
  servers if it has them, and the mail provider found through the domain's MX record (that
  provider's settings servers, and the Thunderbird database's entry for it). They receive the
  domain, or the provider's domain, from our servers, not your address.
- **PostHog**, in its EU cloud, counts visits to the home page, the blog and the comparison pages
  (above).
  [Privacy policy](https://posthog.com/privacy)
- **Remote images.** If you load a message's remote images, your browser fetches them from
  wherever the sender put them, and that server sees your IP address.
- **The `yozz` command-line tool** connects to your mail servers directly from your computer, not
  through our relay, and asks your computer's own DNS resolver for the keys that check who sent a
  message. It reaches api.yozz.app for your encrypted records.

We do not sell your data or use it for advertising.

## Why we use it, and on what lawful basis

- **To provide YOZZ under our agreement with you** (contract): your account, signing in and its
  sessions, your passkeys and approved command-line tools, the vault, the relay, the mail settings
  lookup and the sign-in emails. We need your email address to make an account: it is how you sign
  in and where your sign-in links go.
- **In our legitimate interests:**
  - keeping YOZZ working and secure: the request logs, the IP address and browser recorded with
    each session, and limits on how often the relay and settings lookup can be used;
  - knowing how many people visit the home page, the blog and the comparison pages, and whether
    they lead them to try YOZZ: the count without cookies. You can object at any time by writing to us;
  - reading the feedback you choose to send, confirming receipt, fixing what it reports and
    answering you if you left a reply email, and the 48-hour IP hash that limits how often notes
    can be sent.
- **With your consent:** PostHog's cookie and storage, and what they allow: recognising a returning
  visitor and working out your country and city. Withdraw it at any time with "Cookie settings".

The cookies and storage the app needs to work (the session, your unlock keys and the cache) and the
note of your cookie choice are strictly necessary, so they need no consent.

## How long we keep it

- **Your account and everything stored for it:** until you delete the account.
- **A sign-in session** stops working when you log out or 7 days after it was last renewed. Its
  record, with its IP address and browser, is deleted when you log out, when an expired session's
  cookie is next used, or when you delete your account. A session that expired in a browser that
  never comes back stays in our database until you delete your account.
- **A sign-in link** works for 10 minutes; a passkey sign-in in progress, for 5. Each one's record
  is deleted when it is used or when you delete your account. One never used stays in our
  database, even for an address that never became an account, because we do not yet clear them on
  a schedule. Write to us and we will delete it.
- **A device pairing in progress** expires after 3 minutes (or 60 seconds after approval if not
  redeemed). Its record is deleted immediately when the new browser redeems it, when you cancel it,
  or when you change your password, switch sign-in modes, remove a passkey, start again, or delete
  your account. If you reload or log out without cancelling, the code becomes unusable and expired
  records are cleared automatically as new pairings are started.
- **Cloudflare's request logs:** 7 days.
- **Visit counts for the home page, blog and comparison pages at PostHog:** no longer than 2 years.
- **Feedback you send:** 365 days, its IP hash 48 hours, and its email copy until we delete it
  (above).
- **What your browser and the command-line tool keep:** until you log out or delete it, as above.

## Deleting your data

- **Delete account** (Settings › Account) deletes your account, your email address, every sign-in
  session and sign-in method, your passkeys, every encrypted record and file, your approved
  command-line tools, any pending device pairings and any pending sign-in links. Request logs
  expire on their own within 7 days.
- **Start again**, offered when you sign in with a link but cannot unlock, deletes every encrypted
  record and file, your password or passkeys, your approved command-line tools and any pending
  device pairings. Your account, your email address and your sign-in sessions stay, so you can make
  a new vault.
- Neither reaches your mail. What is at your providers, including the Sent copies and drafts YOZZ
  put in your mailboxes, stays there.
- Neither reaches feedback you have sent. Write to [yo@fishball.app](mailto:yo@fishball.app) to
  have it deleted.

**There is no recovery.** We never hold the key to your vault, so if you lose your password or
passkey, we cannot open it for you. You can start again and add your addresses back.

## Your mail provider

YOZZ signs in to your mail accounts as you. Your provider keeps the access it already has to your
mail and sees YOZZ's connections like any other mail app's. Its own privacy policy applies to your
mail.

## Your rights

If you are in the UK or the EU, you can ask us for a copy of the personal data we hold about you,
to correct it, to delete it, to restrict or object to how we use it, or to receive it in a portable
form, and you can withdraw consent at any time. Write to [yo@fishball.app](mailto:yo@fishball.app).
We answer within a month.

A copy includes everything listed under "What our servers can see", and your sealed records and
files exactly as we store them. We cannot open those for you: only your own devices can.

You can also complain to the UK Information Commissioner's Office at
[ico.org.uk](https://ico.org.uk), or to the data protection authority where you live.

## Where your data goes

We are based in the UK. Some of the companies above handle data outside the UK, under safeguards
they publish:

- **Cloudflare** runs a global network. For data it moves from the UK to the United States, it
  relies on its certification under the UK Extension to the EU-U.S. Data Privacy Framework, and on
  standard contractual clauses for other transfers.
- **Forward Email**'s data processing agreement applies the EU standard contractual clauses and the
  UK's International Data Transfer Addendum to transfers that no adequacy decision covers.
- **PostHog** keeps our project in its EU cloud; UK law treats the EU as adequate. For data that
  reaches PostHog in the United States, it relies on the UK Extension to the EU-U.S. Data Privacy
  Framework, and its data processing agreement includes standard contractual clauses with the UK
  Addendum.
- **Mozilla's settings database and a domain's own settings servers** receive only a domain name.
  Ask us about the safeguards for these, or any of the above, and we will tell you what we know.

## Children

YOZZ is not meant for children under 13. If you think a child has given us their data, write to
us and we will delete it.

## Changes

When this policy changes, we update it here and change the date at the top. If a change affects
what we do with data you have already given us, we will email the address you sign in with before
it takes effect.
