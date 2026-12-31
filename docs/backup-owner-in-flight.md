# Runbook: a backup-owner add stuck in flight

For the coordinator. It covers the add of a backup owner (`addOwnerWithThreshold(backup, 1)`, otto/mamoru#507) that the operator signed and sent, and that the chain has not settled (otto/mamoru#498, #539).

## What holds and why

A signer removal (`removeOwner(prev, owner, 1)`, otto/mamoru#594) goes through the same relay and the same record, with `op: 'remove'`: it has **landed** once the owner is no longer an owner, and everything below applies to it the same way. The Worker's side of a removal is `account_owner_removals` (`named` until its own read of the home shows the owner gone, then `done`).

When the relayer signs the add, the operator writes it to the account in `accounts.json` (`backupInFlight`: Safe, backup, `safeTxHash`, Safe nonce, relayer tx hash and nonce, the signed `exec` calldata, `resends`). While that record exists, the account's owner-set lock is held. Every backup prepare or submit, remote registration and sibling setup of that account is refused (`BACKUP_PENDING` / `BACKUP_BUSY`). Funds are not affected: the threshold stays 1 and the passkey still signs everything.

The tick reads the chain every minute, `BACKUP_CONFIRM_SECONDS` under the head (30 blocks on Base):

- the backup is an owner: **landed**. The record is cleared and the lock is free.
- the Safe's nonce moved past the add's nonce without the backup: **dropped**. The record is cleared and the lock is free.
- the relayer's nonce was used without the add: the same signed `exec` is sent again, at most `BACKUP_MAX_RESENDS` times.
- otherwise: pending.

## The same add on the account's other Safes (otto/mamoru#508)

Once the home on Base holds the backup, the account's other Safes get the same add, each signed by the passkey over its own hash: the design-C Safe on Monad (relayed by the Monad operator, recorded on that account as `backupInFlight` in the Monad operator's `accounts.json`) and the Safe on Ethereum at the home's address (relayed by the Base operator through BridgeOut, recorded as `siblingBackupInFlight` on the home account, settled two Ethereum blocks under the head). Both hold the account's owner-set lock on their operator and settle the same way as above. The Ethereum alert says `add on Ethereum`.

While one of those Safes is behind the home, Base takes no new owner (`BACKUP_FOLLOWERS_BEHIND`): the Worker reads Monad and Ethereum itself (Ethereum through `ETHEREUM_RPC_URLS` and the `ETH_RPC_URL` var: every provider must report chain 1, at least two must answer and agree, and "no code" is not believed once D1 recorded an add there; otherwise the add is refused), and the Base operator reads Ethereum too. The Worker keeps one hold per account and per follower chain in D1 (`backup_follow_holds`), storing that Safe's nonce the add was prepared at. While a hold is active, Base takes no new owner (`BACKUP_FOLLOW_PENDING`) and nothing else is prepared on that chain (only the same add again, before it is sent). A hold is released only when the Worker reads that Safe's nonce past the stored one at a final block (Ethereum: the `finalized` block; Monad: `finalized`, else 10 blocks under the head), with owners and nonce read at that one block, from at least two independent providers that agree (Ethereum: `ETHEREUM_RPC_URLS` plus `ETH_RPC_URL`; Monad: `MONAD_RPC_URLS` must name two, and one load-balanced endpoint counts once): from then on that approval can never run. With one Monad provider configured, no Monad hold is ever released. No time releases it, and it is not released by hand in D1. A sent hold whose Safe never moves its nonce does not block the owner (otto/mamoru#675): when the operator answered that it sent nothing (`NOT_SENT` in `backup-owner.ts`, or any 4xx but `BACKUP_PENDING`) the hold goes back to `prepared`; with no answer at all, after 5 minutes the same change (same Safe nonce, operation and owner) can be prepared and approved again, and only one of the two can run. Another change on that chain is never prepared over it. The operator refuses the second one while the first is in its own record. The Worker answers `done` only once it has read the nonce moved and the home's set there; until then `pending`. A Safe there holding owners the home does not follow is never written to (`BACKUP_FOLLOWER_DIVERGED`, alerted). Each operator reads the home's owners on Base itself before it prepares, at the submit, and once more right before the send (the Monad operator through its home client: without one, nothing is added on Monad). Accepted: an owner who removes the signer on Base in the moments between that last read and the broadcast of their own approval elsewhere still gets the add there; it shows as a Safe behind or diverged, and Base takes no new owner until it is sorted. The owner finishes a network left behind from Settings > Security (the panel offers the approval when it opens).

## The alerts

```
[alert] backup-owner <key8>: add <safeTxHash> (tx <hash>, relayer nonce <n>) unsettled since <at>; owner changes held (<why>)
```

This alert is logged once per boot, in two cases: the add has been pending for more than 30 minutes, or the resends are **exhausted** (`sent N times, ...` or `no signed calldata kept`). An exhausted add stays held until something moves the Safe's nonce. The operator does not send it again by itself.

## What to do

1. **Read the chain, not the log.** At a block a few blocks under the head, read `getOwners()` and `nonce()` of the Safe in the record. If the backup is an owner, or the nonce is above the record's `safeNonce`, the next tick clears it within a minute. Wait for that.
2. **Find out why the sends did not land.** Check the relayer's balance and pending transactions, and the provider (`docs/process/rpc-providers.md`). Run `eth_call` of the record's `exec` against the Safe, from the relayer: it must return `true`. If it reverts, the add can never run at this nonce.
3. **Settle it one of two ways.** The lock is released only when the Safe's nonce moves:
   - **The add runs.** The signed `exec` is valid from any sender until the Safe's nonce moves. A restart does not send it again: `resends` is kept in the record, so an exhausted add stays exhausted. Send the record's `exec` to the Safe by hand from a funded key that is not the operator's relayer (the relayer's nonce belongs to the running process). Run the `eth_call` from step 2 first.
   - **The owner moves the nonce.** Any other Safe transaction the passkey signs at that nonce makes the add dropped. The app refuses owner changes while the lock is held, so this transaction is built by hand for the owner to sign. Ask on otto/mamoru#83 before you contact the owner.
4. **Never edit `accounts.json` by hand while the operator runs, and never just delete `backupInFlight`.** The add may still run, and its calldata may be public. Without the record, a sibling setup or a registration would read owners that are about to change. The Worker would also never record the owner set.
5. After it settles, the Worker records the owner set at the next backup prepare or sibling build check (`settleOwnerSet`). Nothing has to be done by hand there.

Deploy order: the Worker that sends `namedBackup` goes first, then the operator that requires it. A Worker rolled back under that operator makes every backup submit fail closed (`BACKUP_NOT_NAMED`, nothing sent) until the Worker is forward again.

Write each case on otto/mamoru#83: the account key (first 8), the `safeTxHash`, how it settled.
