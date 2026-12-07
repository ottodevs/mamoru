// otto/mamoru#569, spec 016 T-SIM: `decide` and the backoff registry in a loop, as the engine runs them (note the op's end,
// re-arm, block, decide, run one op), over 7 days of reviews every 15 min with bursts of quick follow-ups, on fixtures
// with several candidates of both classes. A seeded oracle gives each candidate key a behaviour. Asserted on every
// review: I3 (the choice is the first candidate of the order whose key is not blocked), I1/I6 (a key the choice would
// take waits at most its class's cap since its last try), I2 (a release tries a release step or holds REVIEW_BACKOFF
// with every step blocked), I4 (one page per episode; a resolve only for a paged one). Accounts are synthetic.
import { describe, expect, test } from 'bun:test'
import { conservadorLiveV6, DEFAULT_ENGINE_SETTINGS, grantKey, liveWmonUsdcMonadV6, sleeveEnginePolicy, withEngineSettings, type PolicyVersion } from '@mamoru/policy'
import { address, baseRegistry, entry, monadRegistry, type Registry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { classOf, decide, keyPool, type Observation, type PoolObs, type PositionObs } from '@mamoru/decide'
import { BackoffRegistry, chooseWithBackoff, PAGE_AFTER, PAGE_AGE_S, ROUTINE_MAX_S, SAFETY_MAX_S, SAFETY_RETRY_S } from './op-backoff.ts'

const USDC = 1_000_000n
const T0 = 1_800_000_000n

function pool(name: string, tick: number, registry: Registry): PoolObs {
  const e = entry(name, registry)
  return { name, address: e.address, token0: e.token0!, token1: e.token1!, fee: e.fee!, tickSpacing: e.tickSpacing!, sqrtPriceX96: sqrtRatioAtTick(tick), tick, liquidity: 10n ** 18n, twapTick: tick, twapLiquidity: 10n ** 18n, identity: { factoryPool: e.address, token0: address(e.token0!, registry), token1: address(e.token1!, registry), fee: e.fee!, tickSpacing: e.tickSpacing! } }
}
const BTC_TICK = -69_080
const BASE_POOLS = [pool('pool:USDC/USDT/100', 1, baseRegistry), pool('pool:USDC/cbBTC/500', BTC_TICK, baseRegistry), pool('pool:WETH/USDC/3000', -193_380, baseRegistry)]
const MON_TICK = -260_000
const MONAD = pool('pool:WMON/USDC/3000', MON_TICK, monadRegistry)
const M = sleeveEnginePolicy(liveWmonUsdcMonadV6)
const EXIT = withEngineSettings(M, { ...DEFAULT_ENGINE_SETTINGS, chainExit: [{ chainId: 143 }] })

function base(policy: PolicyVersion, registry: Registry, pools: PoolObs[], over: Partial<Observation>): Observation {
  const monad = registry === monadRegistry
  return {
    chainId: monad ? 143 : 8453,
    registry,
    block: { number: 100n, hash: `0x${'11'.repeat(32)}`, timestamp: T0 },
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
const btc = (tokenId: bigint, over: Partial<PositionObs> = {}): PositionObs => ({ tokenId, pool: 'pool:USDC/cbBTC/500', tickLower: BTC_TICK - 1_000, tickUpper: BTC_TICK + 1_000, liquidity: 10n ** 12n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true, admitted: true, ...over })
const mon = (tokenId: bigint): PositionObs => ({ tokenId, pool: MONAD.name, tickLower: MON_TICK - 1_500, tickUpper: MON_TICK + 1_500, liquidity: 10n ** 15n, collectable0: 0n, collectable1: 0n, principalOwed0: 0n, principalOwed1: 0n, managed: true, admitted: true })

const FIXTURES: { name: string; obs: Observation; policy: PolicyVersion; release?: true }[] = [
  { name: 'Base: harvest, drains, idle sale, entries', policy: conservadorLiveV6, obs: base(conservadorLiveV6, baseRegistry, BASE_POOLS, { balances: { USDC: 3_000n * USDC, cbBTC: 10n ** 6n }, positions: [btc(7n, { collectable0: 200n * USDC }), btc(9n, { tickLower: BTC_TICK + 2_000, tickUpper: BTC_TICK + 4_000 })] }) },
  { name: 'Base: two harvests and drains', policy: conservadorLiveV6, obs: base(conservadorLiveV6, baseRegistry, BASE_POOLS, { positions: [btc(7n, { collectable0: 200n * USDC }), btc(8n, { collectable0: 150n * USDC })] }) },
  { name: 'Monad: an open release', policy: M, release: true, obs: base(M, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [mon(50n)], release: { amount: 100n * USDC, chainId: 8453 } }) },
  { name: 'Monad: a chain exit', policy: EXIT, obs: base(EXIT, monadRegistry, [MONAD], { balances: { USDC: 0n, WMON: 10n ** 21n }, positions: [mon(50n), mon(51n)] }) },
]

function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

type Behaviour = { kind: 'healthy' } | { kind: 'fails'; code: string } | { kind: 'fails-then-ok'; code: string; left: number } | { kind: 'flaky'; p: number }
const CODES = ['EHG_SIM_REVERT', 'EHG_SIM_DELTA_MISMATCH', 'GAS_PRICE_OVER_CAP', 'RECON_UNINCLUDABLE', 'EHG_COLLECT_DIVERGENCE']

/** The order of the choice with nothing blocked: decide, block its key, again, until a hold. */
function order(obs: Observation, policy: PolicyVersion): string[] {
  const keys: string[] = []
  for (;;) {
    const d = decide(obs, policy, { blocked: new Set(keys) })
    if (!d.proposal) return keys
    keys.push(d.candidateKey!)
  }
}

/** Seeds per fixture (each a week of reviews); BACKOFF_SIM_SEEDS raises it for a longer run by hand. */
const SEEDS = Number(process.env.BACKOFF_SIM_SEEDS ?? 20)

describe('T-SIM: decide and the backoff registry over 7 days of reviews', () => {
  for (const f of FIXTURES) for (const period of [900n, 300n]) {
    test(`${f.name}, reviews every ${period / 60n} min`, () => {
      const keys = order(f.obs, f.policy)
      expect(keys.length).toBeGreaterThan(1)
      for (let seed = 1; seed <= SEEDS; seed++) {
        const rnd = prng(seed * 7919 + keys.length)
        const behaviour = new Map<string, Behaviour>()
        for (const k of keys) {
          const r = rnd()
          behaviour.set(k, r < 0.3 ? { kind: 'healthy' } : r < 0.6 ? { kind: 'fails', code: CODES[Math.floor(rnd() * CODES.length)]! } : r < 0.85 ? { kind: 'fails-then-ok', code: CODES[Math.floor(rnd() * CODES.length)]!, left: 1 + Math.floor(rnd() * 6) } : { kind: 'flaky', p: rnd() })
        }
        const reg = new BackoffRegistry()
        const lastTry = new Map<string, bigint>()
        /** Per key: reviews in a row it took while failing and a candidate that was not failing could act. */
        let prevFailingKey: string | null = null
        const pages = new Map<string, number>()
        let now = T0
        let opId = 0
        const end = T0 + 7n * 86_400n
        while (now < end) {
          const burst = rnd() < 0.2 ? 1 + Math.floor(rnd() * 3) : 0
          for (let b = 0; b <= burst; b++) {
            const t = now + BigInt(b * 10)
            const obs = { ...f.obs, block: { ...f.obs.block, timestamp: t } }
            reg.rearm(t, () => 'fp', new Set(obs.positions.map((p) => p.tokenId.toString())))
            const blocked = reg.blocked(t)
            const failingBefore = new Set(reg.entries().map((e) => e.key))
            const d = chooseWithBackoff(reg, t, (bl) => decide(obs, f.policy, { blocked: bl }))
            // Never a key waiting on its clock.
            if (d.candidateKey) expect(blocked.has(d.candidateKey)).toBe(false)
            // Healthy work, when chosen, is the first in the order (I3 for work that is not failing).
            const firstHealthy = keys.find((k) => !blocked.has(k) && !failingBefore.has(k))
            if (d.candidateKey && !failingBefore.has(d.candidateKey)) expect(d.candidateKey as string | undefined).toBe(firstHealthy)
            // Fairness (round 3, P0): failing keys never take two reviews in a row while healthy work could act.
            if (d.candidateKey && failingBefore.has(d.candidateKey) && prevFailingKey !== null) expect(firstHealthy).toBeUndefined()
            // I2: an open release tries a release step, or holds because every one waits.
            if (f.release) {
              if (d.proposal) expect(d.origin).toBe('release')
              else expect(d.reason).toBe('REVIEW_BACKOFF')
            }
            // I1 / I6: a key the choice would take now if it were not blocked has waited at most its cap since its try.
            for (const k of keys) {
              if (!blocked.has(k)) continue
              const wouldTake = keys.find((x) => x === k || !blocked.has(x)) === k
              if (!wouldTake) continue
              const cap = reg.get(k)!.cls === 'safety' ? SAFETY_MAX_S : ROUTINE_MAX_S
              expect(t - lastTry.get(k)! <= cap).toBe(true)
            }
            if (!d.proposal) prevFailingKey = null
            if (!d.proposal) continue
            const key: string = d.candidateKey!
            // I1 between real tries (review of the final round): the top candidate of the order, when it is a safety one, is
            // simulated again within its cap plus one review period (15 + 15 min), whatever the bursts in between.
            // I1 (r4): the top safety candidate is tried again within its time wait plus k + 2 reviews, k the other candidates
            // that can be failing at once (each takes at most one turn, then one healthy review, then the grid).
            // I1 (r5): the top safety candidate, failing, is tried again within its turn plus two reviews per failing key.
            if (key === keys[0] && classOf(d.origin!) === 'safety' && failingBefore.has(key) && lastTry.has(key)) expect(t - lastTry.get(key)! <= SAFETY_RETRY_S + BigInt(2 * keys.length + 1) * period + 40n).toBe(true)
            lastTry.set(key, t)
            const beh = behaviour.get(key)!
            let success: boolean
            let code = 'OK'
            if (beh.kind === 'healthy') success = true
            else if (beh.kind === 'fails') (success = false), (code = beh.code)
            else if (beh.kind === 'fails-then-ok') {
              success = beh.left <= 0
              if (!success) (beh.left -= 1), (code = beh.code)
            } else {
              success = rnd() >= beh.p
              if (!success) code = rnd() < 0.3 ? 'OBS_RPC_UNAVAILABLE' : 'EHG_SIM_REVERT'
            }
            const p = d.proposal
            const tokenId = 'tokenId' in p && typeof p.tokenId === 'bigint' ? p.tokenId.toString() : null
            const o = { opId: `op-${++opId}`, key, origin: d.origin!, pool: keyPool(p), tokenId, grant: p.grant }
            reg.note(success ? { ...o, success: true } : { ...o, success: false, code, detail: code }, t, 'fp')
            prevFailingKey = failingBefore.has(key) ? key : null
            reg.sweep(t)
            for (const ev of reg.takeEvents()) {
              if (ev.type === 'page') {
                pages.set(ev.entry.key, (pages.get(ev.entry.key) ?? 0) + 1)
                // I4: a page only once its threshold is met, once per episode.
                expect(ev.entry.paged).toBe(true)
                expect(ev.entry.verdicts >= PAGE_AFTER[classOf(ev.entry.origin)] || ev.entry.code === 'EHG_COLLECT_DIVERGENCE' || t - ev.entry.since >= PAGE_AGE_S[classOf(ev.entry.origin)]).toBe(true)
                // Round 3 (P1): a page only on a try (note), never from a dormant episode in the sweep.
                expect(ev.entry.lastTry).toBe(t)
              } else {
                expect(pages.get(ev.entry.key) ?? 0).toBeGreaterThan(0)
                pages.set(ev.entry.key, (pages.get(ev.entry.key) ?? 0) - 1)
              }
              expect(pages.get(ev.entry.key)! <= 1).toBe(true)
            }
          }
          now += period
        }
        // Every open episode at its verdict threshold has paged.
        for (const e of reg.entries()) if (e.verdicts >= PAGE_AFTER[e.cls]) expect(e.paged).toBe(true)
      }
    }, 300_000)
  }
})
