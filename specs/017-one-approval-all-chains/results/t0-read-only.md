# 017 T0: read-only checks

Read on 18 and 21 December 2026 from public RPC endpoints of Base (8453), Monad (143) and Ethereum (1). No writes.

## Same code on the three chains

Runtime code hash (`keccak256(eth_getCode)`) at the pinned address, compared across the three chains.

| Contract | Address | Result |
|---|---|---|
| Safe7579 | `0x7579EE8307284F293B1927136486880611F20002` | same on the three |
| SmartSession | `0x00000000002B0eCfbD0496EE71e01257dA0E37DE` | same on the three |
| OwnableValidator | `0x2483DA3A338895199E5e538530213157e931Bf06` | same on the three |
| SafeWebAuthnSharedSigner | `0x94a4F6affBd8975951142c3999aEAB7ecee555c2` | same on the three |
| P256Verifier (fallback) | `0xc2b78104907F722DABAc4C69f826a522B2754De4` | same on the three |
| Candide SocialRecoveryModule | `0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2` | same on the three, equal to the hash pinned in `packages/account/guardian/module.ts` |
| Canonical deployer | `0x4e59b44847b379578588920cA78FbF26c0B4956C` | same on the three |
| SafeWebAuthnSignerFactory | `0xF7488fFbe67327ac9f37D5F722d83Fc900852Fbf` | Base and Ethereum equal (code, `SINGLETON()`, `getSigner` for a synthetic key); **no code on Monad** |
| ModuleRegistry | `0x000000000069E2a187AEFFb852bF3cCdC95151B2` | hashes differ; byte diff: only two immutables, the cached EIP-712 domain separator (bytes 8509–8540) and the chain id (8607–8608) |

The recovery module's delay is `uint256 internal immutable recoveryPeriod` in the verified source (no getter), so it is
part of the runtime code: the code on Base holds the word 604800 (7 days) once, and the three chains have the same
code.

## P-256 precompile

`eth_call` to `0x100` with a vector made for the check (valid signature, and the same with one bit of `s` flipped). On
the three chains: valid returns `1`, invalid returns empty. `eth_getCode(0x100)` was not used. The Monad activation
block was not looked up.

## Deployed code against audited releases

Method: verified sources from Sourcify (Base, or Ethereum when Base has none), then the git commits of the public
repository whose files equal every verified source file byte for byte (git blob hashes). Then the audit reports in each
repository: which commit each covers, and the diff between that commit and the deployed source.

| Contract | Deployed source equals | Audit coverage |
|---|---|---|
| Safe7579 (`rhinestonewtf/safe7579`) | tag v1.0.0 (`33f110f`); Sourcify exact match | Ackee 1.0 (`90dd363`, June 2024; 1 critical, 2 high, fixed), fix review 1.1 (`180f0ac`), incremental 2.0 (`d961421`, July 2024). From `d961421` to v1.0.0 in the deployed files: two unused `using` lines, a comment typo, one `emit Safe7579Initialized`. ChainLight's 2025 audit covers later code, not this deployment |
| SmartSession (`erc7579/smartsessions`) | tag v1.0.0 (`dc20f0b`) and 37 other commits with identical core files; Sourcify partial match (metadata) | Cantina (`a6fc609`, August 2024), Renascence (`b17010a`, October 2024), Renascence update (`821a4f5`, December 2024; 2 medium, resolved). From `821a4f5` to v1.0.0: the two ExecutionLib fixes and a removed unused function. ChainLight (June 2025) reviewed later pull requests; its last commit (`643bc0c`) has the same core files |
| OwnableValidator (`rhinestonewtf/core-modules`) | `ccf1a42` and later commits with the same file; verified on Ethereum only | Ackee core modules (April to May 2024); `ccf1a42` is the last fix-review commit the report cites |
| SafeWebAuthnSharedSigner (`safe-global/safe-modules`, passkey) | tag passkey/v0.2.1 (`b6bd0d0`); Sourcify exact match | Certora final audit commit `c3a4d06` has the same files; Hats competition on `9a18245` (3 low, fixed) |
| SocialRecoveryModule (`candidelabs/candide-contracts`) | `113d3c0` (tag recovery/v0.1.0); Sourcify exact match | Ackee's final audit was on `113d3c0`; later Nethermind (no issues) and Certora |

## Attester trust

Every account trusts the Rhinestone attester by construction: `packages/account/sessions` (`registryTrustCalls`) and
`packages/account/one-auth` set `trustAttesters(1, [RhinestoneAttester, account])`, and the Safe setup passes the
Rhinestone attester to `addSafe7579`. No per-account read was needed; OA-27 moves each Safe to trusting only itself at
its next set engine.

## Open

- Pinning the signer factory in `packages/registry` for Ethereum is a code change; it moves to T10 (one source for
  constants).
- The factory replay on Monad mainnet (coordinator, `packages/scenarios/monad/webauthn-factory.ts`); until then a
  second passkey cannot sign on Monad.
- Monad's P-256 activation block.
