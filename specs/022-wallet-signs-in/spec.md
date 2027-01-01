# 022: A wallet of the account signs in and approves

Ticket: otto/mamoru#640 (milestone "Account recovery · two methods per account"). Related: spec 018 (RC-01 to RC-09, any
passkey approves), #636 (more signers), spec 021 (sign-in by email, which never signs), spec 019 (strategy choice).
Status: draft r3, 30 Dec 2026. **Not approved.** Nothing of it is built.

## Problem

A wallet can be a signer of the account, and inside Mamoru it does nothing: only passkeys sign in and approve. Whoever
loses every passkey and still has the wallet owns the account and cannot use the app. They would have to build the Safe
transaction themselves in another tool. The owner asked that a second passkey, or a wallet, can take the first one's
place. For a second passkey that is done (spec 018). This is the wallet.

## What it is, in one line

Every owner of the account is worth the same: a wallet that is an owner signs in and approves what a passkey approves.

The case that matters most is four steps: sign in with the wallet, add a passkey on this device, approve it with the
wallet, and go on with the passkey as always.

## Decision for the owner

| | Question | Recommended |
|---|---|---|
| D1 | Does a wallet approve everything, or only a new passkey? | Everything, built in two parts. First: sign in, add a passkey, cancel a recovery. That alone gives the account back. Then the rest |

## Requirements

### Which wallets

- **WS-01.** One that signs with its own key and is an owner of the home now, read from the chain by two providers as for
  a passkey (RC-09). A contract that signs by ERC-1271 (a multisig, a smart wallet) does not, and the screen says so. An
  address with an EIP-7702 delegation keeps its key, so it does.
- **WS-02.** What decides is the chain, not how the wallet got there: one that was added with another tool counts too, if
  its account is found (WS-12).

### Signing in

- **WS-10.** The wallet signs one EIP-4361 text, so that a wallet can warn when the site is another one. The Worker writes
  it: our domain and URI, the checksummed address, a sentence that says that this opens the account and moves nothing,
  Version 1, Chain ID 8453, a nonce of letters and digits, Issued At and Expiration Time. It lasts as long as a passkey's
  challenge and is tied to the site and to this use. The Worker checks that and its end, spends it, and then recovers the
  address (EIP-191) from its own copy of the text, never from one it is sent.
- **WS-11.** It opens the same session a passkey opens, with the same cookie, epoch and length. It ends as the others do
  when a signer goes (RC-09), and that wallet no longer opens another.
- **WS-12.** The signature is checked first and the account is looked for after, by the wallet's address, among the signers
  proved in Mamoru and the owners last read of each home. A wrong signature, and a right one with no account, end in the
  same answer after the same work, one read of a fixed address included, as an unknown credential does. A wallet can be
  an owner of several accounts: whoever signed gets the list of those the chain confirms, with a choice that lasts a few
  minutes, serves once and is tied to that wallet and those accounts. Picking one checks again that it is an owner
  (RC-09, the epoch read before the owners), and only then opens the session. The limits for each IP are the passkey's.
- **WS-13.** It creates no account. An address on chain comes from the passkey an account was made with.

### Approving

- **WS-20.** An approval names who made it: a passkey, by its credential, or a wallet, by its address. The operator reads
  the Safe's owners from the chain and refuses an address that is not one. It takes a 65-byte ECDSA signature over that
  exact hash and nothing else. A `v` of 27 or 28 stays as it is, 0 and 1 are turned into 27 and 28 (the Safe reads 0 and
  1 as other kinds of signature), and every other value is refused. The recovered address has to be the one named, and
  those same bytes go to the Safe. The whole call is simulated before the relayer spends gas (RC-03, RC-04). So the
  Worker's word on who signed is worth nothing by itself, as today.
- **WS-21.** The wallet signs the Safe's own typed data, never a bare hash. The app builds all of it again and compares it
  before asking: the call, the operation, the gas and refund fields and the nonce of `SafeTx`, and its domain (chain and
  Safe). The operator checks its hash against that Safe's `getTransactionHash`. The app says in plain words what it does,
  because a wallet will show addresses and data.
- **WS-22.** The app offers only the signers that can approve on the Safe that moves (RC-03, RC-05, RC-07), the one that
  opened the session first. With none, it says why and asks nothing. No proxy has to exist for a wallet, so it approves on
  Monad, where a second passkey cannot yet. The wallet is asked on that Safe's network. If it does not have it the app
  offers to add it, and if it cannot, nothing is sent.
