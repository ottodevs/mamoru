# 021: Sign in with Google or a code by email

Ticket: otto/mamoru#637 (milestone "Account recovery · two methods per account"). Related: #640 (a wallet that signs in
and approves), #568 (who may enter the beta), spec 018 (recovery), spec 019 (strategy choice), FR-ONB-001 and THR-13 of
spec 001.
Status: draft r1, 29 Dec 2026. **Not approved.** Nothing of it is built.

## Problem

The only way into the app is a passkey. A person on a device without it cannot even see their account, nor learn which
ways back it has. The owner asked for sign-in with Google or with a code sent to any email address, and for linking them
once inside. Spec 001 already says it (FR-ONB-001): a product login accepts Google, passkey or email, and never
authorizes funds.

## What it is, in one line

Google or an email address **shows** the account. A passkey, or another signer of the account, **moves** it.

So it is not a way to get the money back. If the passkey is lost, that is the second signer or the recovery (spec 018).
The app says so where it matters, and a linked login adds nothing to the security level.

## Decisions for the owner

| | Question | Recommended |
|---|---|---|
| D1 | Does this sign-in show balances and history, or only which ways back the account has? | Show the account, read only |
| D2 | Do we keep the address, to write to it if somebody starts a recovery? | Not by default. A separate choice, off until the owner of the account turns it on |
| D3 | Which goes first? | The code by email: it works with any address, Gmail too, and needs no Google project |

## Requirements

### The session

- **SI-01.** A login session is its own kind: its own cookie, its own signing key and its own value shape, so it never
  verifies as a passkey session (as the /ops view does today, `api/auth/ops-view.ts`).
- **SI-02.** What it may ask for is a list, and everything else is refused: the reads of Home, Positions, History and
  Stats for its own account, which signers and recovery methods the account has, and signing out. No other write of an
  account, also the ones that need no signature today (the backup tick, a report, feedback).
- **SI-03.** Signing in with a passkey replaces it. An action that needs an approval asks for that sign-in first, on the
  same screen, and then goes on.
- **SI-04.** It lasts 7 days. Every request checks that its link still exists: unlinking ends its sessions at once, on
  every device.
- **SI-05.** With both cookies in one browser, the passkey session is the one that counts.

### Linking

- **SI-10.** A login is linked from inside, after a passkey assertion of this account made for that purpose, not older
  than 5 minutes. The session cookie alone is not enough. The same to unlink.
- **SI-11.** One login opens one account. One Google and one email address at most for each account.
- **SI-12.** A login that opens another account already is refused, and it says so. Only a person who has just proved
  that the login is theirs sees that sentence.
- **SI-13.** A login with no account opens no session. It offers to create an account, which starts with the passkey as
  today (spec 019). If the passkey is created in the same visit, within 30 minutes, the login is linked and the screen
  says so. No user row is written before the passkey exists.
- **SI-14.** Two accounts are never joined because they share an address, and a Google login and an email login with the
  same address are two logins.

### The code

- **SI-20.** 6 digits, from a random source with no bias, valid for 10 minutes and once. A new code ends the one before.
- **SI-21.** It works only in the browser that asked for it: a random value in a host-only, HttpOnly cookie is part of
  what is stored and compared.
