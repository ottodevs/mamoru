# Specs

Design records, one folder per spec. They describe what was decided and why at the time, not what runs today. For the current behaviour read the [README](../README.md) and [`docs/`](../docs).

| Spec | Topic | Status |
|---|---|---|
| [001](001-mamoru-v1) | Mamoru v1 | Implemented |
| [002](002-multichain-monad) | Multichain execution on Monad | Retired 21 Nov 2026; Mamoru runs on Base only |
| [003](003-snapshot-loop) | One snapshot loop per chain | Implemented |
| [004](004-loss-control) | Loss control in the decision code | Implemented |
| [005](005-capless-entry) | Entries sized to pool depth | Implemented |
| [006](006-engine-settings) | Engine settings as versioned templates | Implemented |
| [007](007-onchain-action-policy) | On-chain action policy for session keys | Implemented (V3 live) |
| [008](008-agent-lab) | Strategy Lab | Implemented |
| [009](009-hermetic-infra) | User-paid execution, walkaway exit | Partly implemented; see [`docs/walkaway.md`](../docs/walkaway.md) for current limits |
| [010](010-one-authorization) | One authorization (V4 policy) | Contracts deployed on Base, not yet offered to accounts |
| [011](011-mumbai-cap) | Per-account cap | Implemented (ETHGlobal Mumbai) |
| [012](012-mumbai-harvest) | Full harvest | Implemented (ETHGlobal Mumbai) |
| [013](013-mumbai-stats) | Public Stats | Implemented (ETHGlobal Mumbai) |
| [014](014-monad-return) | Base-only policy, Monad funds brought home | Implemented |
