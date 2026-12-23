# Walk away from Mamoru

Your Mamoru account is a Safe smart account on Base (chain id 8453). You own it; Mamoru's servers hold no owner key. This guide takes everything out without Mamoru: no app, no engine, no support from us.

While Mamoru is up, the simplest exit is **Stop** in the app: one signature closes every position, takes your money out of the lending vaults, swaps what is not USDC back to USDC and ends Mamoru's access. This guide is for when Mamoru is not there.

## Current limits

- The `walkawayCalls` helper in `packages/account/owner` covers USDC and cbBTC only. It does not redeem lending-vault shares and does not move WETH or USDT. Steps 3 and 4 below do, by hand. Extending the helper is tracked in otto/mamoru#330.
- The recovery kit does not list your positions or Mamoru's sessions (its `permissionIds` and `tokenIds` are empty). You read them from the chain (Step 2).
- Recovery by a guardian file is not enabled in the app. If you did not add another owner, your passkey is the only way to sign.
- Mamoru runs only on Base. Money that was on Monad comes back through the bridge section at the end.

## What you need

1. **An owner.** Your passkey, on the device or password manager that holds it, or another owner you added to the account. Without an owner nobody can move the money: not you with the kit, and not Mamoru.
2. **Your account address.** It is in the app and in your recovery kit.
3. **A little ETH on Base in any wallet** to pay gas. The owner only signs; any address can send the transaction.
4. **A tool that can read Base and send a contract call with your own calldata** (a script with a library such as viem, or a wallet that accepts raw calldata).

The recovery kit (the JSON file from the app) holds only public data: the address, how the Safe was created, its owners and your passkey's public key, and the recovery file's guardian address if you set one. It holds no secret.

## Step 1. Is the Safe deployed?

Your address can exist before the Safe does. If it has no code, deploy it from the kit: call `createProxyWithNonce(setup.singleton, setup.initializer, setup.saltNonce)` on `setup.factory` and check that the new address equals `address` in the kit. If it does not, stop. Developers: `deployCallFromKit` in [`packages/account/recovery`](../packages/account/recovery).

## Step 2. Read what the account holds

On Base, for your account address:

- **Mamoru's sessions**: `getPermissionIDs(account)` on Smart Sessions `0x00000000002B0eCfbD0496EE71e01257dA0E37DE`.
- **Uniswap positions**: `balanceOf(account)` and `tokenOfOwnerByIndex` on the NonfungiblePositionManager `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1`, then `positions(tokenId)` for the liquidity.
- **Lending-vault shares**: `balanceOf(account)` on Morpho Gauntlet USDC Prime `0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61` and Aave USDC `0xC768c589647798a6EE01A91FdE98EF2ed046DBD6`.
- **Tokens**: USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, cbBTC `0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf`, WETH `0x4200000000000000000000000000000000000006`, USDT `0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2`.

## Step 3. Build one batch

One Safe transaction that runs a batch through MultiSendCallOnly 1.4.1 `0x9641d764fc13c8B624c04430C7356C1C7C8102e2` (operation delegatecall), in this order:

1. **End Mamoru's access**: `removeSession(id)` on Smart Sessions for every id from Step 2.
2. **Close every position**: on the position manager, `decreaseLiquidity` with all its liquidity (skip if 0), `collect` to the account, `burn`.
3. **Leave the vaults**: `redeem(shares, account, account)` on each vault where you hold shares. A vault can be short of cash for a while; if a redeem reverts, redeem less or try later.
4. **Send the tokens to you**: `transfer` of USDC, cbBTC, WETH and USDT (whatever is non-zero after the steps above) to an address you choose, not the account itself.

## Step 4. Sign and send

Sign the Safe transaction (EIP-712 `SafeTx`, chain id 8453, the account's current nonce) with an owner. With a passkey, the Safe checks it through the WebAuthn shared signer `0x94a4F6affBd8975951142c3999aEAB7ecee555c2`. Send `execTransaction` from any address with ETH.

## Step 5. Check

The transaction succeeded; the tokens are at your address; the positions are burned; the vault balances are 0; `getPermissionIDs` returns nothing.

## Money coming back from Monad that never arrives

Mamoru no longer uses Monad. If your account had a share there, the app asked you to bring it home: the USDC is burned on Monad and minted to your Base account through Circle CCTP. Anyone can finish a stuck transfer, and the USDC can only go to your account.

1. `GET https://iris-api.circle.com/v2/messages/15?transactionHash=<burn tx on Monad>`; wait for `status: complete`, take `message` and `attestation`.
2. On Base, call `receiveMessage(message, attestation)` on MessageTransmitterV2 `0x81D40F21F12A8F0E3252Bccb954D722d4c464B64` from any wallet with ETH.
3. Check that the USDC arrived on your Base account. "Already received" means someone finished it already.

## What we tested

On a local fork of Base pinned at block 51811000 (chain id 31337), with Mamoru's engine, app and indexer all switched off. The fork is our test bench, not real funds. Last recorded run: [`evidence/scenarios/fork-run-20260926T185126Z-84632e.md`](../evidence/scenarios/fork-run-20260926T185126Z-84632e.md).

| Scenario | What it shows |
|---|---|
| WALK-01 | The backup owner signs one Safe transaction with the batch above; another account sends and pays for it. Afterwards, a session swap and a session collect are both rejected by the chain. |
| WALK-02 | The same, signed with a passkey through the Safe WebAuthn shared signer, sent by another account. A passkey signature over a different Safe transaction is refused. |
| WALK-04 | A counterfactual account holding USDC: the owner deploys the Safe from the kit parameters and withdraws. The deployed address equals the kit address. |
| LAB-08 | Passkey (P-256) signatures verify on the fork, both through the RIP-7212 precompile and through the pinned P256Verifier contract `0xc2b78104907F722DABAc4C69f826a522B2754De4` when the precompile is absent. |

These runs predate the lending vaults and the WETH pool: the vault and WETH steps above are not yet covered by a recorded walkaway run. Nothing here was tested on Base mainnet with real funds, or with any specific wallet app.
