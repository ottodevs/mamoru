// otto/mamoru#623: `lab:parity` on a synthetic record. The Lab itself drives an account and its reviews are written as the
// operator writes them, so all three levels agree; then the record is changed in one place, and the level it belongs to says it.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syntheticDataset } from '../../../packages/backtest/src/fixtures.ts'
import { encodeDataset, LIVE_POLICIES, makeDataset, newWorld, runBacktest, type Dataset, type VaultMarkets } from '../../../packages/backtest/src/index.ts'
import { chargedOf } from '../../../packages/backtest/src/world.ts'
import { decide, type Observation } from '../../../packages/decide/src/index.ts'
import { ENGINE_SETTINGS_TEMPLATES, policyHash, withEngineSettings, type PolicyVersion } from '../../../packages/policy/src/index.ts'
import { proposalKey } from '../../../packages/scenarios/driver/engine.ts'
import { replayReplacer } from '../../../apps/mamoru-operator/src/replay-log.ts'
import { merge, same, type Diff } from './compare.ts'
import { parity, passed, report } from '../parity.ts'
import { far, KNOWN, knownOf, type Known } from './known.ts'
import { coverage, cutSpans, harvestsReadAt, sameInput, samePath, samePolicy, sameState, walkedBlocks } from './levels.ts'
import { movedBetween, offBy, proposalsOff, within } from './ops.ts'
import { checkNew, writeNew } from './out.ts'
import { liveDataset, PRIORITY_FEE, readLandings, readLogs, readRecord, recordedVaults, withTicks, worldOf, type Review } from './record.ts'

// Each of these runs a whole record.
setDefaultTimeout(60_000)

const USDC = 1_000_000n
const T0 = 1_790_900_000
const SAFE = '0x5a7e000000000000000000000000000000000001'
const v8 = LIVE_POLICIES['conservador-live-v8']!
const settings = { ...ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!, capUsdc: 10_000 }
const live = withEngineSettings(v8, settings)
const policy = live
const hash = policyHash(policy)
/** Fees that make a harvest every few hours, on a flat market. */
const full = syntheticDataset({ samples: 700, growth: [0n, 2n ** 128n / 9_000_000n, 2n ** 128n / 600_000_000_000n] })
const vaults: VaultMarkets = Object.fromEntries((['vault:gtUSDCp', 'vault:waBasUSDC'] as const).map((v) => [v, { prices: Array.from({ length: 60 }, (_, h) => ({ time: T0 + h * 3_600, price: 1.02 })) }]))
const FROM = 320
const every = (n: number) => new Set(Array.from({ length: Math.ceil((699 - FROM) / n) }, (_, k) => FROM + k * n))

