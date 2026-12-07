// otto/mamoru#569, spec 015 part 2: the audit of every simulation check that asks for exact equality. Each holds
// because the amount checked is the call's own argument, pulled or burned once by that exact value, and no registry
// token charges a transfer fee or rebases. One test per guard: the exact amount passes, one unit either way refuses.
// (The harvest's own check is in engine-harvest-collect-569.test.ts; the bridge's full event check in engine-bridge.test.ts.)
import { describe, expect, test } from 'bun:test'
import type { Proposal } from '@mamoru/decide'
import { baseRegistry } from '@mamoru/registry'
import type { Simulation } from '@mamoru/rpc'
import { Engine } from './engine.ts'

const engine = Object.assign(Object.create(Engine.prototype) as Engine, {
  cfg: { account: '0x00000000000000000000000000000000000000aa', policy: { savingsAsset: 'USDC', actionPolicy: undefined } },
  registry: baseRegistry,
})
const sim = (deltas: Record<string, bigint>, nftDelta = 0n): Simulation => ({ block: 1n, ok: true, deltas, nftDelta, gasUsed: 0n, logs: [] })
const check = (p: Proposal, quote: { amountIn: bigint; amountOut: bigint; amountOutMinimum: bigint } | undefined, deltas: Record<string, bigint>) =>
  (engine as unknown as { deltaMismatch: (p: Proposal, prepared: unknown, s: Simulation) => string | null }).deltaMismatch(p, { calls: [], expiresAt: null, quote }, sim(deltas))

describe('exact simulation guards (otto/mamoru#569 audit)', () => {
  test('swap in: the router pulls exactly the prepared size', () => {
    const swap = { kind: 'enter_swap', grant: 'convert-any', pool: 'pool:USDC/cbBTC/500', tokenIn: 'USDC', tokenOut: 'cbBTC', fee: 500, amountIn: 1_004_274n } as unknown as Proposal
    const q = { amountIn: 1_004_274n, amountOut: 1_100n, amountOutMinimum: 1_090n }
    expect(check(swap, q, { USDC: -1_004_274n, cbBTC: 1_095n })).toBeNull()
    expect(check(swap, q, { USDC: -1_004_273n, cbBTC: 1_095n })).toBe('USDC moved -1004273, intent -1004274')
    expect(check(swap, q, { USDC: -1_004_275n, cbBTC: 1_095n })).toBe('USDC moved -1004275, intent -1004274')
  })

  test('vault deposit: ERC-4626 deposit pulls exactly the assets', () => {
    const deposit = { kind: 'vault_deposit', grant: 'vault-supply:vault:gtUSDCp', bucket: 'stables', pool: 'vault:gtUSDCp', vault: 'vault:gtUSDCp', assets: 90_000_000n } as Proposal
    const q = { amountIn: 90_000_000n, amountOut: 79n * 10n ** 18n, amountOutMinimum: 78n * 10n ** 18n }
    expect(check(deposit, q, { USDC: -90_000_000n, 'vault:gtUSDCp': 79n * 10n ** 18n })).toBeNull()
    expect(check(deposit, q, { USDC: -89_999_999n, 'vault:gtUSDCp': 79n * 10n ** 18n })).toContain('USDC moved')
    expect(check(deposit, q, { USDC: -90_000_001n, 'vault:gtUSDCp': 79n * 10n ** 18n })).toContain('USDC moved')
  })

  test('vault redeem: ERC-4626 redeem burns exactly the prepared shares', () => {
    const shares = 79_000_000_000_000_000_000n
    const redeem = { kind: 'vault_redeem', grant: 'vault-supply:vault:gtUSDCp', bucket: 'stables', pool: 'vault:gtUSDCp', vault: 'vault:gtUSDCp', shares, assets: 89_000_000n } as Proposal
    const q = { amountIn: shares, amountOut: 89_000_000n, amountOutMinimum: 88_990_000n }
    expect(check(redeem, q, { USDC: 89_000_000n, 'vault:gtUSDCp': -shares })).toBeNull()
    expect(check(redeem, q, { USDC: 89_000_000n, 'vault:gtUSDCp': -shares + 1n })).toContain('shares moved')
    expect(check(redeem, q, { USDC: 89_000_000n, 'vault:gtUSDCp': -shares - 1n })).toContain('shares moved')
  })

  test('bridge burn: TokenMessengerV2 burns exactly the amount (maxFee 0)', () => {
    const bridge = { kind: 'bridge_out', grant: 'bridge-out', bucket: 'growth', chainId: 143, pool: 'pool:WMON/USDC/3000', amount: 25_000_000n } as Proposal
    expect(check(bridge, undefined, { USDC: -24_999_999n })).toBe('USDC moved -24999999, intent -25000000')
    expect(check(bridge, undefined, { USDC: -25_000_001n })).toBe('USDC moved -25000001, intent -25000000')
  })
})
