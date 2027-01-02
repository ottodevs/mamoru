import { describe, expect, test } from 'bun:test'
import type { FundingView, OpView, StrategyChoiceView, StrategyView } from '@mamoru/domain'
import { strategyFunding } from '../../src/web/fixtures/strategies.ts'
import { canChoose, choiceOf, idOf, MIX_POLICY, mixAfter, mixNow, needsMove, strategyCost, strategyNow, vaultOf } from '../../src/web/lib/strategy-choice.ts'
import { KNOWN_POLICIES } from '../../src/web/lib/policies.ts'

// otto/mamoru#617, spec 019 ST-02, ST-10, ST-13, ST-14: what the app says of an account's strategy, from what it reads.
const NOW = Date.parse('2026-12-28T12:00:00.000Z')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()
const pools = strategyFunding('pools', NOW)
const vault = strategyFunding('vault', NOW)
const mix = strategyFunding('mix', NOW)
const chose = (strategy: 'vault' | 'policy', min = 600, id = 7): StrategyChoiceView => ({ id, strategy, policyId: strategy === 'policy' ? MIX_POLICY : null, approvedAt: ago(min) })
const view = (...choices: StrategyChoiceView[]): StrategyView => ({ choice: choices[0] ?? null, keptPools: false, choices })
const stable = { ...pools.positions[1]!, pool: 'pool:USDC/USDT/100' }
const op = (p: Partial<OpView>): OpView => ({ opId: `eng-1-1-op-1-${p.step ?? 'reduce'}`, kind: 'reduce', state: 'confirmed', updatedAt: ago(30), ...p })
const paid = (gasUsdc: string, min = 30): OpView => op({ step: 'reduce', pool: 'pool:WETH/USDC/3000', updatedAt: ago(min), facts: { at: ago(min), gasWei: '1', gasUsdc, fees: [] } })

describe('who can choose (ST-02, ST-14)', () => {
  test('an account that runs, read from its operator, on a policy with vaults', () => {
    expect([pools, vault, mix].map(canChoose)).toEqual([true, true, true])
    expect(canChoose(undefined)).toBe(false)
    expect(canChoose({ ...pools, active: false })).toBe(false)
    expect(canChoose({ ...pools, source: 'chain' })).toBe(false)
    expect(canChoose({ ...pools, approval: null })).toBe(false)
    expect(canChoose({ ...pools, approval: { ...pools.approval!, policyId: 'conservador-live-v6' } })).toBe(false)
  })
  test('the first 70 / 30 is a transaction; nothing else is', () => {
    expect([needsMove('mix', pools), needsMove('vault', pools), needsMove('mix', mix), needsMove('vault', mix)]).toEqual([true, false, false, false])
  })
  test('a choice reads back as the strategy it was', () => {
    for (const s of ['vault', 'mix'] as const) expect(idOf(choiceOf(s))).toBe(s)
    expect(KNOWN_POLICIES[MIX_POLICY]!.hold!.shareBps).toBe(3000)
  })
})