type Line = { v: 1; at: string; chainId: number; account: string; block: string; policyHash: string; decision: Record<string, unknown>; obs: Observation }
/** An account's reviews, one every other sample. `readAt`: when its books learnt of each harvest. `landAt`: on what state each executed. */
function record(readAt?: ReadonlyMap<number, number>, landAt?: ReadonlyMap<number, number>, policy: PolicyVersion = live): Line[] {
  const lines: Line[] = []
  let nonce = 0n
  const seed = { ...newWorld('USDC', 5_000n * USDC), account: SAFE as `0x${string}` }
  runBacktest(full, policy, {
    deposit: 1n, from: FROM, to: 698, vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE },
    replay: {
      seed, reviewAt: every(2), ...(readAt ? { readAt } : {}), ...(landAt ? { landAt } : {}),
      onReview: (_i, obs) => {
        obs.account.nonce = nonce
        const d = decide(obs, policy)
        if (d.proposal) nonce++
        lines.push({ v: 1, at: new Date(Number(obs.block.timestamp) * 1000).toISOString(), chainId: 8453, account: 'one', block: String(obs.block.number), policyHash: policyHash(policy), decision: { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null }, obs })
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
  return { ds, index, a: () => sameInput(reviews), b: (known = KNOWN) => sameState(reviews, ds, index, vaults, known), c: () => samePath(reviews, ds, index, vaults) }
}
/** The line with another input, and the decision this build takes on it. */
const reviewed = (l: Line, obs: object): Line => {
  const o = { ...l.obs, ...obs } as Observation
  const d = decide(o, policy)
  return { ...l, obs: o, decision: { kind: d.kind, reason: d.reason, code: d.code, premiseHash: d.premiseHash, proposal: d.proposal ? proposalKey(d.proposal) : null } }
}
const lines = record()
const of = (kind: string) => lines.map((l, k) => [l, k] as const).filter(([l]) => String(l.decision.proposal).startsWith(kind))

describe('the record', () => {
  test('accounts are numbers in the order they come, and what is not read is counted', () => {
    const [x, y] = [lines[0]!, lines[1]!]
    const torn = JSON.stringify(x, replayReplacer).slice(0, 90)
    const r = readRecord([`${torn}${text([x])}`, text([{ ...y, account: 'two' }, { ...x, chainId: 143 }, { ...x, policyHash: '0x5a7e' }])], policies)
    expect(r).toMatchObject({ accounts: 2, unread: [x.at], otherChain: 1, noPolicy: 1, twice: 0 })
    expect(r.reviews.map((v) => v.account)).toEqual([1, 2])
  })
  test('a review that comes twice is counted and read once; another account at the same block is no copy', () => {
    const [x, y] = [lines[0]!, lines[1]!]
    expect(readRecord([text([x, y]), text([x, { ...x, account: 'two' }])], policies)).toMatchObject({ twice: 1, accounts: 2, reviews: { length: 3 } })
  })
  test('a file that is not there is an empty one; one that cannot be read stops the check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'record-'))
    try {
      expect(() => readLogs(dir)).toThrow('no replay log')
      writeFileSync(join(dir, 'replay.log'), text(lines.slice(0, 2)))
      expect(readLogs(dir).texts).toEqual(['', text(lines.slice(0, 2))])
      mkdirSync(join(dir, 'replay.1.log'))
      expect(() => readLogs(dir)).toThrow('EISDIR')
      mkdirSync(join(dir, 'accounts.json'))
      expect(() => readLandings(dir, reviewsOf(lines))).toThrow('EISDIR')
    } finally {
      rmSync(dir, { recursive: true })
    }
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
  test('the counters of the ticks go on the block that was read, and never on one whose own counter is estimated', () => {
    const pool = full.pools[0]!
    const [head, two] = [{ format: 'mamoru-ticks-v1', ticks: [{ pool, tick: -10 }, { pool, tick: 10 }, { pool, tick: 20 }] }, chain.samples.slice(330, 332)]
    const line = (s: (typeof two)[number], more: object = {}) => ({ block: s.block, hash: s.hash, ticks: [['1', '7', '8', '1'], ['0', '0', '0', '0'], null], ...more })
    // The block after them was reviewed and nobody read it: there is a line for it all the same.
    const lost = full.samples.find((s) => s.block > two[1]!.block && !chain.samples.some((c) => c.block === s.block))!
    const { ds, read } = withTicks(chain, text([head, ...two.map((s) => line(s)), line(lost)]))
    expect(read).toBe(2)
    const live = liveDataset(reviewsOf(lines), ds)
    // One the pool had not initialized, and one not read, are not counters.
    for (const s of two) expect(live.ds.samples[live.index.get(s.block)!]!.pools.map((p) => p!.outside)).toEqual(full.pools.map((p): Record<number, readonly [bigint, bigint]> => (p === pool ? { [-10]: [7n, 8n] } : {})))
    expect(live.ds.samples[live.index.get(lost.block)!]!.pools[0]!.outside).toBeUndefined()
    expect(live.estimated).toBe(lines.filter((l) => !chain.samples.some((s) => s.block === Number(l.block))).length)
    expect(live.estimated).toBeGreaterThan(0)
    expect(() => withTicks(chain, text([head, line(two[0]!, { hash: '0x00' })]))).toThrow('has another hash')
    expect(() => withTicks(chain, text([{ ...head, format: 'other' }]))).toThrow('unknown format')
  })
  test('a day and a half hour of reads has to come before a review', () => {
    // Of the first block there is a read, with not enough before it: that makes it no reviewed block of the dataset.
    const early = full.samples.slice(200)
    const reviews = reviewsOf(lines)
    const { ds, index, outside } = liveDataset(reviews, makeDataset(8453, full.pools, early))
    expect(outside).toBeGreaterThan(0)
    expect(ds.samples.some((x) => x.block === reviews[0]!.block)).toBe(true)
    expect(reviews.filter((x) => !index.has(x.block))).toHaveLength(outside)
    const b = sameState(reviews, ds, index, vaults)
    expect(b).toMatchObject({ ok: true, reviews: lines.length - outside, coverage: { ok: true, accounts: [{ account: 1, read: lines.length, compared: lines.length - outside, left: { 'outside the dataset': outside } }] } })
    expect(samePath(reviews, ds, index, vaults).coverage).toMatchObject({ ok: true, accounts: [{ read: lines.length, left: { 'outside the dataset': outside } }] })
  })
  test('the share price of a vault is the largest one seen in each quarter hour', () => {
    const got = recordedVaults(reviewsOf(lines), T0, T0 + 210_000)
    expect(Object.keys(got).length).toBeGreaterThan(0)
    for (const m of Object.values(got)) for (const p of m!.prices) expect(Math.abs(p.price / 1.02 - 1)).toBeLessThan(1e-6)
  })
  test('its limits are the ones each review read, from that review on', () => {
    const [x, y, z] = lines.filter((l) => l.obs.vaults?.some((v) => v.shares > 0n)) as [Line, Line, Line]
    const at = (l: Line, maxDeposit: bigint, pays?: bigint) => ({ ...l, obs: { ...l.obs, vaults: l.obs.vaults!.map((v) => ({ ...v, maxDeposit, ...(pays === undefined ? {} : { maxWithdraw: pays }) })) } })
    const got = recordedVaults(reviewsOf([at(x, 9n), at(y, 9n), at(z, 4n, 3n)]), T0, T0 + 210_000)
    const whole = 2n ** 128n
    const held = x.obs.vaults!.find((v) => v.shares > 0n && z.obs.vaults!.find((w) => w.name === v.name)!.assets > 3n)!.name
    expect(got[held]!.limits).toEqual([{ time: Number(x.obs.block.timestamp), maxDeposit: 9n, liquidity: whole }, { time: Number(z.obs.block.timestamp), maxDeposit: 4n, liquidity: 3n }])
  })
})

describe('two observations', () => {
  test('are compared by what names an item, not by its place, and a path names the field', () => {
    const at = (pools: object[]) => ({ pools, balances: { USDC: 5n } })
    const [p, q] = [{ name: 'p', tick: 1 }, { name: 'q', tick: 2 }]
    expect(same(merge(at([p, q]), at([q, p]), () => false), at([p, q]))).toBe(true)
    const diffs: Diff[] = []
    const got = merge(at([p, q]), { ...at([{ ...q, tick: 7 }]), balances: { USDC: 6n } }, (x) => x.path === 'pools[].tick', diffs)
    expect(diffs.map((d) => [d.path, d.name]).sort()).toEqual([['balances.*', 'USDC'], ['pools[]', 'p'], ['pools[].tick', 'q']])
    expect(got).toEqual(at([p, { ...q, tick: 7 }]))
  })
  test('an item that is named twice is a difference nothing can take', () => {
    const p = { name: 'p', tick: 1 }
    for (const [live, lab] of [[{ pools: [p, { ...p, tick: 2 }] }, { pools: [p] }], [{ pools: [p] }, { pools: [p, p] }], [{ slot: 1, pools: [p, p] }, { slot: 2, pools: [p, p] }]]) {
      const diffs: Diff[] = []
      expect(merge(live, lab, (d) => d.path !== 'slot', diffs)).toEqual(live)
      expect(diffs.map((d) => d.path).filter((x) => x !== 'slot')).toEqual(['pools[] named twice'])
      expect(knownOf(diffs.at(-1)!, reviewsOf(lines)[0]!)).toBeUndefined()
    }
  })
})

describe('the table of known differences', () => {
  const [r] = reviewsOf(lines) as [Review]
  const is = (path: string, live: unknown, lab: unknown, name?: string, on: Review = r) => knownOf({ path, live, lab, ...(name ? { name } : {}) }, on) !== undefined
  test('names whole fields, once: not what is under one, nor one that starts alike', () => {
    const paths = KNOWN.flatMap((k) => k.paths)
    expect(new Set(paths).size).toBe(paths.length)
    expect(is('guard.pools.*.feeGrowth24h.seconds', 5n, 6n)).toBe(true)
    for (const path of ['guard.pools.*.feeGrowth24h.odd', 'guard.pools.*.odd', 'vaults[].assetsX', 'vaults[].odd', 'poolStats.odd', 'hold.odd', 'slotted', 'sessions[].odd', 'recentReranges[].merge']) expect(is(path, 5n, 6n)).toBe(false)
  })
  test('a field only one side has is covered only where the entry says which, and what', () => {
    expect([is('poolStats', {}, undefined), is('poolStats', undefined, {}), is('poolStats', {}, { x: 1 })]).toEqual([true, false, false])
    expect([is('vaults[].assets', undefined, 5n), is('vaults[].assets', 5n, undefined), is('vaults[]', undefined, {}), is('vaults[]', {}, undefined)]).toEqual([false, false, false, false])
    expect([is('recentReranges[].block', 5n, undefined), is('recentReranges[].block', undefined, 5n), is('recentReranges[]', {}, undefined)]).toEqual([true, false, false])
    // Of the pools of its guard, only one the policy does not name, and only in the Lab.
    const mine = policy.buckets.flatMap((b) => b.pools)[0]!
    expect([is('guard.pools.*', undefined, {}, 'pool:other'), is('guard.pools.*', undefined, {}, mine), is('guard.pools.*', {}, undefined, 'pool:other')]).toEqual([true, false, false])
    // The whole list, for a policy without vaults and an account without shares.
    const none = { ...r, policy: { ...policy, buckets: policy.buckets.map(({ vaults: _, ...b }) => b) } } as Review
    const held = { ...none, obs: { ...r.obs, vaults: r.obs.vaults!.map((v) => ({ ...v, shares: 1n })) } }
    expect([is('vaults', [], undefined, undefined, none), is('vaults', undefined, [], undefined, none), is('vaults', [], undefined), is('vaults', [], undefined, undefined, held)]).toEqual([true, false, false, false])
    expect([is('sessions[].usesLeft', 5n, undefined), is('sessions[].usesLeft', undefined, 5n), is('sessions[].usesLeft', 5n, 6n)]).toEqual([true, false, false])
    const grant = r.obs.sessions[0]!.grant
    expect([is('sessions[]', undefined, {}, grant), is('sessions[]', undefined, {}, 'other'), is('sessions[]', {}, undefined, grant)]).toEqual([true, false, false])
    expect([is('positions[].managed', false, true), is('positions[].managed', true, false)]).toEqual([true, false])
    expect([is('deposits', [{}], []), is('deposits', [], [{}]), is('deposits', [{}, {}], [{}])]).toEqual([true, false, false])
    expect([is('slot', { op: 1 }, null), is('slot', null, { op: 1 }), is('slot', { op: 1 }, { op: 2 })]).toEqual([true, false, false])
  })
  test('the held layer only while its purchase has not opened, as otto/mamoru#624 left it', () => {
    const on = (hold: unknown) => ({ ...r, obs: { ...r.obs, hold } }) as unknown as Review
    const shut = { left: { window: 0n, total: 0n }, due: null }
    expect([is('hold.due', null, 5n, undefined, on(shut)), is('hold.left.window', 0n, 5n, undefined, on(shut)), is('hold.reserve', undefined, true, undefined, on(shut))]).toEqual([true, true, true])
    for (const open of [{ ...shut, due: 0n }, { ...shut, due: 7n }, { left: { window: 1n, total: 0n }, due: null }]) expect([is('hold.due', open.due, 5n, undefined, on(open)), is('hold.left.window', open.left.window, 5n, undefined, on(open))]).toEqual([false, false])
    // Not seen at all by the operator: only when the Lab does not open it either, and for a policy that has it.
    const held = { ...r, policy: { ...policy, hold: { token: 'cbBTC', pool: 'pool:USDC/cbBTC/500', shareBps: 3_000 } } } as unknown as Review
    expect([is('hold', undefined, shut, undefined, held), is('hold', undefined, { ...shut, due: 5n }, undefined, held), is('hold', undefined, shut), is('hold', shut, undefined, undefined, held)]).toEqual([true, false, false, false])
  })
  test('a bound is in parts per million of the recorded number, and of a zero only a zero is near', () => {
    const k: Known = { paths: ['x'], why: '', withinPpm: 10n }
    const at = (live: unknown, lab: unknown) => far({ path: 'x', live, lab }, k)
    expect([at(1_000_000n, 1_000_010n), at(1_000_000n, 1_000_011n), at(1_000_000n, 999_990n), at(1_000_000n, 999_989n), at(0n, 0n), at(0n, 1n), at(5n, undefined), at('5', '5')]).toEqual([false, true, false, true, false, true, true, true])
    expect(far({ path: 'x', live: 1n, lab: 9n }, { paths: ['x'], why: '' })).toBe(false)
  })
})

describe('the same operation', () => {
  test('is within a number of bps of the live one, with nothing rounded', () => {
    expect([within(10_000n, 10_050n, 50), within(10_000n, 10_051n, 50), within(-10_000n, -9_950n, 50), within(-10_000n, -9_949n, 50), within(0n, 0n, 50), within(0n, 1n, 50), within(5n, -5n, 50)]).toEqual([true, false, true, false, true, false, false])
    // A quotient would give 10 bps here.
    expect(within(3_000_000n, 3_003_001n, 10)).toBe(false)
  })
  test('is told by what each side of it moved: tokens and their direction, the shares of a vault, the range and its liquidity', () => {
    const o = (balances: Record<string, bigint>, more: object = {}) => ({ balances, positions: [], vaults: [], ...more }) as unknown as Observation
    const p = (tickLower: number, liquidity: bigint) => ({ tokenId: 9n, pool: 'p', tickLower, tickUpper: 20, liquidity })
    const none = { token: 'USDC', amount: 0n }
    expect(movedBetween(o({ USDC: 100n }), o({ USDC: 70n, WETH: 3n }), none)).toEqual({ USDC: -30n, WETH: 3n })
    // What the owner put in meanwhile is not of the operation.
    expect(movedBetween(o({ USDC: 100n }), o({ USDC: 170n, WETH: 3n }), { token: 'USDC', amount: 100n })).toEqual({ USDC: -30n, WETH: 3n })
    expect(movedBetween(o({}, { positions: [p(10, 5n)] }), o({}, { positions: [p(10, 8n)], vaults: [{ name: 'v', shares: 4n }] }), none)).toEqual({ 'p [10, 20)': 3n, v: 4n })
    expect(offBy({ USDC: -10_000n, WETH: 3_000n }, { USDC: -10_050n, WETH: 2_999n }, 50)).toEqual({})
    expect(offBy({ USDC: -10_000n, WETH: 7n }, { USDC: -10_100n, cbBTC: 9n }, 50)).toEqual({ USDC: '-100 bps', WETH: 'not in the Lab', cbBTC: 'only in the Lab' })
    // One unit is what rounding makes of a small amount.
    expect([offBy({ USDC: 7n }, { USDC: 8n }, 50), offBy({ USDC: 7n }, { USDC: 9n }, 50)]).toEqual([{}, { USDC: '2857.14 bps' }])
  })
  test('two proposals are the same with the same tokens, ticks and position, and amounts as near', () => {
    const [, k] = of('enter_mint')[0]!
    const o = lines[k]!.obs, p = decide(o, policy).proposal as Extract<NonNullable<ReturnType<typeof decide>['proposal']>, { kind: 'enter_mint' }>
    const off = (more: object) => proposalsOff({ p, o }, { p: { ...p, ...more } as typeof p, o }, 50)
    expect([off({}), off({ why: 'other', grant: 'manage:2' }), off({ amount0Desired: p.amount0Desired + p.amount0Desired / 1_000n })]).toEqual([{}, {}, {}])
    expect(off({ tickLower: p.tickLower - 60 })).toEqual({ tickLower: 'another' })
    expect(off({ pool: 'pool:other' })).toEqual({ pool: 'another' })
    expect(Object.keys(off({ amount0Desired: p.amount0Desired * 2n }))).toEqual(['amount0Desired'])
    expect(proposalsOff({ p, o }, { p: null, o }, 50)).toEqual({ proposal: 'none in the Lab' })
    // A position by its range: each side has numbers of its own.
    const [, h] = of('harvest')[0]!
    const at = lines[h]!.obs, q = decide(at, policy).proposal!
    const other = { ...at, positions: at.positions.map((x) => ({ ...x, tokenId: x.tokenId + 90n })) } as Observation
    const moved = { ...other, positions: other.positions.map((x) => ({ ...x, tickUpper: x.tickUpper + 60 })) } as Observation
    const r = { ...q, tokenId: (q as { tokenId: bigint }).tokenId + 90n } as typeof q
    expect([proposalsOff({ p: q, o: at }, { p: r, o: other }, 50), proposalsOff({ p: q, o: at }, { p: r, o: moved }, 50)]).toEqual([{}, { position: 'another' }])
    const sells = (token: string, amount: bigint) => ({ p: { ...q, convert: { token, amount } } as unknown as typeof q, o: at })
    expect([sells('WETH', 1_004n), sells('WETH', 2_000n), sells('cbBTC', 1_000n)].map((x) => proposalsOff(sells('WETH', 1_000n), x, 50))).toEqual([{}, { convert: '10000 bps' }, { convert: 'another' }])
  })
})

describe('the three levels', () => {
  test('agree on a record the Lab made: with vault deposits, entries and harvests in it', () => {
    for (const kind of ['vault_deposit', 'enter_mint', 'harvest']) expect(of(kind).length).toBeGreaterThan(0)
    const l = levels(reviewsOf(lines))
    expect(l.a()).toMatchObject({ ok: true, whole: lines.length, replay: { same: lines.length }, base: { 'conservador-live-v8': true }, coverage: { ok: true, accounts: [{ account: 1, read: lines.length, compared: lines.length, left: {} }] } })
    const b = l.b()
    const none = { decisions: 0, amounts: 0 }
    expect(b).toMatchObject({ ok: true, reviews: lines.length, unlisted: {}, all: none, free: none, rest: none })
    const c = l.c()
    expect(c).toMatchObject({ ok: true, spans: [{ account: 1, ok: true, ops: { onlyLive: [], onlyLab: [], other: [] } }], coverage: { ok: true } })
    const { ops, gainBps } = c.spans[0]!
    expect(ops.live).toBeGreaterThan(4)
    expect([ops.lab, ops.sameReview, ops.same]).toEqual([ops.live, ops.live, ops.live])
    expect(gainBps.lab).toBe(gainBps.live)
    expect(c.spans[0]!.parts).toBeUndefined()
  })
  test('a: a decision this build does not take', () => {
    const [x, k] = of('enter_mint')[0]!
    const a = levels(reviewsOf(lines.with(k, { ...x, decision: { ...x.decision, reason: 'DECIDE_IN_RANGE', proposal: null } }))).a()
    expect(a.ok).toBe(false)
    expect(a.replay.same).toBe(lines.length - 1)
  })
  test('a: the same kind and pool with another amount is another decision', () => {
    const [x, k] = of('enter_mint')[0]!
    const a = levels(reviewsOf(lines.with(k, { ...x, decision: { ...x.decision, premiseHash: `0x${'5a'.repeat(32)}` } }))).a()
    expect(a).toMatchObject({ ok: false, whole: lines.length - 1, replay: { same: lines.length } })
  })
  test('a: the Lab\'s own policy is the recorded one in every number, and in the version of its contract, 4 too', () => {
    const on = (p: PolicyVersion, contractVersion: 3 | 4): PolicyVersion => ({ ...p, actionPolicy: { address: SAFE, bandTicksByPool: { 'pool:WETH/USDC/3000': 100 }, contractVersion } })
    const wider = { ...v8, range: { ...v8.range, cooldownSeconds: v8.range.cooldownSeconds + 1 } }
    // The settings of the engine, the address of the contract and its limits are not of the policy that is run.
    expect(samePolicy(on(policy, 3), v8)).toBe(true)
    for (const version of [3, 4] as const) {
      expect(samePolicy(on(policy, version), on(v8, version))).toBe(true)
      expect(samePolicy(on(policy, version), on(wider, version))).toBe(false)
    }
    expect(samePolicy(on(v8, 4), v8)).toBe(false)
    expect(samePolicy({ ...v8, actionPolicy: undefined }, v8)).toBe(false)
    const of4 = readRecord([text(lines)], text([{ v: 1, policyHash: hash, policy: on(wider, 4) }])).reviews
    expect(sameInput(of4)).toMatchObject({ ok: false, base: { 'conservador-live-v8': false } })
  })
  test('a: decisions made with another policy under that id are taken, and the policy is not the Lab\'s own, whatever comes after', () => {
    const other = withEngineSettings({ ...v8, range: { ...v8.range, cooldownSeconds: v8.range.cooldownSeconds + 1 } }, settings)
    const reviews = readRecord([text(record(undefined, undefined, other)), text(lines.map((l) => ({ ...l, account: 'two' })))], text([other, live].map((p) => ({ v: 1, policyHash: policyHash(p), policy: p })))).reviews
    expect(sameInput(reviews)).toMatchObject({ ok: false, whole: reviews.length, replay: { verdict: 'agree' }, base: { 'conservador-live-v8': false }, coverage: { ok: true } })
  })
  test('each review that was read is compared or left out: never both, nor neither, and none is no pass', () => {
    const [x, y] = reviewsOf(lines) as [Review, Review]
    const of = (compared: Review[], left: Review[]) => coverage([x, y], new Set(compared), new Map(left.map((r) => [r, 'why'])))
    expect(of([x], [y])).toEqual({ ok: true, accounts: [{ account: 1, read: 2, compared: 1, left: { why: 1 } }] })
    expect([of([x, y], []), of([x], []), of([x, y], [y]), coverage([], new Set(), new Map())].map((c) => c.ok)).toEqual([true, false, false, false])
    const { ds } = levels(reviewsOf(lines))
    expect(sameState(reviewsOf(lines), ds, new Map(), vaults)).toMatchObject({ ok: false, reviews: 0, coverage: { ok: true } })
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
  test('b: a difference with a cost changes no more decisions than its entry says, and one without a cost none', () => {
    // Another account enters the same pool: the operator waits, the Lab does not know.
    const [x, k] = of('enter_mint')[0]!
    const pool = String(x.decision.proposal).split('|')[1]!
    const cut = levels(reviewsOf(lines.with(k, reviewed(x, { peerEntering: [pool] }))))
    const other = (more: object) => KNOWN.map((e) => (e.paths.includes('peerEntering') ? ({ ...e, ...more } as Known) : e))
    expect(cut.b()).toMatchObject({ ok: true, all: { decisions: 1 }, free: { decisions: 0 }, rest: { decisions: 0 } })
    expect(cut.b().fields.find((f) => f.paths.includes('peerEntering'))).toMatchObject({ ok: true, reviews: 1, accounts: 1, decisions: 1, amounts: 0, ticket: 'otto/mamoru#628' })
    expect(cut.b(other({ atMost: { decisions: 0, amounts: 0 } })).ok).toBe(false)
    expect(cut.b(other({ cost: undefined, atMost: undefined }))).toMatchObject({ ok: false, free: { decisions: 1 }, rest: { decisions: 1 }, unlisted: {} })
  })
  test('b: two free fields that change nothing on their own can together', () => {
    const [x, k] = of('enter_mint')[0]!
    // The room of a pool is that of the smaller of its two liquidities: with only one of them back, nothing moves.
    const live = reviewed(x, { pools: x.obs.pools.map((p) => ({ ...p, liquidity: p.liquidity / 1_000_000n, twapLiquidity: p.liquidity / 1_000_000n })) })
    const { ds, index } = levels(reviewsOf(lines))
    const b = sameState(reviewsOf(lines.with(k, live)), ds, index, vaults, [...KNOWN, { paths: ['pools[].liquidity'], why: 'for this test' }])
    expect(b.fields.filter((f) => f.paths.some((p) => p.startsWith('pools[]'))).map((f) => f.decisions + f.amounts)).toEqual([0, 0])
    expect(b).toMatchObject({ ok: false, free: { decisions: 0, amounts: 1 }, unlisted: {} })
  })
  test('b: what the free fields change is seen where one with a cost hides it, and the other way round', () => {
    const [x, k] = of('enter_mint')[0]!
    const small = { pools: x.obs.pools.map((p) => ({ ...p, liquidity: p.liquidity / 1_000_000n, twapLiquidity: p.liquidity / 1_000_000n })) }
    const { ds, index } = levels(reviewsOf(lines))
    const table = (path: string): Known[] => [...KNOWN, { paths: ['pools[].liquidity'], why: 'for this test' }, { paths: [path], why: 'for this test', cost: 'of this test', atMost: { decisions: 1, amounts: 0 } }]
    // The Lab reads a mean price far off, and enters nothing.
    const off = { ...ds, samples: ds.samples.with(index.get(Number(x.block))!, { ...ds.samples[index.get(Number(x.block))!]!, pools: ds.samples[index.get(Number(x.block))!]!.pools.map((p) => p && { ...p, twap: { tick: p.tick + 5_000, seconds: policy.execution.twapWindowSeconds } }) }) }
    expect(sameState(reviewsOf(lines.with(k, reviewed(x, small))), off, index, vaults, table('pools[].twapTick'))).toMatchObject({ ok: false, free: { decisions: 0, amounts: 1 }, rest: { decisions: 0, amounts: 0 }, unlisted: {} })
    // The operator was paused.
    expect(sameState(reviewsOf(lines.with(k, reviewed(x, { ...small, intents: { ...x.obs.intents, paused: true } }))), ds, index, vaults, table('intents.paused'))).toMatchObject({ ok: false, free: { decisions: 0, amounts: 0 }, rest: { decisions: 0, amounts: 1 }, unlisted: {} })
  })
  test('b: what no entry covers shows in the decisions as well', () => {
    const [x, k] = of('harvest')[0]!
    const b = levels(reviewsOf(lines.with(k, reviewed(x, { positions: x.obs.positions.map((p) => ({ ...p, managed: undefined, outOfRangeSince: 5n })) })))).b()
    expect(b.ok).toBe(false)
    expect(Object.keys(b.unlisted).sort()).toEqual(['positions[].managed', 'positions[].outOfRangeSince'])
  })
  test('c: a span that passes does not make up for one that does not, whatever that is put down to', () => {
    const [x, k] = of('enter_mint')[0]!
    // The second account waited there for others, in every pool, and its record ends at the next review.
    const second = [...lines.slice(0, k).map((l) => ({ ...l, account: 'two' })), { ...reviewed(x, { peerEntering: policy.buckets.flatMap((b) => b.pools) }), account: 'two' }, { ...lines[k + 1]!, account: 'two', obs: { ...lines[k + 1]!.obs, account: x.obs.account, positions: x.obs.positions, balances: x.obs.balances, vaults: x.obs.vaults } as Observation }]
    const c = levels(reviewsOf([...lines, ...second])).c()
    expect(c.spans).toMatchObject([{ account: 1, ok: true }, { account: 2, ok: false, ticket: 'otto/mamoru#628', ops: { onlyLab: [{ kind: 'enter_mint' }] }, parts: { by: ['peerEntering'] } }])
    expect(c.ok).toBe(false)
    expect(levels([]).c().ok).toBe(false)
    // One review alone makes no span, and says so.
    expect(levels(reviewsOf(lines.slice(0, 1))).c()).toMatchObject({ ok: false, spans: [], coverage: { ok: true, accounts: [{ read: 1, compared: 0 }] } })
  })
  test('c: the same kind and pool with another amount is not the same operation', () => {
    const [x, k] = of('vault_deposit')[0]!
    const vault = String(x.decision.proposal).split('|')[1]!
    // The live account ended with a tenth fewer shares, and that money still on it.
    const y = lines[k + 1]!
    const v = y.obs.vaults!.find((z) => z.name === vault)!
    const less = { ...y, obs: { ...y.obs, balances: { ...y.obs.balances, USDC: y.obs.balances.USDC! + v.assets / 10n }, vaults: y.obs.vaults!.map((z) => (z.name === vault ? { ...z, shares: z.shares - z.shares / 10n, assets: z.assets - z.assets / 10n } : z)) } as Observation }
    const [s] = levels(reviewsOf([...lines.slice(0, k + 1), less])).c().spans
    expect(s).toMatchObject({ ok: false, diffBps: 0, ops: { onlyLive: [], onlyLab: [], sameOrder: true, other: [{ kind: 'vault_deposit', pool: vault, off: { [vault]: expect.stringMatching(/^1111\.\d+ bps$/) } }] } })
    expect(s!.ops.sameReview - s!.ops.same).toBe(1)
    expect(s!.parts!.review).toBe(k)
    // A thousand times as much from the owner in between says nothing of it.
    const paid = 5_000_000n * USDC
    const rich = { ...less, obs: { ...less.obs, balances: { ...less.obs.balances, USDC: less.obs.balances.USDC! + paid }, deposits: [{ token: 'USDC', amount: paid, block: BigInt(y.block), txHash: `0x${'5a'.repeat(32)}`, logIndex: 0, safe: false }] } as unknown as Observation }
    const reviews = reviewsOf([...lines.slice(0, k + 1), rich])
    const { ds, index } = levels(reviews)
    const [t] = samePath(reviews, ds, index, vaults, KNOWN, new Map([[1, new Map([[Number(x.block), Number(x.block) + 1]])]])).spans
    expect(t).toMatchObject({ deposits: 1, ops: { other: [{ kind: 'vault_deposit', off: { USDC: expect.any(String), [vault]: expect.any(String) } }] } })
  })
  test('c: the same operations with another end is no pass: within 10 bps of the live value, both ways', () => {
    const [, k] = of('enter_mint')[0]!
    const y = lines[k + 4]!
    const usdc = y.obs.balances.USDC! + y.obs.vaults!.reduce((n, v) => n + v.assets, 0n)
    // Owed to a position at the end: no holding moved, so nobody made an operation.
    const end = (bps: bigint) => levels(reviewsOf([...lines.slice(0, k + 4), { ...y, obs: { ...y.obs, positions: y.obs.positions.map((p) => (p.pool === 'pool:WETH/USDC/3000' || p.pool === 'pool:USDC/cbBTC/500' ? { ...p, [p.pool === 'pool:WETH/USDC/3000' ? 'collectable1' : 'collectable0']: (usdc * bps) / 10_000n } : p)) } as Observation }])).c().spans[0]!
    expect(end(4n)).toMatchObject({ ok: true })
    expect(end(40n)).toMatchObject({ ok: false, ops: { onlyLive: [], onlyLab: [], other: [] }, notLanded: { other: [] } })
  })
  test('c: what did not land has to be proposed the same', () => {
    const [x, k] = of('enter_mint')[0]!
    const y = { ...lines[k + 1]!, obs: { ...lines[k + 1]!.obs, account: x.obs.account, positions: x.obs.positions, balances: x.obs.balances, vaults: x.obs.vaults } as Observation }
    const walk = (l: Line) => levels(reviewsOf([...lines.slice(0, k), l, y])).c().spans[0]!
    expect(walk(x)).toMatchObject({ ok: true, notLanded: { live: 1, same: 1, other: [] } })
    // The operator saw less room in the pool: the same kind and pool, another amount.
    const poor = walk(reviewed(x, { pools: x.obs.pools.map((p) => ({ ...p, twapLiquidity: p.liquidity / 1_000_000n })) }))
    expect(poor).toMatchObject({ ok: false, diffBps: 0, ops: { onlyLive: [], onlyLab: [], other: [] }, notLanded: { live: 1, same: 0 } })
    expect(poor.parts!.review).toBe(k)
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
    expect(spans[0]!.ticket).toBeUndefined()
  })
  test('c: an operation the Lab does not make', () => {
    const k = lines.findIndex((l, n) => n > 60 && !l.decision.proposal && !lines[n - 1]!.decision.proposal)
    const [x, y] = [lines[k]!, lines[k + 1]!]
    const did = { ...x, decision: { ...x.decision, proposal: 'harvest|pool:WETH/USDC/3000' } }
    const after = { ...y, obs: { ...y.obs, account: { ...y.obs.account, nonce: x.obs.account.nonce + 1n }, balances: { ...x.obs.balances, USDC: x.obs.balances.USDC! + 1n } } as Observation }
    expect(levels(reviewsOf([...lines.slice(0, k), did, after])).c()).toMatchObject({ ok: false, spans: [{ ok: false, diffBps: 0, ops: { onlyLive: [{ kind: 'harvest' }], onlyLab: [], other: [] }, notLanded: { live: 0 } }] })
  })
  test('c: money that moved by nobody\'s operation cuts the span, a deposit does not, one that did not land is not made', () => {
    const quiet = lines.findIndex((l, k) => k > 60 && !l.decision.proposal && !lines[k - 1]!.decision.proposal)
    const from = (n: number, change: (o: Observation) => object) => lines.map((l, k) => (k < n ? l : { ...l, obs: { ...l.obs, ...change(l.obs) } as Observation }))
    const { index } = levels(reviewsOf(lines))
    const less = cutSpans(reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! - 1n } }))), index)
    expect(less.map((c) => [c.start, c.end])).toEqual([['the record starts', 'money moved without an operation'], ['money moved without an operation', 'the record ends']])
    const more = cutSpans(reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! + 70n * USDC } }))), index)
    expect(more).toMatchObject([{ topUps: [{ amount: 70n * USDC }] }])
    // What a mint did not take comes back from the action policy, and the operator lists it as a deposit.
    const k = lines.findIndex((l) => String(l.decision.proposal).startsWith('enter_mint')), [x, y] = [lines[k]!, lines[k + 1]!]
    const listed = (...blocks: bigint[]) => reviewsOf(lines.with(k + 1, { ...y, obs: { ...y.obs, deposits: blocks.map((block, n) => ({ token: 'USDC', amount: BigInt(n + 5), block, txHash: `0x${'5a'.repeat(32)}`, logIndex: n, safe: false })) } as Observation }))
    const landed = Number(x.block) + 1
    expect(cutSpans(listed(BigInt(landed)), index)[0]!.topUps).toEqual([])
    expect(cutSpans(listed(BigInt(landed), BigInt(landed + 1)), index, new Map([[Number(x.block), landed]]))[0]!.topUps).toEqual([{ at: index.get(Number(y.block))!, amount: 6n }])
    const { ds } = levels(listed()), known = new Map([[1, new Map([[Number(x.block), landed]])]])
    expect(samePath(listed(BigInt(landed + 1)), ds, index, vaults, KNOWN, known).spans[0]!.deposits).toBe(1)
    // No operation in between: it is the owner's, with or without that list.
    const q = lines[quiet]!, given = reviewsOf(from(quiet, (o) => ({ balances: { ...o.balances, USDC: o.balances.USDC! + 7n } })).with(quiet, { ...q, obs: { ...q.obs, balances: { ...q.obs.balances, USDC: q.obs.balances.USDC! + 7n }, deposits: [{ token: 'USDC', amount: 7n, block: q.block, txHash: `0x${'5a'.repeat(32)}`, logIndex: 0, safe: false }] } as unknown as Observation }))
    expect(cutSpans(given, index, new Map([[Number(x.block), landed]]))[0]!.topUps).toEqual([{ at: index.get(Number(q.block))!, amount: 7n }])
    const lost = lines.with(quiet, { ...lines[quiet]!, decision: { ...lines[quiet]!.decision, proposal: 'harvest|pool:WETH/USDC/3000' } })
    expect(cutSpans(reviewsOf(lost), index)[0]!.refuse).toEqual([index.get(Number(lost[quiet]!.block))!])
    // Of the accounts no span is run of as well: the second level needs every reviewed block.
    const [r] = reviewsOf(lines) as [Review]
    expect(walkedBlocks([...reviewsOf(lines), { ...r, account: 2, block: 7, obs: { ...r.obs, remote: {} } as unknown as Observation }], index)).toEqual([7, ...lines.map((l) => Number(l.block))])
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
    expect(s).toMatchObject({ ok: false, ticket: 'otto/mamoru#626', delayed: { ok: true } })
    expect(s!.parts!.by.some((p) => p.startsWith('harvested') || p.startsWith('savings'))).toBe(true)
    expect(c.ok).toBe(false)
  })
})