- **WS-23.** The wallet pays nothing and needs no ETH: Mamoru sends the transaction, as always.
- **WS-24.** Before each request the app checks the wallet's selected address and network and, by WalletConnect, that the
  session allows that network, that address and that way of signing (`personal_sign`, `eth_signTypedData_v4`). It asks for
  what is missing or stops, and says which address it needs. An answer that comes after the address or the network
  changed is thrown away.
- **WS-25.** The choice of a strategy is a signed text and no transaction (ST-10). A wallet signs that text, and what is
  kept with the choice is enough to check it again without us.
- **WS-26.** A wallet cannot approve its own removal, as a passkey cannot, and the rule of the last way back is the same.

### What it says

- **WS-30.** The first screen keeps the passkey as its main button. "Use a wallet" is under it, with the email's of spec 021
  when there is one.
- **WS-31.** Whoever signed in with a wallet to an account whose passkeys are not on this device is offered to add one,
  once, in Home and in Security. It can be left for later.
- **WS-32.** The approval asks first for whatever opened the session, when it can approve there, and offers the others that can.
- **WS-33.** Security says of each signer whether it signs in and approves here, for each network. A wallet that
  is an owner counts today as a second signer. Once this is built RC-08 holds for it too: it counts when it can approve on
  every Safe of the account, and Security says where it cannot.

## Scenarios

| | Case | Expected |
|---|---|---|
| S-01 | All passkeys lost, the wallet is an owner | Sign in, add a passkey, approve with the wallet. From then on the passkey approves wherever RC-05 lets it, and the wallet on Monad until there is a factory |
| S-02 | A wallet that was removed | The answer of an unknown one. Its open sessions have ended |
| S-03 | A wallet that is an owner of two accounts | The list of both, after signing |
| S-04 | The text of another site, an old one, one sent twice, one with another address | Refused |
| S-05 | The Worker names a wallet that did not sign, or that is not an owner | The operator refuses, and nothing is sent |
| S-06 | The person changes the selected address between the text and the approval | Nothing is asked until it is the right one |
| S-07 | The Safe on Monad, no passkey factory there | The wallet approves |
| S-08 | A wallet without Monad | It says so before asking for anything |
| S-09 | A wallet that gives `v` as 27 or 28; as 0 or 1; as anything else | Taken as it is; turned into 27 or 28; refused |
| S-10 | A multisig that is an owner | It is told that it cannot sign in here |
| S-11 | A recovery that somebody else started | The wallet cancels it |
| S-12 | The wallet approves while another signer's approval is held | Neither takes the other's place (as between two passkeys) |

## Threats

- **A wallet's key is stolen.** Its thief owns the account today already, through any Safe tool. Signing in here gives
  them nothing more. The text that adds a wallet has to say it: this wallet can move everything.
- **A page that copies ours.** A signed text opens a session here only from our domain's text, and a wallet that knows
  EIP-4361 warns. A session moves nothing. A page can also ask a wallet for the Safe transaction itself, and that is
  so since the wallet is an owner, with or without this. Passkeys do not have that problem, so they stay as the main way.
- **Who owns what.** The owners of a Safe are public. The app does not add to it: it tells an account only to whoever
  signed as its owner.

## Not in this spec

- Contracts as signers (a multisig, a smart wallet).
- An account that starts with a wallet and no passkey.
- Linking an email or Google with a wallet's approval (spec 021 asks for a passkey).
- Taking the first passkey out of an account: spec 018, T4 and T5.

## Tasks

| | Task | Needs |
|---|---|---|
| T1 | `ApprovingSigner` learns the wallet; the operator accepts it in every approval, behind a flag for the team's accounts. Fork tests on Base, Ethereum and Monad | |
| T2 | Sign-in: the text, the search by address (an index on the signers' table of migration 0059), the list | 0059 applied and one more migration, additive: the owner's OK for the shared database |
| T3 | The first part on screen: sign in, add a passkey, cancel a recovery. With a browser wallet and by WalletConnect | T1, T2 |
| T4 | The rest: withdraw, start, stop, strategy, bring home, signers and the file | T3 |
| T5 | Security and the text that adds a wallet | The owner's OK of the texts |

T1 and T2 change who can approve and who can enter, so each needs two reviews of different families, and one try with a
real wallet on the team's accounts before anybody else has it.
