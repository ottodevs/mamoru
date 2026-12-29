// otto/mamoru#623: `lab:parity` on a synthetic record. The Lab itself drives an account and its reviews are written as the
// operator writes them, so all three levels agree; then the record is changed in one place, and the level it belongs to says it.
import { describe, expect, test } from 'bun:test'
import { syntheticDataset } from '../../../packages/backtest/src/fixtures.ts'
import { makeDataset, newWorld, runBacktest, type Dataset, type VaultMarkets } from '../../../packages/backtest/src/index.ts'
import { decide, type Observation } from '../../../packages/decide/src/index.ts'
import { conservadorLiveV8, ENGINE_SETTINGS_TEMPLATES, policyHash, v7EnginePolicy, withEngineSettings } from '../../../packages/policy/src/index.ts'
import { proposalKey } from '../../../packages/scenarios/driver/engine.ts'
import { replayReplacer } from '../../../apps/mamoru-operator/src/replay-log.ts'
import { merge, same, type Diff } from './compare.ts'
import { KNOWN, knownOf } from './known.ts'
import { cutSpans, harvestsReadAt, sameInput, samePath, sameState, walkedBlocks } from './levels.ts'
import { liveDataset, PRIORITY_FEE, readRecord, recordedVaults, type Review } from './record.ts'

const USDC = 1_000_000n
const T0 = 1_790_900_000
const SAFE = '0x5a7e000000000000000000000000000000000001'
const policy = withEngineSettings(v7EnginePolicy(conservadorLiveV8), { ...ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!, capUsdc: 10_000 })
const hash = policyHash(policy)
/** Fees that make a harvest every few hours, on a flat market. */
const full = syntheticDataset({ samples: 700, growth: [0n, 2n ** 128n / 9_000_000n, 2n ** 128n / 600_000_000_000n] })
const vaults: VaultMarkets = Object.fromEntries((['vault:gtUSDCp', 'vault:waBasUSDC'] as const).map((v) => [v, { prices: Array.from({ length: 60 }, (_, h) => ({ time: T0 + h * 3_600, price: 1.02 })) }]))
const FROM = 320
const every = (n: number) => new Set(Array.from({ length: Math.ceil((699 - FROM) / n) }, (_, k) => FROM + k * n))

type Line = { v: 1; at: string; chainId: number; account: string; block: string; policyHash: string; decision: Record<string, unknown>; obs: Observation }
/** An account's reviews, one every other sample. `readAt`: when its books learnt of each harvest. */
function record(readAt?: ReadonlyMap<number, number>): Line[] {
  const lines: Line[] = []
  let nonce = 0n
  const seed = { ...newWorld('USDC', 5_000n * USDC), account: SAFE as `0x${string}` }
  runBacktest(full, policy, {
    deposit: 1n, from: FROM, to: 698, vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE },
    replay: {
      seed, reviewAt: every(2), ...(readAt ? { readAt } : {}),
      onReview: (_i, obs) => {
        obs.account.nonce = nonce
        const d = decide(obs, policy)
        if (d.proposal) nonce++
        lines.push({ v: 1, at: new Date(Number(obs.block.timestamp) * 1000).toISOString(), chainId: 8453, account: 'one', block: String(obs.block.number), policyHash: hash, decision: { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null }, obs })
      },
    },
  })
  return lines
}
const text = (lines: readonly object[]) => lines.map((l) => `${JSON.stringify(l, replayReplacer)}\n`).join('')
const policies = text([{ v: 1, policyHash: hash, policy }])
/** Public reads that miss half of the reviewed blocks. */
const chain: Dataset = makeDataset(full.chainId, full.pools, full.samples.filter((_, i) => i % 4 !== 0 || i === 0))
const reviewsOf = (lines: readonly object[]) => readRecord([text(lines)], policies).reviews
function levels(reviews: Review[]) {
  const { ds, index } = liveDataset(reviews, chain)
  return { ds, index, a: () => sameInput(reviews), b: () => sameState(reviews, ds, index, vaults), c: () => samePath(reviews, ds, index, vaults) }
}
const lines = record()
const of = (kind: string) => lines.map((l, k) => [l, k] as const).filter(([l]) => String(l.decision.proposal).startsWith(kind))