test('a replayed position takes its whole share of the fees: the pool it was recorded in has its liquidity already', () => {
  const [k] = [lines.findIndex((l, j) => l.obs.positions.length > 0 && !l.decision.proposal && j > 0)]
  const [r, n] = reviewsOf(lines).slice(k, k + 2) as [Review, Review]
  const [i, j] = [r, n].map((x) => full.samples.findIndex((s) => s.block === x.block)) as [number, number]
  // The pool is not deep here: a share diluted once more would be far below.
  const thin = { ...full, samples: full.samples.map((s) => ({ ...s, pools: s.pools.map((p) => ({ ...p!, liquidity: r.obs.positions[0]!.liquidity })) })) }
  const seen = new Map<number, Observation>()
  runBacktest(thin, policy, { deposit: 1n, from: i, to: j, vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE }, replay: { seed: worldOf(r), reviewAt: new Set([j]), onReview: (x, obs) => void seen.set(x, obs) } })
  const [was, got] = [r, { obs: seen.get(j)! }].map(({ obs }) => obs.positions[0]!) as [Observation['positions'][number], Observation['positions'][number]]
  const m = full.pools.indexOf(was.pool!)
  const whole = (was.liquidity * (full.samples[j]!.pools[m]!.feeGrowthGlobal1X128 - full.samples[i]!.pools[m]!.feeGrowthGlobal1X128)) / 2n ** 128n
  expect(whole).toBeGreaterThan(50n)
  expect(Math.abs(Number(got.collectable1 - was.collectable1 - whole))).toBeLessThanOrEqual(1)
})

