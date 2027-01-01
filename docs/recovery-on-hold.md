# Runbook: a recovery on hold, with no signer left there

For support and ops (otto/mamoru#613, spec 018 RC-37). One network of an account was being recovered alone with the recovery file. The signers of the account on Base changed after that, so Mamoru does not finish it. The page says **On hold**. This is what is done by hand when no signer of that network is left to cancel it. There is no page for it yet.

No address, key or name of an account goes in this repository or in a ticket.

## Why it is by hand

- The request that waits says who will sign on that network. The signers of Base changed since: one of those it names was taken out of Base, or Base asks for more signatures than it does. Mamoru would give the network to signers that the account does not want any more, so it never finishes it by itself.
- While it waits the file cannot start another one there: the page has no button for it, and the operator refuses it (`RECOVERY_PENDING`).
- After its wait **anyone** can finish it, with a call to the recovery module that asks for no permission. Nobody can hold that back but a signer that the network has now, with a cancel.

So there are two ways out. A signer that the network has now cancels it: always the first one to try. With no such signer, somebody finishes it, and then the file recovers the network again for the signers of now, with a new wait.

## Before anything

1. **Is there a signer left?** Ask the person for each signer that the network has now (`getOwners` below): a passkey in any browser, a phone, a wallet. With enough of them to sign, they sign in and cancel it in the app. Stop here then, and recover the network again with the file.
2. **Who asked for this?** Take the address of the account from the operator, never from the message of the person. The operator's log says it once a day: `recovery of <account> on <network> alone is not finalized: …`.
3. **The operator's record**, read only, in the state of the operator of that network: the one of Base for Ethereum, the one of Monad for Monad.

   ```sh
   jq '.accounts["<account key>"].recoveryElsewhere["1"].guardianRecovery | {safe, module, to, recoveryNonce, executeAfter, held}' accounts.json
   jq --arg safe "<the Safe on Monad>" '.accounts[].guardianRecovery | select((.safe // "" | ascii_downcase) == ($safe | ascii_downcase)) | {safe, module, to, recoveryNonce, executeAfter, held}' accounts.json
   ```

   `held` says why: `home-changed` is the case of this page. `closed` is that a signer closed it in the app, or its attempt ended, and it landed after that: ask the person why before going on, for somebody wanted it stopped. With none it is not on hold, and Mamoru goes on with it. `safe` is `SAFE` below, and `module` is `MODULE`: with no `module` it is the one of 7 days, `0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2`.
4. **Read the chain** from a provider that the operator does not use ([why](recovery-first-run.md#after-each-start)):

   ```sh
   cast chain-id --rpc-url "$OWN_RPC"
   cast call --rpc-url "$OWN_RPC" --block finalized "$MODULE" 'getRecoveryRequest(address)((uint256,uint256,uint64,address[]))' "$SAFE"
   cast call --rpc-url "$OWN_RPC" --block finalized "$MODULE" 'nonce(address)(uint256)' "$SAFE"
   cast call --rpc-url "$OWN_RPC" --block finalized "$SAFE" 'getOwners()(address[])'
   cast block --rpc-url "$OWN_RPC" finalized --field timestamp
   ```

   The request has four parts: approvals, how many will sign, when its wait ends, and who will sign. All of this has to be so:
   - it is the request of the operator's record: the same signers and the same number of them (`to`), the same end (`executeAfter`), and the nonce of the module is the one of the record plus one;
   - its end is before the time of that block.

   If one is not so, it is another request, or it is over. Stop and tell ops.
5. **Who will sign when it is finished?** Compare the signers of the request with those of the account on Base. From the moment it is finished until the next recovery ends, 7 days or more, the ones of the request sign there, and as many of them as it says are enough. Either one or more of them were taken out of Base, or none was and Base asks for more signatures now than the request (`getThreshold` of the account on Base). Ask the person why. For each one that was taken out:
   - **They still have it, or nobody does** (an old phone, a lost key): go on.
   - **Somebody else may have it**: do not finish it, and tell ops now. Whoever has that signer can finish it too, and take what is there. If the signers that the person has are enough by themselves (the number in the request), the way is to have them ready, finish it, and at once take everything out of that network with them. Ops decides that with the person, and it is not done without them.

   With none taken out, all of them are signers of the account still, and fewer of them are enough there. If the number went up because one of them may be somebody else's, it is the second case. If not, go on.

## Finishing it

From any wallet with a little of the coin of that network, of ops or of the person. **Not with the key of an operator's relayer**: the operator sends with it at the same time.

1. Try it with nothing sent. It has to answer with no error:

   ```sh
   cast call --rpc-url "$OWN_RPC" --from "$WALLET" "$MODULE" 'finalizeRecovery(address)' "$SAFE"
   ```

2. Send it. `cast` asks for the signature in the wallet (`--ledger`, `--trezor` or `--account <name>`): no key goes in the command.

   ```sh
   cast send --rpc-url "$OWN_RPC" --ledger "$MODULE" 'finalizeRecovery(address)' "$SAFE"
   ```

   The person can do the same from a block explorer, in "Write contract" of the module, when the explorer has its code.

3. Read `getRecoveryRequest` and `getOwners` again with `--block finalized`: a few seconds on Monad, about 15 minutes on Ethereum. The request is empty, `(0, 0, 0, [])`, and the owners are those of the request.

The operator sees it by itself and says so: `[alert] recovery on … was on hold (its home has other owners since) and is done, by no finalize of ours`. That alert is expected here.

## After it

1. The page shows that network as left behind again. The person presses "Recover", with the same file and its password. The file is still the guardian there.
2. The signers on the screen are those of Base now. That one waits the whole wait again, and Mamoru finishes it.
3. Until it ends, nobody changes the signers on Base: a change puts this one on hold too.

If the page says that the account could not be read, the block that shows the end is not final yet: wait some minutes and try again, on Ethereum up to 15. If it says something else, do not finish or send anything more: tell ops.

## What was tested

In the operator's tests (`recovery-alone.test.ts`, "one on hold at …"), on chains that are made up, for Ethereum and Monad: the one on hold is never finished by Mamoru, somebody finishes it, and the file recovers the network with the next nonce for the signers of now. The commands of this page were not run on a live network.
