# Runbook: a backup-owner add stuck in flight

For the coordinator. It covers the add of a backup owner (`addOwnerWithThreshold(backup, 1)`, otto/mamoru#507) that the operator signed and sent, and that the chain has not settled (otto/mamoru#498, #539).

## What holds and why

When the relayer signs the add, the operator writes it to the account in `accounts.json` (`backupInFlight`: Safe, backup, `safeTxHash`, Safe nonce, relayer tx hash and nonce, the signed `exec` calldata, `resends`). While that record exists, the account's owner-set lock is held. Every backup prepare or submit, remote registration and sibling setup of that account is refused (`BACKUP_PENDING` / `BACKUP_BUSY`). Funds are not affected: the threshold stays 1 and the passkey still signs everything.

The tick reads the chain every minute, `BACKUP_CONFIRM_SECONDS` under the head (30 blocks on Base):

- the backup is an owner: **landed**. The record is cleared and the lock is free.
- the Safe's nonce moved past the add's nonce without the backup: **dropped**. The record is cleared and the lock is free.
- the relayer's nonce was used without the add: the same signed `exec` is sent again, at most `BACKUP_MAX_RESENDS` times.
- otherwise: pending.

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