test('after an operation a replayed position starts from nothing: the pool drops what is under a unit', () => {
  const reviews = reviewsOf(lines)
  const sampleAt = (r: Review) => full.samples.findIndex((s) => s.block === r.block)
  let carried = 0
  for (const [k, r] of reviews.entries()) {
    if (!r.decision.proposal?.startsWith('harvest|')) continue
    const pool = r.decision.proposal.split('|')[1]!
    const m = full.pools.indexOf(pool as (typeof full.pools)[number])
    const grown = (from: Review, to: Review) => full.samples[sampleAt(to)]!.pools[m]!.feeGrowthGlobal1X128 - full.samples[sampleAt(from)]!.pools[m]!.feeGrowthGlobal1X128
    for (const later of reviews.slice(k + 1)) {
      const p = later.obs.positions.find((x) => x.pool === pool)!
      expect(p.collectable1).toBe((p.liquidity * grown(r, later)) / 2n ** 128n)
      // What the fraction left by the harvest would have added.
      const before = reviews.slice(0, k).findLast((x) => x.decision.proposal === r.decision.proposal)
      if (before && ((p.liquidity * grown(before, r)) % 2n ** 128n) + ((p.liquidity * grown(r, later)) % 2n ** 128n) >= 2n ** 128n) carried++
      if (later.decision.proposal === r.decision.proposal) break
    }
  }
  expect(carried).toBeGreaterThan(0)
})

