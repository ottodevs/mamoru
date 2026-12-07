// otto/mamoru#569, spec 016 OBK-G: a candidate whose key waits out its backoff is stepped over inside the choice, by every
// source, and the next candidate is offered in the same review. Each finding of the #575 reviews has its scenario here
// (T-G1..G7). Accounts and positions are synthetic.
import { describe, expect, test } from 'bun:test'
import { conservadorLiveV6, DEFAULT_ENGINE_SETTINGS, grantKey, liveWmonUsdcMonadV6, sleeveEnginePolicy, withEngineSettings, type PolicyVersion } from '@mamoru/policy'
import { address, baseRegistry, entry, monadRegistry, type Registry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { candidateKey, classOf, decide, reduceOf, type Decision, type Observation, type PoolObs, type PositionObs } from './index.ts'

const USDC = 1_000_000n
const NOW = 1_800_000_000n

function pool(name: string, tick: number, registry: Registry): PoolObs {
  const e = entry(name, registry)
  return { name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!, sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 18n, twapTick: tick, twapLiquidity: 10n ** 18n, identity: { factoryPool: e.address, token0: address(e.token0!, registry), token1: address(e.token1!, registry), fee: e.fee!, tickSpacing: e.tickSpacing! } }
}

const BTC_TICK = -69_080
const BASE_POOLS = [pool('pool:USDC/USDT/100', 1, baseRegistry), pool('pool:USDC/cbBTC/500', BTC_TICK, baseRegistry), pool('pool:WETH/USDC/3000', -193_380, baseRegistry)]
const MON_TICK = -260_000
const MONAD = pool('pool:WMON/USDC/3000', MON_TICK, monadRegistry)

function base(policy: PolicyVersion, registry: Registry, pools: PoolObs[], over: Partial<Observation> = {}): Observation {
  const monad = registry === monadRegistry
  return {
    chainId: monad ? 143 : 8453,
    registry,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: NOW },
    safeBlock: { number: 98n, hash: `0x${'22'.repeat(32)}` },
    account: { address: '0x00000000000000000000000000000000000000aa', deployed: true, nonceKey: 0n, nonce: 0n },
    sessions: policy.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: `0x${(i + 1).toString(16).padStart(2, '0').repeat(32)}` as const, validUntil: 2 ** 32 - 1, active: true })),
    native: 3n * 10n ** 18n,
    balances: { USDC: 0n },
    positions: [],
    pools,
    vaults: [],
    ethPrice: monad ? { pool: MONAD.name, sqrtPriceX96: MONAD.sqrtPriceX96, token0: 'WMON' } : { pool: 'pool:WETH/USDC/3000', sqrtPriceX96: sqrtRatioAtTick(-193_380), token0: 'WETH' },
    gas: { maxFeePerGas: 2_000_000n, opGasUnits: 1_000_000n },
    deposits: [],
    intents: { paused: false, exitRequested: false },
    slot: null,
    ...over,
  }
}

const btcPosition = (tokenId: bigint, over: Partial<PositionObs> = {}): PositionObs => ({ tokenId, pool: 'pool:USDC/cbBTC/500', tickLower: BTC_TICK - 1_000, tickUpper: BTC_TICK + 1_000, liquidity: 10n ** 12n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true, admitted: true, ...over })
const monPosition = (tokenId: bigint, over: Partial<PositionObs> = {}): PositionObs => ({ tokenId, pool: MONAD.name, tickLower: MON_TICK - 1_500, tickUpper: MON_TICK + 1_500, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true, admitted: true, ...over })

const M = sleeveEnginePolicy(liveWmonUsdcMonadV6)
const EXIT = withEngineSettings(M, { ...DEFAULT_ENGINE_SETTINGS, chainExit: [{ chainId: 143 }] })