describe('the record', () => {
  test('accounts are numbers in the order they come, and what is not read is counted', () => {
    const [x, y] = [lines[0]!, lines[1]!]
    const torn = JSON.stringify(x, replayReplacer).slice(0, 90)
    const r = readRecord([`${torn}${text([x])}`, text([{ ...y, account: 'two' }, { ...x, chainId: 143 }, { ...x, policyHash: '0x5a7e' }])], policies)
    expect(r).toMatchObject({ accounts: 2, unread: 1, otherChain: 1, noPolicy: 1 })
    expect(r.reviews.map((v) => v.account)).toEqual([1, 2])
  })
  test('a reviewed block nobody read again takes the recorded price, and its counters from the reads around it', () => {
    const { ds, index } = levels(reviewsOf(lines))
    for (const l of lines) {
      const s = ds.samples[index.get(Number(l.block))!]!
      const real = full.samples.find((f) => f.block === s.block)!
      s.pools.forEach((p, k) => {
        expect(p!.sqrtPriceX96).toBe(real.pools[k]!.sqrtPriceX96)
        expect(Number(real.pools[k]!.feeGrowthGlobal0X128 - p!.feeGrowthGlobal0X128)).toBeLessThanOrEqual(1)
      })
    }
  })
  test('a public read that contradicts the record is left out, and the block is read from its neighbours', () => {
    const l = lines[30]!
    const bad = full.samples.map((s) => (s.block === Number(l.block) ? { ...s, pools: s.pools.map((p) => ({ ...p!, liquidity: p!.liquidity + 1n, feeGrowthGlobal0X128: 0n })) } : s))
    const { ds, index, misread } = liveDataset(reviewsOf(lines), makeDataset(8453, full.pools, bad))
    expect(misread).toBe(1)
    const [got, real] = [ds.samples[index.get(Number(l.block))!]!, full.samples.find((s) => s.block === Number(l.block))!]
    got.pools.forEach((p, k) => {
      expect(p!.liquidity).toBe(real.pools[k]!.liquidity)
      expect(Number(real.pools[k]!.feeGrowthGlobal0X128 - p!.feeGrowthGlobal0X128)).toBeLessThanOrEqual(1)
    })
  })
  test('a day and a half hour of reads has to come before a review', () => {
    const early = { ...full, samples: full.samples.slice(200) }
    expect(liveDataset(reviewsOf(lines), makeDataset(8453, full.pools, early.samples)).outside).toBeGreaterThan(0)
  })
  test('the share price of a vault is the largest one seen in each quarter hour', () => {
    const got = recordedVaults(reviewsOf(lines), T0, T0 + 210_000)
    expect(Object.keys(got).length).toBeGreaterThan(0)
    for (const m of Object.values(got)) for (const p of m!.prices) expect(Math.abs(p.price / 1.02 - 1)).toBeLessThan(1e-6)
  })
})

describe('two observations', () => {
  test('are compared by what names an item, not by its place, and a path names the field', () => {
    const at = (pools: object[]) => ({ pools, balances: { USDC: 5n } })
    const [p, q] = [{ name: 'p', tick: 1 }, { name: 'q', tick: 2 }]
    expect(same(merge(at([p, q]), at([q, p]), () => false), at([p, q]))).toBe(true)
    const diffs: Diff[] = []
    const got = merge(at([p, q]), { ...at([{ ...q, tick: 7 }]), balances: { USDC: 6n } }, (x) => x === 'pools[].tick', diffs)
    expect(diffs.map((d) => d.path).sort()).toEqual(['balances.*', 'pools[]', 'pools[].tick'])
    expect(got).toEqual(at([p, { ...q, tick: 7 }]))
  })
  test('the longest entry of the table names a field, never one that only starts alike', () => {
    expect(knownOf('guard.pools.*.feeGrowth24h.fee0')?.path).toBe('guard.pools.*.feeGrowth24h')
    expect(knownOf('guard.pools.*')?.path).toBe('guard.pools.*')
    expect(knownOf('vaults[].assetsX')?.path).toBe('vaults')
    expect(knownOf('slotted')).toBeUndefined()
    expect(new Set(KNOWN.map((k) => k.path)).size).toBe(KNOWN.length)
  })
})