describe('an operation lands some blocks after its review', () => {
  const at = (l: Line) => full.samples.findIndex((s) => s.block === Number(l.block))
  const harvests = of('harvest').map(([l]) => at(l))
  const next = new Map(harvests.map((i) => [i, i + 1]))

  test('it executes on the state it landed on: the fees up to there are taken out, and none is lost or counted twice', () => {
    const go = (landAt?: ReadonlyMap<number, number>) => {
      const seen = new Map<number, Observation>()
      const seed = { ...newWorld('USDC', 5_000n * USDC), account: SAFE as `0x${string}` }
      runBacktest(full, policy, { deposit: 1n, from: FROM, to: harvests[0]! + 2, vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE }, replay: { seed, reviewAt: every(2), ...(landAt ? { landAt } : {}), onReview: (i, obs) => void seen.set(i, obs) } })
      return seen.get(harvests[0]! + 2)!
    }
    const pool = String(of('harvest')[0]![0].decision.proposal).split('|')[1]
    const [now, later] = [go(), go(new Map([[harvests[0]!, harvests[0]! + 1]]))]
    const fees = (o: Observation) => o.positions.find((p) => p.pool === pool)!.collectable1
    expect(Number(fees(now) - 2n * fees(later))).toBeLessThanOrEqual(1)
    expect(fees(later)).toBeGreaterThan(0n)
    const all = (o: Observation) => o.balances.USDC! + o.positions.reduce((n, p) => n + (p.pool === 'pool:WETH/USDC/3000' ? p.collectable1 : p.collectable0), 0n)
    expect(Math.abs(Number(all(now) - all(later)))).toBeLessThanOrEqual(1)
  })
  /** The account from its start to the review after `op`, with that operation landing one sample later. */
  const landing = (op: number, over: { ds?: Dataset; vaults?: VaultMarkets; to?: number } = {}) => {
    const seen = new Map<number, Observation>()
    const seed = { ...newWorld('USDC', 5_000n * USDC), account: SAFE as `0x${string}` }
    const to = over.to ?? op + 2
    runBacktest(over.ds ?? full, policy, { deposit: 1n, from: FROM, to, vaults: over.vaults ?? vaults, capUsdc: 10_000n * USDC, gas: { priorityFeeWei: PRIORITY_FEE }, replay: { seed, reviewAt: new Set([...every(2)].filter((i) => i <= to)), landAt: new Map([[op, op + 1]]), onReview: (i, obs) => void seen.set(i, obs) } })
    return seen
  }
  test('never past the next review, before its own, or after the run', () => {
    const [h] = harvests as [number]
    expect(() => record(undefined, new Map([[h, h + 2]]))).toThrow(`past the review at ${h + 2}`)
    expect(() => record(undefined, new Map([[h, h - 1]]))).toThrow(`cannot land at ${h - 1}`)
    expect(() => landing(h, { to: h })).toThrow(`cannot land at ${h + 1}`)
  })
  test('it takes the pool, the price of the vault and the time of the block it landed in', () => {
    // The price has left the range by then: a mint takes one token only.
    const mint = at(of('enter_mint')[0]![0]), pool = String(of('enter_mint')[0]![0].decision.proposal).split('|')[1]!
    const k = full.pools.indexOf(pool as (typeof full.pools)[number])
    const moved = { ...full, samples: full.samples.map((x, i) => (i !== mint + 1 ? x : { ...x, pools: x.pools.map((q, n) => (n === k ? { ...q!, tick: q!.tick + 5_000, sqrtPriceX96: (q!.sqrtPriceX96 * 1_284n) / 1_000n } : q)) })) }
    const minted = landing(mint), [was, is] = [mint, mint + 2].map((i) => minted.get(i)!) as [Observation, Observation], [p] = is.positions as [Observation['positions'][number]]
    expect(is.positions).toHaveLength(1)
    // And it costs what the pool takes there, rounded up.
    const cost = chargedOf(full.samples[mint + 1]!.pools[k]!.sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity)
    const [t0, t1] = pool.slice('pool:'.length).split('/') as ['USDC', 'cbBTC']
    expect([t0, t1].map((t) => (was.balances[t] ?? 0n) - (is.balances[t] ?? 0n))).toEqual([cost.amount0, cost.amount1])
    expect(landing(mint, { ds: moved }).get(mint + 2)!.positions).toHaveLength(0)
    // The price of the vault doubles in that sample.
    const put = at(of('vault_deposit')[0]![0])
    const doubled = Object.fromEntries(Object.keys(vaults).map((v) => [v, { prices: full.samples.map((x, i) => ({ time: x.time, price: i > put ? 2.04 : 1.02 })) }])) as VaultMarkets
    const shares = (o: Observation) => Object.values(o.vaults ?? {}).reduce((n, v) => n + (v?.shares ?? 0n), 0n)
    const [then, now] = [shares(landing(put, { vaults: doubled }).get(put + 2)!), shares(landing(put).get(put + 2)!)]
    expect(then).toBeGreaterThan(0n)
    expect(Math.abs(Number(now - 2n * then))).toBeLessThanOrEqual(2)
    // What a harvest leaves to sell is dated when it landed.
    const [h] = harvests as [number]
    expect(Object.values(landing(h).get(h + 2)!.harvested ?? {}).map((x) => x!.since)).toEqual([full.samples[h + 1]!.time])
  })
  test('a span that fails is walked again with what is known of its landings, and still fails', () => {
    const delay = new Map(harvests.map((i) => [i, i + 12]))
    const late = reviewsOf(record(delay, next))
    const { ds, index } = levels(late)
    const landings = new Map([[1, new Map(harvests.map((i) => [full.samples[i]!.block, full.samples[i + 1]!.block + 1]))]])
    expect(walkedBlocks(late, index, landings)).toContain(full.samples[harvests[0]! + 1]!.block)
    const [s] = samePath(late, ds, index, vaults, KNOWN, landings).spans
    expect(s).toMatchObject({ ok: false, landed: { ok: true, diffBps: 0 } })
    expect(s!.landed!.known).toBeGreaterThan(0)
    expect(samePath(late, ds, index, vaults).spans[0]!.landed).toBeUndefined()
    // One that passes is walked once.
    const good = reviewsOf(lines), fine = levels(good)
    expect(samePath(good, fine.ds, fine.index, vaults, KNOWN, landings).spans[0]).toMatchObject({ ok: true })
    expect(samePath(good, fine.ds, fine.index, vaults, KNOWN, landings).spans[0]!.landed).toBeUndefined()
  })
  test('the block comes from the one confirmed operation of that kind and pool before the next review', () => {
    const dir = mkdtempSync(join(tmpdir(), 'landings-'))
    try {
      const reviews = reviewsOf(lines)
      expect(readLandings(dir, reviews)).toBeNull()
      const mine = reviews.filter((r) => r.decision.proposal?.startsWith('harvest|'))
      const [kind, pool] = mine[0]!.decision.proposal!.split('|')
      const op = (block: number, more: object = {}) => ({ opId: `eng-${block}`, state: 'confirmed', step: kind, pool, block, ...more })
      const read = (ops: object[]) => {
        writeFileSync(join(dir, 'accounts.json'), JSON.stringify({ accounts: { x: { ctx: { address: SAFE.toUpperCase().replace('0X', '0x') }, ops } } }))
        return readLandings(dir, reviews)!.get(1)?.get(mine[0]!.block)
      }
      const b = mine[0]!.block
      const until = reviews[reviews.indexOf(mine[0]!) + 1]!.block
      expect(read([op(b + 3), op(until + 1), op(b)])).toBe(b + 3)
      expect(read([op(until)])).toBe(until)
      for (const ops of [[], [op(b + 3), op(b + 4)], [op(b + 3, { state: 'failed' })], [op(b + 3, { step: 'rerange' })], [op(b + 3, { pool: 'pool:other' })], [op(b + 3, { opId: 'own-1' })]]) expect(read(ops)).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
})

describe('the check as it is run', () => {
  // A log gives a price only for the vaults that some account in it holds.
  const held = lines.flatMap((l) => l.obs.vaults ?? []).find((v) => v.shares > 0n)!.name
  const one: PolicyVersion = { ...policy, policyId: 'conservador-live-v8+one', buckets: policy.buckets.map((b) => (b.vaults?.length ? { ...b, vaults: b.vaults.filter((v) => v === held) } : b)) }
  const log = record(undefined, undefined, one)
  const run = (check: (dir: string, chainFile: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'parity-'))
    try {
      mkdirSync(join(dir, 'state'))
      writeFileSync(join(dir, 'chain.json'), JSON.stringify(encodeDataset(chain)))
      writeFileSync(join(dir, 'state', 'replay-policies.log'), text([{ v: 1, policyHash: policyHash(one), policy: one }]))
      check(join(dir, 'state'), join(dir, 'chain.json'))
    } finally {
      rmSync(dir, { recursive: true })
    }
  }
  test('passes on a whole record, and says how much of it each level read', () => {
    run((dir, file) => {
      writeFileSync(join(dir, 'replay.log'), text(log))
      const p = parity(dir, file)
      const said = report(p)
      expect(passed(p)).toBe(true)
      expect(said.match(/^(PASS|FAIL)/gm)).toEqual(['PASS', 'PASS', 'PASS', 'PASS'])
      for (const l of ['a', 'b', 'c']) expect(said).toContain(`level ${l}: ${log.length} reviews read, ${log.length} compared`)
      expect(said).toContain('taken from the record at the reviewed blocks, so not checked by level b: price, tick')
      expect(`${said}${JSON.stringify(p)}`).not.toContain(SAFE.slice(2, 10))
    })
  })
  test('fails when a line of the log cannot be read, has no policy or comes twice, though the three levels pass', () => {
    const torn = `${JSON.stringify(log[0], replayReplacer).slice(0, 90)}\n`
    for (const [bad, what] of [[torn + text(log), '1 lines cannot be read'], [text([...log, { ...log[0]!, policyHash: '0x5a7e' }]), '1 without their policy'], [text([...log, log[3]!]), '1 twice']] as const) {
      run((dir, file) => {
        writeFileSync(join(dir, 'replay.log'), bad)
        const p = parity(dir, file)
        expect([p.a.ok, p.b.ok, p.c.ok, p.record.ok, passed(p)]).toEqual([true, true, true, false, false])
        expect(report(p)).toContain(what)
      })
    }
  })
  test('its files are new, private, and in no checkout nor the folder of the record', () => {
    run((dir) => {
      const out = join(dir, '..', 'out.json')
      writeNew(out, 'x', dir)
      expect(statSync(out).mode & 0o777).toBe(0o600)
      expect(() => writeNew(out, 'y', dir)).toThrow('exists')
      expect(() => checkNew(out, dir)).toThrow('exists')
      expect(readFileSync(out, 'utf8')).toBe('x')
      expect(() => checkNew(join(dir, 'out.json'), dir)).toThrow('folder of the record')
      expect(() => checkNew(join(import.meta.dir, 'out.json'), dir)).toThrow('in a git checkout')
      mkdirSync(join(dir, '..', 'repo', '.git'), { recursive: true })
      expect(() => checkNew(join(dir, '..', 'repo', 'out.json'), dir)).not.toThrow()
      writeFileSync(join(dir, '..', 'repo', '.git', 'HEAD'), 'ref: refs/heads/main')
      expect(() => checkNew(join(dir, '..', 'repo', 'out.json'), dir)).toThrow('in a git checkout')
    })
  })
})
