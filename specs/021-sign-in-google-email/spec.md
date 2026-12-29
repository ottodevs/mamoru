# 021: Sign in with a code by email, then with Google

Ticket: otto/mamoru#637 (milestone "Account recovery · two methods per account"). Related: #640 (a wallet that signs in
and approves), #568 (who may enter the beta), spec 018 (recovery), spec 019 (strategy choice), FR-ONB-001 and THR-13 of
spec 001.
Status: draft r2, 29 Dec 2026. **Not approved.** Nothing of it is built.

## Problem

The only way into the app is a passkey. A person on a device without it cannot even see their account, nor learn which
ways back it has. The owner asked for sign-in with Google or with a code sent to any email address, and for linking them
once inside. Spec 001 already says it (FR-ONB-001): a product login accepts Google, passkey or email, and never
authorizes funds.

## What it is, in one line

An email address or Google **shows** the account. A passkey, or another signer of the account, **moves** it.

So it is not a way to get the money back. If the passkey is lost, that is the second signer or the recovery (spec 018).
The app says so before anybody links one, and a linked login adds nothing to the security level.

## Decisions for the owner

| | Question | Recommended |
|---|---|---|
| D1 | Does this sign-in show balances and history, or only which ways back the account has? | Show the account, read only |
| D2 | Which goes first? | The code by email: it works with any address, Gmail too, and needs no Google project. Google after it, on the same rules |

## Requirements

"Login session" is a session opened by a code or by Google. "Link" is the row that ties a login to an account.

### The session

- **SI-01.** A login session has its own cookie, its own signing key and its own value shape, as the /ops view has today
  (`api/auth/ops-view.ts`). The cookie carries the app (production or beta), the account, the random id of its link and
  when it was issued. It opens only on the app that issued it.
- **SI-02.** What it may ask for is one exported list of routes, for its own account key; anything else is refused before
  the route runs, a route added later too. In the list: the reads of Home, Positions, History and Stats, the summary of
  SI-52, the two calls of the passkey sign-in, and signing out. Not in it, on purpose: the recovery kit, the report, the
  withdraw assets, the guardian and backup routes, feedback, the backup tick, and every other write.
- **SI-03.** No answer to a login session ever sets a passkey session's cookie, except the passkey sign-in itself.
- **SI-04.** It lasts 7 days and is not renewed. Every request checks that its link still exists. A link has a random id
  that is never used again: unlinking ends its sessions on every device, and linking the same address again does not
  bring an old cookie back.
- **SI-05.** Which session counts: an open /ops view, then a passkey session of a user with an account, then the login
  session. Signing in with a login removes the cookie of an anonymous device or of another user. Signing in with a
  passkey removes the login's cookie. Signing out removes both.
- **SI-06.** An action that needs an approval asks for the passkey sign-in first and goes on only if that passkey opens
  the same account. If not, the action is dropped and the screen says why. The approval itself is asked for as always.

### Linking

- **SI-10.** To link: prove the login in this browser first; then one passkey assertion whose challenge names the action
  (link or unlink), the kind, and the keyed hash of that login. It is sent with the request, spent once, and the signer
  is checked again when the row is written. To unlink, the assertion alone.
- **SI-11.** One login opens one account, and an account has one email address and one Google at most. For each app:
  production and beta are apart. The database holds both rules, not only the code.
- **SI-12.** A login that opens another account already is refused, and it says so only after the login was proved.
- **SI-13.** Each link keeps which signer approved it. When that signer is no longer an owner of the account (removed in
  Mamoru, replaced by a recovery, or gone at the daily reading of the owners), the link and its sessions end, and the
  Security panel says it.
- **SI-14.** A login with no account opens no session and writes no user. It offers to create an account, which starts
  with the passkey as today (spec 019). At the end the app shows the address and asks whether to link it. Never by itself:
  the browser may be somebody else's by then.
- **SI-15.** Two accounts are never joined because they share an address.

### The code

- **SI-20.** 6 digits, uniform, valid for 10 minutes, spent once. It is stored as a keyed hash together with the hash of
  the address and a random value that lives in a host-only, HttpOnly cookie of the browser that asked.
- **SI-21.** So a code belongs to one address and one browser. A new code ends only the earlier one of that browser. A try
  counts only when the browser's value matches, is counted in the same statement that reads the code, and 3 wrong ones end
  that code. Nobody else can end or use up a person's code.
- **SI-22.** Limits, each with its own counter and none shared with the passkey sign-in: 3 mails in 10 minutes and 10 in a
  day for one address, 10 asks in 10 minutes for one IP bucket, and a cap of mails in an hour for the whole app, with an
  alert. A limit stops new mails, never a code already sent.
- **SI-23.** Asking for a code never looks whether the address opens an account. The answer is the same and does not wait
  for the mail to go out.
- **SI-24.** The mail has the code, how long it lasts and what to do if nobody asked for it. No link, no amount, no account
  address.

### Google (second part)

- **SI-30.** Authorization code with PKCE. The only scope is `openid`: Mamoru does not ask for the address or the name.
- **SI-31.** The ID token is checked in full: signature against Google's published keys, issuer, audience, expiry, nonce.
  `state`, `nonce` and the verifier are kept on the server for 10 minutes, tied to the browser, and spent once.