- **SI-22.** 5 wrong tries end the code. At most 3 codes in 10 minutes and 10 in a day for one address, and 20 tries in
  10 minutes for one IP bucket (the limits of today's sign-in). The limit for one address stops new mails, never a code
  already sent.
- **SI-23.** The answer is the same, in words and in time, whether the address opens an account or not. The mail goes out
  in both cases.
- **SI-24.** The mail has the code, how long it lasts and what to do if nobody asked for it. No link, no amount, no
  account address.

### Google

- **SI-30.** Authorization code with PKCE. The only scope is `openid`: Mamoru does not ask for the address or the name.
- **SI-31.** The ID token is checked in full: signature against Google's published keys, issuer, audience, expiry, nonce.
  `state` and `nonce` live in a signed cookie of 10 minutes and are spent once.
- **SI-32.** No Google token is stored.

### What is kept

- **SI-40.** One row for each link: the user, the kind, a keyed hash of the address (or of Google's `sub`), when it was
  linked and when it was last used. The key is a Worker secret, not the session secret. A copy of the database alone does
  not say who anybody is.
- **SI-41.** The address is not written in D1, in logs, in errors, or in analytics. `users.email` stays empty. The
  provider that sends the mail sees the address while it sends it: the privacy page says so.
- **SI-42.** Losing or changing the key unlinks everybody. No money depends on it.
- **SI-43.** (D2, if chosen) A notice address is a different thing from a login: its own switch, kept encrypted, used
  only for "somebody asked to recover this account", and deleted when the switch goes off.

### What it says

- **SI-50.** The first screen keeps the passkey as its main button. Google and email go under it.
- **SI-51.** Signed in this way, the app shows that it is a view: actions stay where they are, and the first tap says that
  it needs a passkey. No button is drawn off without a reason.
- **SI-52.** Whoever has lost the passkey reads what this account has: a second signer, a recovery file, Mamoru Team, or
  nothing. With nothing, it says that nobody can move this money without the passkey.
- **SI-53.** The Security panel lists linked logins apart from signers and recovery, and does not count them.

- **SI-54.** A login is never proof of who somebody is for a recovery by Mamoru Team. Whoever holds the mailbox can read
  balances and history here, so knowing them proves nothing either.

## Scenarios

| | Case | Expected |
|---|---|---|
| S-01 | A linked address, the right code, the same browser | The account, read only |
| S-02 | The same code in another browser | Refused, as a wrong code |
| S-03 | An address with no account | The same answer; after the code, the offer to create one |
| S-04 | A login session sends a withdrawal, a removal, a strategy, the backup tick | 403 for all of them, before the operator is asked |
| S-05 | Its cookie value put in the passkey cookie, and the other way round | No session |
| S-06 | Unlinked on one device while another is open | The other is signed out at its next request |
| S-07 | Linking with a passkey session and no fresh assertion | Refused |
| S-08 | Google answers with another audience, an old token, a wrong nonce, or a `state` already used | Refused, nothing linked |
| S-09 | 5 wrong tries, then the right code | Refused; a new code works |
| S-10 | Somebody asks for codes for another person's address | 3 mails at most in 10 minutes; a code already sent still works |
| S-11 | The mailbox is taken over | The thief sees the account. They cannot sign, add a signer, stop a recovery or unlink; starting one still needs the file, or the team (SI-54) |
| S-12 | A signer is removed (spec 018 RC-09) | Passkey sessions end as today. The login stays, and the removal screen shows it with a way to unlink it |

## Threats

- **A mailbox or a Google account is taken.** The thief sees balances, history and the address on chain. That is the
  price of D1. Moving anything still needs a signer (S-11). The account shows when each login was last used.
- **The link between a person and an address on chain.** Today Mamoru does not know who anybody is. This adds a keyed
  hash, and the mail provider sees the address. It is a choice of each person and it is never needed to use the app.
- **A page that copies ours and asks for the code.** SI-21 stops a code typed elsewhere from opening a session there,
  unless that page also drives our form from its own browser. Then the thief gets a view for 7 days at most, and no more.
- **Taken for a way back.** The worst outcome is a person who believes that the email will return their money. SI-52 and
  SI-53 are there for that, and the text of the link screen says it before linking.

## Not in this spec

- A login that signs, or a key held by a provider or by Mamoru: it would end self-custody.
- Who may enter the beta (#568). Cloudflare Access would sit in front of the app and does not know its accounts.
- A wallet as the way in (#640).
- Notices by email other than SI-43.

## Tasks

| | Task | Needs |
|---|---|---|
| T1 | Migration: `account_logins`, `login_codes` (additive) | The owner's OK for the shared database |
| T2 | Login session: cookie, key, list of what it may ask for, S-04 and S-05 as tests over every route | |
| T3 | Code by email: ask, check, limits, the mail | A sender on our domain, checked with a real delivery |
| T4 | Link and unlink in Security, behind a flag for the team's accounts | T2, T3 |
| T5 | First screen and the view's words (SI-50 to SI-53) | The owner's OK of the texts |
| T6 | Google: SI-30 to SI-32 | A Google project with the app's two addresses, which the owner creates |
| T7 | Privacy page | Before anybody outside the team can link |

S-04 has to be written so that a route added later is refused by default: the list is of what is allowed.