describe('the three levels', () => {
  test('agree on a record the Lab made: with vault deposits, entries and harvests in it', () => {
    for (const kind of ['vault_deposit', 'enter_mint', 'harvest']) expect(of(kind).length).toBeGreaterThan(0)
    const l = levels(reviewsOf(lines))
    expect(l.a()).toMatchObject({ ok: true, replay: { same: lines.length }, base: { 'conservador-live-v8': true } })
    const b = l.b()
    expect(b).toMatchObject({ ok: true, reviews: lines.length, unlisted: {}, all: { decisions: 0 } })
    const c = l.c()
    expect(c).toMatchObject({ ok: true, faults: 0, spans: [{ account: 1, ok: true, ops: { onlyLive: [], onlyLab: [] } }] })
    expect(c.spans[0]!.ops.live).toBeGreaterThan(4)
    expect(c.spans[0]!.parts).toBeUndefined()
  })
  test('a: a decision this build does not take', () => {
    const [x, k] = of('enter_mint')[0]!
    const a = levels(reviewsOf(lines.with(k, { ...x, decision: { ...x.decision, reason: 'DECIDE_IN_RANGE', proposal: null } }))).a()
    expect(a.ok).toBe(false)
    expect(a.replay.same).toBe(lines.length - 1)
  })
  test('b: a field the table does not list, by its name; a listed one further off than its bound', () => {
    const k = lines.findIndex((l) => l.obs.vaults?.some((v) => v.shares > 0n))
    const x = lines[k]!
    const put = (obs: object) => levels(reviewsOf(lines.with(k, { ...x, obs: { ...x.obs, ...obs } as Observation }))).b()
    expect(put({ lastRerangeAt: 1_790_900_123n })).toMatchObject({ ok: true })
    expect(put({ geometry: { odd: 1 } })).toMatchObject({ ok: false, unlisted: { geometry: 1 } })
    const v = x.obs.vaults!
    const off = (by: bigint) => put({ vaults: v.map((y) => ({ ...y, maxWithdraw: y.maxWithdraw + (y.maxWithdraw * by) / 1_000_000n })) })
    expect(off(5n).ok).toBe(true)
    expect(off(5_000n)).toMatchObject({ ok: false, unlisted: { 'vaults[].maxWithdraw': 1 } })
  })
  test('c: an operation the live account did not make, with where they part and by which field', () => {
    const [x, k] = of('harvest')[0]!
    // The operator read less than the fee there: no harvest, and the money stays in the position.
    const poor = { ...x.obs, positions: x.obs.positions.map((p) => ({ ...p, collectable0: 0n, collectable1: 0n })) }
    const d = decide(poor, policy)
    const cut = lines.slice(0, k + 1).with(k, { ...x, obs: poor, decision: { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null } })
    const next = { ...lines[k + 1]!, obs: { ...lines[k + 1]!.obs, account: x.obs.account, positions: x.obs.positions, balances: x.obs.balances, ...(x.obs.savings ? { savings: x.obs.savings } : {}) } }
    const { ok, spans } = levels(reviewsOf([...cut, next as Line])).c()
    expect(ok).toBe(false)
    expect(spans[0]).toMatchObject({ ok: false, ops: { onlyLive: [], onlyLab: [{ kind: 'harvest' }] }, parts: { review: k, at: x.at } })
    expect(spans[0]!.parts!.by.every((p) => p.startsWith('positions[].collectable'))).toBe(true)
    expect(spans[0]!.fault).toBeUndefined()
  })
  test('c: money that moved by nobody\'s operation cuts the span, a deposit does not, one that did not land is not made', () => {
    const quiet = lines.findIndex((l, k) => k > 60 && !l.decision.proposal && !lines[k - 1]!.decision.proposal)
    const from = (n: number, change: (o: Observation) => object) => lines.map((l, k) => (k < n ? l : { ...l, obs: { ...l.obs, ...change(l.obs) } as Observation }))
    const { index } = levels(reviewsOf(lines))
    const less = cutSpans(reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! - 1n } }))), index)
    expect(less.map((c) => [c.start, c.end])).toEqual([['the record starts', 'money moved without an operation'], ['money moved without an operation', 'the record ends']])
    const more = cutSpans(reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! + 70n * USDC } }))), index)
    expect(more).toMatchObject([{ topUps: [{ amount: 70n * USDC }] }])
    const lost = lines.with(quiet, { ...lines[quiet]!, decision: { ...lines[quiet]!.decision, proposal: 'harvest|pool:WETH/USDC/3000' } })
    expect(cutSpans(reviewsOf(lost), index)[0]!.refuse).toEqual([index.get(Number(lost[quiet]!.block))!])
    expect(walkedBlocks(reviewsOf(lines), index)).toEqual(lines.map((l) => Number(l.block)))
  })
})

describe('a harvest the operator learnt of later (otto/mamoru#626)', () => {
  const at = (l: Line) => full.samples.findIndex((s) => s.block === Number(l.block))
  const delay = new Map(of('harvest').map(([l]) => [at(l), at(l) + 12]))
  const late = record(delay)

  test('the record says when its books had it', () => {
    const reviews = reviewsOf(late)
    const { index, ds } = levels(reviews)
    const [cut] = cutSpans(reviews, index)
    const got = harvestsReadAt(cut!, index)
    const first = late.find((l) => String(l.decision.proposal).startsWith('harvest'))!
    expect(ds.samples[got.get(index.get(Number(first.block))!)!]!.time - Number(first.obs.block.timestamp)).toBe(12 * 300)
  })
  test('the span fails, and is put down to the fault when that delay alone explains it', () => {
    const c = levels(reviewsOf(late)).c()
    const [s] = c.spans
    expect(s).toMatchObject({ ok: false, fault: 'otto/mamoru#626', delayed: { ok: true } })
    expect(s!.parts!.by.some((p) => p.startsWith('harvested') || p.startsWith('savings'))).toBe(true)
    expect(c).toMatchObject({ ok: false, faults: 1 })
  })
})
