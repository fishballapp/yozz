---
title: "Passkey or password: how YOZZ unlocks your vault · YOZZ"
description: "How passkeys with PRF encryption and 12-character passwords compare in YOZZ, why only one can be active, how switching works, and what happens if you lose access."
heading: "Passkey or password: how YOZZ unlocks your vault"
summary: "Why YOZZ asks you to pick one unlock method, how passkey encryption and passwords differ, and how to switch later."
targetQuery: "passkey or password zero knowledge webmail vault"
publishedOn: 2026-12-14
kind: "guide"
answer:
  - "YOZZ encrypts your saved mail credentials, drafts and settings in a vault using a key only your browser holds. You unlock that vault with either a passkey that supports encryption (WebAuthn PRF) or a password of 12 characters or more, never both at once."
  - "Choose a passkey for phishing-resistant logins if your browser and authenticator support passkey encryption. Choose a password if you want direct login in any browser without depending on authenticator support. You can switch between the two later in Settings without re-adding your addresses."
---

*Opened this page from YOZZ setup? When you have decided, close this tab to return to your setup tab.*

## Why YOZZ allows only one unlock method at a time

When you create a YOZZ account, your browser generates a random encryption key for your vault. Your
saved mail credentials, drafts, attachments, send-only sent mail and preferences are encrypted under
that key before they leave your device.

<figure>
  <picture>
    <source media="(max-width: 640px)" srcset="/blog/passkey-or-password-vault-unlock-phone.svg" width="346" height="627" />
    <img src="/blog/passkey-or-password-vault-unlock.svg" alt="In your browser, either a passkey with WebAuthn PRF or a password of 12 or more characters with 650,000 PBKDF2 rounds unwraps your vault key, which decrypts your vault. YOZZ’s servers hold the wrapped vault key and vault records only as ciphertext." width="672" height="468" loading="lazy" />
  </picture>
  <figcaption>The vault holds what you save in YOZZ. Email at your providers is not encrypted by it.</figcaption>
</figure>

Your passkey or password is what unwraps that vault key when you log in. YOZZ lets you use one or
the other, never both at the same time.

A vault is only as strong as its weakest unlock. If an account kept a password active as a fallback
beside a passkey, an attacker could phish or guess the password and bypass the passkey completely.
Keeping the two modes mutually exclusive means a passkey account has no password to steal.

## Passkey (more secure)

A YOZZ passkey does two jobs in one gesture: it signs you in and derives the encryption key that
opens your vault. Because a passkey is bound to the `yozz.app` domain, it resists phishing pages
and does not rely on a secret you have to remember or type.

Unlike a password, a passkey also removes the risk of offline password guessing if encrypted vault
data were ever exposed.

### Why your browser prompts twice at setup

When you create a passkey in YOZZ, your browser asks you to confirm twice:

1. **First prompt:** creates the passkey and asks your authenticator to enable the WebAuthn PRF
   extension (the part that can derive encryption key material).
2. **Second prompt:** uses that new passkey once to derive your vault encryption key and seal your
   vault.

After setup, logging in takes one prompt.

### Why a passkey authenticator can still be rejected

Ordinary passkeys only sign a login challenge. They do not hand the browser a reusable secret for
encrypting data. YOZZ requires the **WebAuthn PRF extension** so your authenticator can derive a
stable encryption key on your device.

Because PRF support depends on both the browser and the authenticator (a platform keychain, password
manager or hardware security key), a device that handles ordinary passkey logins can still decline
YOZZ’s setup. If that happens, YOZZ discards the unfinished passkey so you can try another
authenticator or set a password instead.

### Device-bound and synced passkeys

Some passkeys stay on one device or hardware key. Others sync across devices through a platform
keychain or password manager.

Even when a passkey syncs, not every authenticator guarantees that a second device will derive the
same PRF encryption key. If that happens, the synced passkey signs you in on the second device, but
cannot open your vault there.

YOZZ handles this by wrapping your vault key separately for each passkey you add:

1. Open YOZZ on a device where you are already logged in.
2. Pair the second browser from **Settings › Account › Other devices** (**Link a device**), or start
   from **Link with another device** on the new browser’s login screen and confirm the matching
   code.
3. Once the second browser is open, YOZZ offers to save a passkey for it if that browser and
   authenticator support passkey encryption. You can also add one later under
   **Settings › Account › Passkeys** (**Add passkey**).

You can also use device pairing to log in on a browser that does not support passkey encryption at
all. That paired browser stays unlocked on its own local session until you log out, leave it unused
for 7 days, remove a passkey or change your login method.

## Password

Password mode derives your vault encryption key directly from a passphrase you type in the browser.
It works in any browser and operating system, with no passkey or PRF support required, so you can
log in directly on a new or borrowed computer without pairing from another device.

A few things to know before choosing it:

- **Length matters.** YOZZ requires at least 12 characters. Use a unique, long passphrase, such as
  several random words or one generated by a password manager.
- **Derived on your device.** Your browser runs 650,000 rounds of PBKDF2 (HMAC-SHA256) locally,
  using your login email as the salt. That is why creating or logging in with a password pauses for
  a few seconds, and why your YOZZ login email cannot be changed later.
- **Unrecoverable by YOZZ.** Your password and the encryption key derived from it never leave your
  browser, so YOZZ cannot reset a forgotten password.
- **Different trade-off.** Unlike a passkey, a password can be typed into a fake site, and if
  encrypted vault data were ever exposed, its protection depends on the strength of your passphrase.

## Comparing the two

| | Passkey (more secure) | Password |
| --- | --- | --- |
| Works in any browser directly | Only where browser and authenticator support passkey encryption (other browsers can pair from an unlocked device) | Yes |
| Resists phishing and password guessing | Yes | Depends on passphrase strength and checking the site |
| Prompts at setup | Two browser prompts (create, then unlock) | Enter and confirm a 12+ character passphrase |
| Can YOZZ reset it | No | No |
| Can switch later | Yes, in **Settings › Account** | Yes, in **Settings › Account** |
| Works with the yozz CLI | Yes (approved from a logged-in browser) | Yes (approved from a logged-in browser) |

## Switching later

Your choice at setup is not permanent. Whenever you are logged in, open **Settings › Account** and
choose **Switch to a passkey** or **Switch to a password**.

Switching re-wraps your existing vault key under the new method and retires the old one. Your saved
addresses, drafts and settings stay intact, and you do not need to re-add your mail accounts. (If
you logged in more than a day ago, YOZZ asks you to confirm your current login before making the
change.)

## What happens if you lose access

Because YOZZ cannot read or reset your vault key, losing every working passkey or forgetting your
password means your vault cannot be opened.

From the login screen, **Lost your passkey or password?** sends a recovery link to your account
email. That link proves you own the account so you can choose **Start again**, clear the locked
vault, and set up a new passkey or password.

What stays and what is reset:

- **Your email at your providers is untouched.** Messages, folders, Sent copies and drafts stored on
  your mail servers stay right where they are.
- **Vault-only data is cleared.** You will need to re-add your addresses (revoke any old app
  passwords at your providers and make new ones). Drafts saved only in YOZZ, sent history for
  **Send-only** addresses (which have no provider Sent folder), remote-image sender choices and CLI
  keys are removed with the old vault.

## What YOZZ can and cannot see

YOZZ is a **zero-knowledge webmail client**. Your mail passwords are encrypted on your device before
YOZZ stores them, with a key only you hold, and our relay forwards your encrypted mail connections
without being able to read them. **YOZZ does not create another readable copy of your mailbox.**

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
