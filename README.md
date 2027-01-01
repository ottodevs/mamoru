# Mamoru

Automated, non-custodial savings. You deposit USDC, Mamoru keeps it working in DeFi, and the yield it earns becomes stablecoins. Only you can take money out.

- App: [app.mamoru.lol](https://app.mamoru.lol)
- Website: [mamoru.lol](https://mamoru.lol) ([how it works](https://mamoru.lol/#works), [risks](https://mamoru.lol/risks), [terms](https://mamoru.lol/terms))
- X: [@entermamoru](https://x.com/entermamoru)

## How it works

1. **Create your account.** A passkey on your phone or laptop owns a [Safe](https://safe.global) smart account on Base. No seed phrase, no email. You can save a recovery kit: a file with the public details of your account, so you or any developer can find and use it without Mamoru. The kit is not a key. To move money you always need an owner, which today is your passkey. If you lose your only passkey, neither the kit nor Mamoru can give you access back.
2. **Authorize Mamoru.** You sign to let Mamoru's engine manage the money inside fixed on-chain rules: which contracts, which tokens, how much per window, and money only to your own Safes.
3. **Add USDC on Base.** The engine splits it into three parts and places each one:
   - **Stable, 50 %**: USDC lent through two lending vaults, Morpho (Gauntlet USDC Prime) and Aave.
   - **Balanced, 25 %**: USDC/cbBTC liquidity on Uniswap v3 (0.05 % pool).
   - **Growth, 25 %**: WETH/USDC liquidity on Uniswap v3 (0.3 % pool).

   About half of the plan (Balanced and Growth) is exposed to the price of BTC and ETH. Everything runs on Base.
4. **Mamoru keeps it working.** It re-ranges positions that leave their range and harvests fees when they cover the gas. It does not sell to stop a loss: in a falling market it waits. Every move shows in your history with its transaction.
5. **Withdraw any time.** Your passkey signs the withdrawal. There is no lockup. If Mamoru's fee is owed, it is a separate line in the same withdrawal.

Fee: 10 % of the yield your account realizes (pool fees collected and lending-vault interest), counted from 5 Nov 2026. It is paid in USDC as one line of your next withdrawal. No yield, no fee. There is no token.

## Status (December 2026)

| | |
|---|---|
| Live | Base mainnet. Plan: 50 % Stable (Morpho and Aave lending vaults), 25 % USDC/cbBTC, 25 % WETH/USDC on Uniswap v3. Each account has a deposit cap, shown in the app. |
| Retired | Monad. Since 21 Nov 2026 no money goes there; accounts that had a Monad share are asked to bring it back to Base. |
| Next | A single authorization: sign once to create and to withdraw, with no renewals. Its contracts are deployed on Base and not yet offered to accounts. |

This is beta software that handles real money. It has not had an external security audit. Read [the risks](https://mamoru.lol/risks) before you deposit.

## Safety model

- **Non-custodial.** Only owners you add sign for the Safe: your passkey, and any second method you add. Mamoru's servers hold no owner key.
- **Bounded engine.** The engine signs with a session key that an on-chain policy limits to listed contracts, functions, tokens, price bands and spending windows, and that can only pay your own Safe. Mamoru also holds a pause key that can stop the engine's session on an account; it cannot move funds or widen the rules. We test the policy as if the key had leaked: the contract tests in [`contracts/action-policy`](contracts/action-policy) and the fork scenarios in [`packages/scenarios`](packages/scenarios) must be refused on a Base fork. The [`scenarios/catalog/`](scenarios/catalog/) attack files are an earlier suite, run against the first policy version. Threat model: [`contracts/action-policy/SECURITY.md`](contracts/action-policy/SECURITY.md).
- **Walkaway.** With your passkey (or another owner you added) you can take everything out with Mamoru switched off; the recovery kit helps you find the account ([guide](docs/walkaway.md), including its current limits).
- **Open code.** Everything that touches funds is in this repository under the MIT license.

## Repository

| Path | What |
|---|---|
| [`apps/mamoru-app`](apps/mamoru-app) | Web app and API (Cloudflare Worker + D1) |
| [`apps/mamoru-operator`](apps/mamoru-operator) | Operator per chain: owner routes, relayer, engine loop, bridge legs |
| [`apps/mamoru-engine`](apps/mamoru-engine) | Read model: chain sync and snapshots |
| [`apps/mamoru-lab-runner`](apps/mamoru-lab-runner) | Strategy Lab runner (backtests against the production decision code) |
| [`packages/decide`](packages/decide) | The engine's decisions: enter, re-range, harvest, hold, exit |
| [`packages/policy`](packages/policy) | Strategy versions (buckets, pools, ranges) and session grants |
| [`packages/account`](packages/account) | Safe, passkey owner, sessions, recovery kit |
| [`packages/uniswap-v3`](packages/uniswap-v3), [`packages/routing`](packages/routing) | Uniswap calls and cross-chain routes (used today only to bring funds back to Base) |
| [`packages/registry`](packages/registry) | Pinned addresses and code hashes per chain |
| [`contracts/`](contracts) | On-chain action policies (Solidity, Foundry) |
| [`packages/backtest`](packages/backtest), [`packages/lab-bench`](packages/lab-bench), [`packages/lab-agent`](packages/lab-agent) | Strategy Lab |
| [`scenarios/`](scenarios), [`packages/scenarios`](packages/scenarios) | Fork scenarios: attacks, walkaway, engine cycles |
| [`specs/`](specs) | Specs 001 to 014, one folder each. Design records, not a description of what runs today; this README and `docs/` are. See [`specs/README.md`](specs/README.md) |

## Run it locally

Requirements: [Bun](https://bun.sh) 1.3.13 and Foundry's `anvil` (version pinned in [`scenarios/manifest.json`](scenarios/manifest.json)).

```sh
bun install
bun run typecheck
bun test
bun run release:check          # typecheck, tests and build, what CI runs
```

Fork scenarios need a Base archive RPC in `.env` as `RPC_URL` (gitignored; never on the command line):

```sh
bun run scenarios run                          # the whole catalog
bun run scenarios run --only SESS-01,WALK-02   # a subset
```

Contributions: see [CONTRIBUTING.md](CONTRIBUTING.md).

## History

Mamoru was built at ETHGlobal Tokyo (Sep 2026) and continued at ETHGlobal Mumbai (Nov 2026); see [`ETHGLOBAL.md`](ETHGLOBAL.md). The Mumbai harvest proof ran on Monad, which Mamoru no longer uses. Mamoru started at ETHGlobal Tokyo, 25 to 27 September 2026. The submission README of that weekend is kept in [`docs/submission/ethglobal-tokyo-readme.md`](docs/submission/ethglobal-tokyo-readme.md). How AI tools were used: [`docs/process/ai-attribution.md`](docs/process/ai-attribution.md).

Built by Rowan and Otto ([@ottodevs](https://github.com/ottodevs)).

## License

[MIT](LICENSE)