describe('the strategy in force (ST-14)', () => {
  test('none until one is chosen, and none while the account is stopped', () => {
    expect(strategyNow(undefined, pools, [], NOW)).toEqual({ strategy: null, state: 'set' })
    expect(strategyNow(view(), pools, [], NOW)).toEqual({ strategy: null, state: 'set' })
    expect(strategyNow(view(chose('vault')), { ...vault, active: false }, [], NOW)).toEqual({ strategy: null, state: 'set' })
    // Started again it is back.
    expect(strategyNow(view(chose('vault')), vault, [], NOW)).toEqual({ strategy: 'vault', state: 'set' })
  })
  test('70 / 30 only while the account runs its policy: started again on another one, it has to be signed again', () => {
    expect(strategyNow(view(chose('policy')), mix, [], NOW)).toEqual({ strategy: 'mix', state: 'set' })
    expect(strategyNow(view(chose('policy')), pools, [], NOW)).toEqual({ strategy: null, state: 'set', lapsed: true })
  })
  test('while its transaction is on its way it waits; one that failed, or an old one, does not', () => {
    const sent = op({ opId: 'own-7-renew', kind: 'renew', strategyMove: true, choice: { id: 7, strategy: 'policy' } })
    const at = (p: Partial<OpView>) => strategyNow(view(chose('policy')), pools, [{ ...sent, ...p }], NOW).state
    expect(at({ state: 'submitted' })).toBe('moving')
    // Not in force until then.
    expect(strategyNow(view(chose('policy')), pools, [{ ...sent, state: 'submitted' }], NOW)).toEqual({ strategy: null, next: 'mix', state: 'moving' })
    expect(at({ state: 'confirmed', updatedAt: ago(1) })).toBe('moving')
    expect(at({ state: 'confirmed', updatedAt: ago(30) })).toBe('set')
    expect(at({ state: 'failed', updatedAt: ago(1) })).toBe('set')
    // Not named yet: it is this one's if it was sent after the choice.
    const { choice: _c, ...unnamed } = sent
    const now = (min: number) => strategyNow(view(chose('policy', 1)), pools, [{ ...unnamed, state: 'confirmed', updatedAt: ago(min) }], NOW).state
    expect([now(0.5), now(1.8)]).toEqual(['moving', 'set'])
    // Another choice's transaction is not this one's.
    expect(at({ state: 'submitted', choice: { id: 5, strategy: 'policy' } })).toBe('set')
    // Chosen over it before it confirmed (S-12): the newest choice wins.
    expect(strategyNow(view(chose('vault', 1, 8), chose('policy')), pools, [{ ...sent, state: 'submitted' }], NOW)).toEqual({ strategy: 'vault', state: 'moving' })
  })
  test('a change runs until its last step, and a new one is on its way before its first', () => {
    const step = (p: NonNullable<OpView['choice']>) => [op({ choice: p })]
    expect(strategyNow(view(chose('vault')), pools, step({ id: 7, strategy: 'vault', running: true }), NOW).state).toBe('moving')
    expect(strategyNow(view(chose('vault')), pools, step({ id: 7, strategy: 'vault', done: true }), NOW).state).toBe('set')
    expect(strategyNow(view(chose('vault', 2)), pools, [], NOW).state).toBe('moving')
    // Nothing to move, or long past its first review: nothing is said to be moving.
    expect(strategyNow(view(chose('vault', 2)), vault, [], NOW).state).toBe('set')
    expect(strategyNow(view(chose('vault', 90)), pools, [], NOW).state).toBe('set')
    // A USDC / USDT position stays: it is nothing to move.
    expect(strategyNow(view(chose('vault', 2)), { ...vault, positions: [...vault.positions, stable] }, [], NOW).state).toBe('set')
  })
})

// otto/mamoru#682: what the owner approved shows from its signature (spec 019 ST-03, the exception of 1 January 2027).
describe('one that is being sent', () => {
  const sent = (strategy: 'vault' | 'mix') => ({ strategy, at: NOW })
  test('is the one on its way, with what the page says once the Worker has it, and never the one in force', () => {
    expect(strategyNow(view(), pools, [], NOW, sent('vault'))).toEqual({ strategy: null, next: 'vault', state: 'moving' })
    expect(strategyNow(view(chose('policy')), mix, [], NOW, sent('vault'))).toEqual({ strategy: null, next: 'vault', state: 'moving' })
    expect(strategyNow(view(chose('vault')), { ...vault, approval: mix.approval! }, [], NOW, sent('mix'))).toEqual({ strategy: null, next: 'mix', state: 'moving' })
    for (const s of ['vault', 'mix'] as const) {
      const at = strategyNow(view(chose(s === 'vault' ? 'vault' : 'policy', 0)), s === 'mix' ? { ...pools, approval: mix.approval! } : pools, [], NOW)
      expect(strategyNow(view(), s === 'mix' ? { ...pools, approval: mix.approval! } : pools, [], NOW, sent(s))).toEqual({ strategy: null, next: s, state: at.state })
    }
  })
  test('the first 70 / 30 waits for its transaction; with nothing to move, no money is said to move', () => {
    expect(strategyNow(view(chose('vault')), pools, [], NOW, sent('mix'))).toEqual({ strategy: null, next: 'mix', state: 'moving' })
    // The transaction is a change also where the money is in its place already.
    expect(strategyNow(view(), { ...mix, approval: pools.approval! }, [], NOW, sent('mix'))).toEqual({ strategy: null, next: 'mix', state: 'moving' })
    expect(strategyNow(view(), vault, [], NOW, sent('vault'))).toEqual({ strategy: null, next: 'vault', state: 'set' })
  })
  test('a stopped account shows none', () => {
    expect(strategyNow(view(), { ...pools, active: false }, [], NOW, sent('vault'))).toEqual({ strategy: null, state: 'set' })
  })
})