/** The chain the choice offers as each chosen key is blocked in turn, until a hold. */
function chain(obs: Observation, policy: PolicyVersion, max = 30): { decisions: Decision[]; end: Decision } {
  const blocked = new Set<string>()
  const decisions: Decision[] = []
  for (let i = 0; i < max; i++) {
    const d = decide(obs, policy, { blocked })
    if (!d.proposal) return { decisions, end: d }
    expect(d.candidateKey).toBeDefined()
    expect(blocked.has(d.candidateKey!)).toBe(false)
    decisions.push(d)
    blocked.add(d.candidateKey!)
  }
  throw new Error('chain too long')
}

/** Every subset of a chain's keys blocked: the choice is the first key of the chain not in it (I3), or a hold. */
function exhaustive(obs: Observation, policy: PolicyVersion): number {
  const keys = chain(obs, policy).decisions.map((d) => d.candidateKey!)
  const n = Math.min(keys.length, 8)
  for (let mask = 0; mask < 1 << n; mask++) {
    const blocked = new Set(keys.slice(0, n).filter((_, i) => mask & (1 << i)))
    const d = decide(obs, policy, { blocked })
    const first = keys.slice(0, n).find((k) => !blocked.has(k)) ?? (n < keys.length ? keys[n] : undefined)
    expect(d.candidateKey).toBe(first)
  }
  return keys.length
}

const twoHarvests = () => base(conservadorLiveV6, baseRegistry, BASE_POOLS, { positions: [btcPosition(7n, { collectable0: 200n * USDC }), btcPosition(8n, { collectable0: 150n * USDC })] })