- **SI-32.** No Google token is stored.

### What is kept

- **SI-40.** A link is: the app, the user, the kind, a keyed hash of the address or of Google's `sub`, the version of the
  key, the signer that approved it, when it was linked and when it was last used. The key is a secret of its own. A copy
  of the database does not say who anybody is.
- **SI-41.** The address is trimmed and put in lower case, and nothing else is changed in it. It is not written in D1, in
  logs, in errors or in analytics. Codes and counters hold the keyed hash only and are deleted when they end.
  `users.email` stays empty.
- **SI-42.** The privacy page says what the mail provider sees and for how long, and that Google sees the sign-in. It is up
  before the first real address is linked, the team's included.
- **SI-43.** If the key is lost, every link ends. No money depends on it.

### What it says

- **SI-50.** The first screen keeps the passkey as its main button. The email goes under it.
- **SI-51.** In a login session the actions stay where they are and are on. The first tap says that it needs a passkey.
- **SI-52.** Whoever has lost the passkey reads which ways back the account has: a second signer, a recovery file, Mamoru
  Team, or none. Only yes or no for each, no address and nothing of the file. With none, it says that nobody can move this
  money without the passkey.
- **SI-53.** The Security panel lists linked logins apart from signers and recovery, does not count them, and shows when
  each was last used. As the address is not kept, the owner can type one and be told whether it is the linked one.
- **SI-54.** A login is never proof of who somebody is for a recovery by Mamoru Team, and neither is anything that a login
  session can read.

## Scenarios

| | Case | Expected |
|---|---|---|
| S-01 | A linked address, the right code, the same browser | The account, read only |
| S-02 | The same code in another browser | Refused, and no try is counted for the first |
| S-03 | An address with no account | The same answer; after the code, the offer to create one |
| S-04 | A login session calls every route of the app, one by one, and its own reads with another account's key | 403 for all that are not in the list, the recovery kit and the guardian reads among them |
| S-05 | Its cookie's value put in the passkey cookie, the other way round, and in the other app | No session |
| S-06 | Unlinked on one device while another is open; then linked again | The other is signed out at its next request, and stays out |
| S-07 | An assertion made to link one address, sent with another; sent twice; sent after its signer was removed | Refused, all three |
| S-08 | Two accounts link the same login at the same moment | One gets it |
| S-09 | 100 guesses at once for one code | 3 are compared |
| S-10 | A stranger asks for codes for a person's address all day | The person's own code still works; after 10 mails that address gets no more that day |
| S-11 | The mailbox is taken over | The thief sees the account. They cannot sign, add a signer, stop a recovery, link or unlink. Starting a recovery still needs the file, or the team (SI-54) |
| S-12 | A signer that had linked its own address is removed | That link ends with it |
| S-13 | Viewing one account, a tap on Withdraw, and the passkey of another one | The action is dropped and the screen says why |
| S-14 | An address proved and left; another person creates an account in that browser | They are asked, with the address shown |
| S-15 | Google answers with another audience, an old token, a wrong nonce, or a `state` already used | Refused, nothing linked |

## Threats

- **A mailbox or a Google account is taken.** The thief sees balances, history and the address on chain. That is the price
  of D1. Moving anything still needs a signer (S-11). Each session ends in 7 days; whoever keeps the mailbox can open
  another until the owner unlinks it.
- **Guessing.** 3 tries, 10 codes a day: about 1 in 33,000 for one address in a day, for a view.
- **A stranger uses up an address's mails for a day.** That stops the sign-in by email for that day, nothing else.
- **The link between a person and an address on chain.** Today Mamoru does not know who anybody is. This adds a keyed
  hash, the mail provider sees the address, and Google sees the sign-in. It is a choice of each person and the app never
  needs it.
- **A page that copies ours and asks for the code.** A code typed elsewhere opens nothing there, unless that page asked for
  it from its own browser. Then the thief gets a view for 7 days.
- **Taken for a way back.** The worst outcome is a person who believes that the email will return their money. SI-52 and
  SI-53 are there for that, and the link screen says it before linking.

## Not in this spec

- A login that signs, or a key held by a provider or by Mamoru: it would end self-custody.
- Mails about a recovery that somebody started. They need the address kept, so they are a choice and a ticket of their own.
- Who may enter the beta (#568). Cloudflare Access would sit in front of the app and does not know its accounts.
- A wallet as the way in (#640).

## Tasks

| | Task | Needs |
|---|---|---|
| T1 | Migration: links, codes and their counters (additive) | The owner's OK for the shared database |
| T2 | Login session and its list of routes; S-04 and S-05 as tests over every route | |
| T3 | The code: ask, check, limits, the mail | A sender on our domain, checked with a real delivery |
| T4 | Privacy page (SI-42) | The owner's OK of the text |
| T5 | Link and unlink in Security, behind a flag for the team's accounts | T2 to T4 |
| T6 | First screen and the view's words (SI-50 to SI-53) | The owner's OK of the texts |
| T7 | Google, SI-30 to SI-32 | A Google project with the app's two addresses, which the owner creates |