describe('the mix now (ST-11)', () => {
  test('where the capital is, in basis points; a held token is bitcoin, not idle money', () => {
    expect(mixNow(pools)).toEqual({ vault: 5878, pools: 4093, bitcoin: 0, idle: 0 })
    expect(mixNow(mix)).toEqual({ vault: 6979, pools: 0, bitcoin: 2992, idle: 0 })
  })
  test('an account with nothing placed is idle, and an empty one too', () => {
    expect(mixNow({ ...pools, positions: [] })).toEqual({ vault: 0, pools: 0, bitcoin: 0, idle: 10_000 })
    expect(mixNow({ ...pools, positions: [], idle: [], usdc: '0' })).toEqual({ vault: 0, pools: 0, bitcoin: 0, idle: 10_000 })
    const { idle: _idle, ...older } = pools
    expect(mixNow({ ...older, positions: [], usdc: '5000000' }).idle).toBe(10_000)
  })
})

describe('the mix after', () => {
  test('what the strategy says', () => {
    expect([mixAfter('vault', pools), mixAfter('mix', pools)]).toEqual([{ vault: 10_000, pools: 0, bitcoin: 0, idle: 0 }, { vault: 7000, pools: 0, bitcoin: 3000, idle: 0 }])
  })
  test('with what stays where it is: USDC / USDT (ST-08), and bitcoin above its part (spec 020 HB-09)', () => {
    const kept = { ...vault, positions: [...vault.positions, stable] }
    const share = mixNow(kept).pools
    expect(share).toBeGreaterThan(2000)
    expect(mixAfter('vault', kept)).toEqual({ vault: 10_000 - share, pools: share, bitcoin: 0, idle: 0 })
    expect(mixAfter('mix', kept)).toEqual({ vault: 7000 - share, pools: share, bitcoin: 3000, idle: 0 })
    // Not worth its exit, on a small account.
    const small = { ...vault, positions: [{ ...vault.positions[0]!, valueUsdc: '4000000' }, { ...pools.positions[1]!, valueUsdc: '41000' }] }
    expect([mixAfter('vault', small, [paid('14000')]).pools, mixAfter('vault', small, [paid('9000')]).pools]).toEqual([63, 0])
    const rich = { ...mix, idle: mix.idle!.map((t) => (t.held ? { ...t, valueUsdc: '606900000' } : t)) }
    expect(mixAfter('mix', rich)).toEqual({ vault: 10_000 - mixNow(rich).bitcoin, pools: 0, bitcoin: mixNow(rich).bitcoin, idle: 0 })
    expect(mixNow(rich).bitcoin).toBeGreaterThan(4900)
    // And selling none of it costs nothing (HB-09).
    expect(strategyCost('mix', { ...rich, idle: rich.idle.filter((t) => t.held) }, [paid('14000')])).toBe(0n)
  })
})