describe('backoff inside the choice (spec 016 OBK-G)', () => {
  test('T-G6 / I7: an empty blocked set decides byte for byte as before', () => {
    for (const [o, p] of [[twoHarvests(), conservadorLiveV6], [base(M, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [monPosition(50n)], release: { amount: 100n * USDC, chainId: 8453 } }), M]] as const) {
      const plain = decide(o, p)
      expect(decide(o, p, { blocked: new Set() })).toEqual(plain)
      expect(plain.skipped).toBeUndefined()
    }
  })

  test('T-G1 (findings R4-1, R7): a harvest waiting out its backoff gives way to the next position in the same review', () => {
    const o = twoHarvests()
    const first = decide(o, conservadorLiveV6)
    expect(first.proposal).toMatchObject({ kind: 'harvest', tokenId: 7n })
    expect(first.origin).toBe('harvest')
    const next = decide(o, conservadorLiveV6, { blocked: new Set([first.candidateKey!]) })
    expect(next.proposal).toMatchObject({ kind: 'harvest', tokenId: 8n })
    expect(next.skipped).toEqual([first.candidateKey!])
    expect(next.positions.find((p) => p.tokenId === 7n)!.codes).toContain('REVIEW_BACKOFF')
    const both = decide(o, conservadorLiveV6, { blocked: new Set([first.candidateKey!, next.candidateKey!]) })
    expect(both.proposal?.kind === 'harvest').toBe(false)
    if (!both.proposal) expect(both.reason).toBe('REVIEW_BACKOFF')
  })

  test('T-G2 (finding R9-2): a routine sale waiting out its backoff never blocks a release; the release steps sale → reduce → hold', () => {
    const o = base(M, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [monPosition(50n)], release: { amount: 100n * USDC, chainId: 8453 } })
    const routineSale = candidateKey({ kind: 'enter_swap', grant: 'manage-any:pool:WMON/USDC/3000', pool: MONAD.name, tokenIn: 'WMON', tokenOut: 'USDC', fee: 3000, amountIn: 1n }, 'idle-sale')
    const sale = decide(o, M, { blocked: new Set([routineSale]) })
    expect(sale.origin).toBe('release')
    expect(sale.reason).toBe('DECIDE_RELEASE')
    expect(sale.proposal).toMatchObject({ kind: 'enter_swap', tokenIn: 'WMON', tokenOut: 'USDC' })
    expect(sale.candidateKey).not.toBe(routineSale)
    expect(classOf(sale.origin!)).toBe('safety')
    const reduce = decide(o, M, { blocked: new Set([routineSale, sale.candidateKey!]) })
    expect(reduce).toMatchObject({ origin: 'release', reason: 'DECIDE_RELEASE', proposal: { kind: 'reduce', tokenId: 50n } })
    const held = decide(o, M, { blocked: new Set([routineSale, sale.candidateKey!, reduce.candidateKey!]) })
    expect(held.proposal).toBeNull()
    expect(held.reason).toBe('REVIEW_BACKOFF')
    // The whole chain stays in release mode.
    const c = chain(o, M)
    expect(c.decisions.every((d) => d.origin === 'release')).toBe(true)
    expect(c.end.reason).toBe('REVIEW_BACKOFF')
  })

  test('T-G2b: free savings to send home and that bridge waiting: the release holds, it never sells or places anything', () => {
    const o0 = base(M, monadRegistry, [MONAD], { balances: { USDC: 500n * USDC, WMON: 10n ** 21n }, positions: [monPosition(50n)], release: { amount: 100n * USDC, chainId: 8453 } })
    const o: Observation = { ...o0, sessions: [...o0.sessions, { grant: 'bridge-out', permissionId: `0x${'0f'.repeat(32)}`, validUntil: 2 ** 32 - 1, active: true }] }
    const first = decide(o, M)
    expect(first).toMatchObject({ origin: 'release', proposal: { kind: 'bridge_out' } })
    const held = decide(o, M, { blocked: new Set([first.candidateKey!]) })
    expect(held.proposal).toBeNull()
    expect(held.reason).toBe('REVIEW_BACKOFF')
  })

  test('T-G5: a chain exit steps over a waiting position to the next, then to the sale, and holds only when every step waits', () => {
    const o = base(EXIT, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [monPosition(50n), monPosition(51n)] })
    const c = chain(o, EXIT)
    expect(c.decisions.map((d) => [d.origin, d.proposal!.kind, 'tokenId' in d.proposal! ? d.proposal!.tokenId : null])).toEqual([
      ['chain-exit', 'reduce', 50n],
      ['chain-exit', 'reduce', 51n],
      ['chain-exit', 'enter_swap', null],
    ])
    expect(c.end.reason).toBe('REVIEW_BACKOFF')
  })

  test('T-G3 (finding R1-1): keys carry the position: blocking position 7 never blocks position 8 of the same kind and pool', () => {
    const o = base(EXIT, monadRegistry, [MONAD], { positions: [monPosition(7n), monPosition(8n)] })
    const first = decide(o, EXIT)
    expect(first.proposal).toMatchObject({ kind: 'reduce', tokenId: 7n })
    expect(decide(o, EXIT, { blocked: new Set([first.candidateKey!]) }).proposal).toMatchObject({ kind: 'reduce', tokenId: 8n })
  })

  test('T-G4 (finding R9-4): an entry waiting out its backoff leaves the next bucket to be entered, in the allocation order', () => {
    const o = base(conservadorLiveV6, baseRegistry, BASE_POOLS, { balances: { USDC: 5_000n * USDC } })
    const c = chain(o, conservadorLiveV6)
    expect(c.decisions.length).toBeGreaterThan(1)
    expect(c.decisions.every((d) => d.origin === 'entry')).toBe(true)
    // Each step names another bucket's pool or vault (never the blocked one again).
    expect(new Set(c.decisions.map((d) => d.candidateKey)).size).toBe(c.decisions.length)
    expect(c.end.reason).toBe('REVIEW_BACKOFF')
  })

  test('replay: deciding again with only the keys a review stepped over (Decision.skipped) gives the same decision', () => {
    const o = base(conservadorLiveV6, baseRegistry, BASE_POOLS, { balances: { USDC: 3_000n * USDC, cbBTC: 10n ** 6n }, positions: [btcPosition(7n, { collectable0: 200n * USDC }), btcPosition(9n, { tickLower: BTC_TICK + 2_000, tickUpper: BTC_TICK + 4_000 })] })
    const keys = chain(o, conservadorLiveV6).decisions.map((d) => d.candidateKey!)
    for (let mask = 1; mask < 1 << keys.length; mask++) {
      const blocked = new Set([...keys.filter((_, i) => mask & (1 << i)), 'harvest|harvest|pool:USDC/cbBTC/500#999'])
      const d = decide(o, conservadorLiveV6, { blocked })
      expect(decide(o, conservadorLiveV6, { blocked: new Set(d.skipped ?? []) })).toEqual(d)
    }
  })

  test('drain: a waiting position is as if absent; the next position of the pool is reduced in its place (r3)', () => {
    const o = base(conservadorLiveV6, baseRegistry, BASE_POOLS, { positions: [btcPosition(7n), btcPosition(8n)] })
    const pools = new Set(conservadorLiveV6.buckets.flatMap((b) => b.pools as readonly string[]))
    expect(reduceOf(o, conservadorLiveV6, pools).proposal).toMatchObject({ kind: 'reduce', tokenId: 7n })
    const blocked = (p: { kind: string; tokenId?: bigint }) => p.kind === 'reduce' && p.tokenId === 7n
    expect(reduceOf(o, conservadorLiveV6, pools, undefined, (p) => !blocked(p), blocked).proposal).toMatchObject({ kind: 'reduce', tokenId: 8n })
    expect(reduceOf(o, conservadorLiveV6, pools, undefined, () => false, () => true).proposal).toBeNull()
  })

  test('round 3 (P1-1): a candidate the preliminary gate holds is reported (key, code), so the engine can back it off; blocked, the next candidate is offered', () => {
    const o0 = base(M, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [monPosition(50n)], release: { amount: 100n * USDC, chainId: 8453 } })
    const sale = decide(o0, M)
    expect(sale.origin).toBe('release')
    // The sale's session gone: the gate holds the release's sale, every review, as before this change.
    const o: Observation = { ...o0, sessions: o0.sessions.filter((x) => x.grant !== (sale.proposal as { grant: string }).grant) }
    const held = decide(o, M)
    expect(held.proposal).toBeNull()
    expect(held.gated).toMatchObject({ key: sale.candidateKey, origin: 'release', code: 'SESSION_MISSING' })
    // Without a backoff the decision is what it was (I7): only `gated` is reported beside it.
    expect(held.reason).toBe('SESSION_MISSING')
    // Once the engine backs that key off, the release takes its next step (here the reduce, under its own session).
    const next = decide(o, M, { blocked: new Set([held.gated!.key]) })
    expect(next.gated?.key ?? next.candidateKey).not.toBe(held.gated!.key)
  })

  test('T-G7 / I3: every subset of each fixture\'s candidates blocked chooses the first candidate of the chain not blocked', () => {
    const fixtures: [Observation, PolicyVersion][] = [
      [twoHarvests(), conservadorLiveV6],
      [base(conservadorLiveV6, baseRegistry, BASE_POOLS, { balances: { USDC: 5_000n * USDC } }), conservadorLiveV6],
      [base(M, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [monPosition(50n)], release: { amount: 100n * USDC, chainId: 8453 } }), M],
      [base(EXIT, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [monPosition(50n), monPosition(51n)] }), EXIT],
      [base(conservadorLiveV6, baseRegistry, BASE_POOLS, { balances: { USDC: 3_000n * USDC, cbBTC: 10n ** 6n }, positions: [btcPosition(7n, { collectable0: 200n * USDC }), btcPosition(9n, { tickLower: BTC_TICK + 2_000, tickUpper: BTC_TICK + 4_000 })] }), conservadorLiveV6],
    ]
    const lengths = fixtures.map(([o, p]) => exhaustive(o, p))
    if (process.env.BACKOFF_DEBUG) console.log('chain lengths', lengths, fixtures.map(([o, p]) => chain(o, p).decisions.map((d) => d.candidateKey)))
    for (const n of lengths) expect(n).toBeGreaterThan(1)
  })
})