describe('the vault it names', () => {
  const rates = [{ pool: 'vault:gtUSDCp', monthlyPct: 4.61 }]
  test('the one the account lends in, with its rate', () => {
    expect(vaultOf(pools, rates)).toEqual({ label: 'Morpho · Gauntlet USDC Prime', ratePct: 4.61 })
  })
  test('with none yet, the first the policy uses; a rate not read is null', () => {
    expect(vaultOf({ ...pools, positions: [] }, undefined)).toEqual({ label: 'Morpho · Gauntlet USDC Prime', ratePct: null })
    expect(vaultOf(pools, [{ pool: 'vault:gtUSDCp', monthlyPct: null }]).ratePct).toBeNull()
  })
})

describe('the cost (ST-13)', () => {
  const history = [paid('14000')]
  /** With nothing waiting to go in, which would be an operation of its own. */
  const still = (f: FundingView): FundingView => ({ ...f, usdc: '0', idle: f.idle!.filter((t) => t.token !== 'USDC') })
  test('100% vault: the fee of what is sold and one network fee for each operation', () => {
    // Close, sell 172.88 USDC of WETH at 0.30 %, deposit.
    expect(strategyCost('vault', pools, history)).toBe(518_641n + 3n * 14_001n)
  })
  test('70 / 30: the bitcoin it buys too', () => {
    // 30 % of 867.88 at 0.05 %; what is left goes to the vault.
    expect(strategyCost('mix', pools, history)).toBe(518_641n + 130_183n + 4n * 14_001n)
  })
  test('70 / 30 from the vault takes the USDC out first', () => {
    // 30 % of 869.70, less the idle 2.40 it has: redeem and buy.
    expect(strategyCost('mix', vault, history)).toBe((260_910_000n * 500n) / 1_000_000n + 1n + 2n * 14_001n)
  })
  test('back to the vault it sells the bitcoin; the strategy it already has costs nothing', () => {
    expect(strategyCost('vault', mix, history)).toBe((260_200_000n * 500n) / 1_000_000n + 1n + 2n * 14_001n)
    expect(strategyCost('vault', still(vault), history)).toBe(0n)
    expect(strategyCost('mix', still(mix), history)).toBe(0n)
    expect(strategyCost('vault', still(vault), [])).toBe(0n)
  })
  test('the network fee is the mean of the last operations', () => {
    const many = [paid('10000', 1), paid('20000', 2), ...Array.from({ length: 10 }, (_, i) => paid('15000', 3 + i)), paid('9000000', 600)]
    expect(strategyCost('vault', pools, many)).toBe(518_641n + 3n * 15_001n)
  })
  test('a figure that is missing leaves it unknown, never a part of it', () => {
    expect(strategyCost('vault', pools, [])).toBeNull()
    expect(strategyCost('vault', pools, [op({ step: 'reduce' })])).toBeNull()
    const { idle: _idle, ...noIdle } = pools
    expect(strategyCost('vault', noIdle as FundingView, history)).toBeNull()
    const unpriced = { ...pools, positions: pools.positions.map((p) => ({ ...p, amounts: p.amounts!.map(({ valueUsdc: _v, ...a }) => a) })) }
    expect(strategyCost('vault', unpriced, history)).toBeNull()
    expect(strategyCost('vault', { ...pools, positions: pools.positions.map((p) => ({ ...p, amounts: [] })) }, history)).toBeNull()
    expect(strategyCost('vault', { ...pools, positions: pools.positions.map(({ valueUsdc: _v, ...p }) => p) }, history)).toBeNull()
    expect(strategyCost('vault', { ...pools, idle: [...pools.idle!, { token: 'WMON', amount: '1', decimals: 18, valueUsdc: '50000000' }] }, history)).toBeNull()
  })
  test('USDC / USDT stays as it is, and what is not worth its operation is left alone', () => {
    expect(strategyCost('vault', { ...still(vault), positions: [...vault.positions, stable] }, history)).toBe(0n)
    expect(strategyCost('vault', { ...vault, idle: [{ token: 'WETH', amount: '1', decimals: 18, valueUsdc: '30000' }] }, history)).toBe(0n)
  })
})
