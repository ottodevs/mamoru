import { describe, expect, test } from 'bun:test'
import { benchFlows, benchmarkSeries, loadBenchmarks, mixDiffers, priceOn, type BenchFlow } from '../../src/api/accounts/benchmarks.ts'
import { MIX_LISTED } from '../../src/web/lib/benchmark.ts'
import type { Flow } from '../../src/api/accounts/value-series.ts'
import { loadVsIdle } from '../../src/api/accounts/vs-idle.ts'
import type { OwnerResponse } from '@mamoru/domain'
import { memoryD1 } from './d1.ts'
import { harness, register, PASSKEY_A, sessionCookie } from './helpers.ts'

// otto/mamoru#519: the worked examples of the ticket, as fixtures. Figures in USD; `t` is noon UTC of the day.
const t = (day: string) => Date.parse(`${day}T12:00:00.000Z`) / 1000
const prices = (asset: string, byDay: Record<string, number>) => new Map([[asset, new Map(Object.entries(byDay))]])
const vals = (byDay: Record<string, number>) => Object.entries(byDay).map(([day, usd]) => ({ day, usd }))

describe('benchmarkSeries (otto/mamoru#519)', () => {
  test('A. ETH: one deposit, then a withdrawal sold at its day\'s price', () => {
    const flows: BenchFlow[] = [
      { t_s: t('2026-11-01'), kind: 'in', usd: 1000 },
      { t_s: t('2026-11-03'), kind: 'out', usd: 220 },
    ]
    const tv = vals({ '2026-11-01': 1000, '2026-11-02': 1010, '2026-11-03': 795, '2026-11-04': 800 })
    const eth = prices('ETH', { '2026-11-01': 2000, '2026-11-02': 2200, '2026-11-03': 2200, '2026-11-04': 1800 })
    expect(benchmarkSeries('ETH', flows, tv, eth)).toEqual([
      { day: '2026-11-01', holdUsd: 1000, netUsd: 0 },
      { day: '2026-11-02', holdUsd: 1100, netUsd: -90 },
      { day: '2026-11-03', holdUsd: 880, netUsd: -85 },
      { day: '2026-11-04', holdUsd: 720, netUsd: 80 },
    ])
    // The same flows held as USDC are vs. idle USDC: value − net deposited.
    expect(benchmarkSeries('USDC', flows, tv, eth)!.map((p) => p.netUsd)).toEqual([0, 10, 15, 20])
  })

  test('B. BTC: deposits on two days on two chains (the flows are summed; Total value is every chain)', () => {
    const flows: BenchFlow[] = [
      { t_s: t('2026-11-01'), kind: 'in', usd: 600 }, // Base
      { t_s: t('2026-11-02'), kind: 'in', usd: 400 }, // Monad
    ]
    const btc = prices('BTC', { '2026-11-01': 60_000, '2026-11-02': 80_000, '2026-11-03': 70_000 })
    const s = benchmarkSeries('BTC', flows, vals({ '2026-11-01': 600, '2026-11-02': 1000, '2026-11-03': 1020 }), btc)!
    expect(s.at(-1)).toEqual({ day: '2026-11-03', holdUsd: 1050, netUsd: -30 })
    expect(s[1]).toEqual({ day: '2026-11-02', holdUsd: 1200, netUsd: -200 })
  })

  test('C. mix: each deposit keeps its token; a withdrawal takes the same fraction of each', () => {
    const flows: BenchFlow[] = [
      { t_s: t('2026-11-01'), kind: 'in', usd: 1000 },
      { t_s: t('2026-11-02'), kind: 'in', usd: 500, token: { asset: 'ETH', amount: 0.25 } },
      { t_s: t('2026-11-04'), kind: 'out', usd: 160 },
    ]
    const eth = prices('ETH', { '2026-11-01': 2000, '2026-11-02': 2000, '2026-11-03': 2400, '2026-11-04': 2400, '2026-11-05': 2000 })
    const s = benchmarkSeries('mix', flows, vals({ '2026-11-03': 1560, '2026-11-04': 1400, '2026-11-05': 1300 }), eth)!
    expect(s[0]).toEqual({ day: '2026-11-03', holdUsd: 1600, netUsd: -40 })
    expect(s[1]).toEqual({ day: '2026-11-04', holdUsd: 1440, netUsd: -40 })
    expect(s[2]).toEqual({ day: '2026-11-05', holdUsd: 1350, netUsd: -50 })
  })

  test('review #530 (6): mix after a deficit: a withdrawal takes exactly its value, the USDC owed is a debt, not sold', () => {
    // 100 USDC in, 150 out (50 owed), 200 of ETH in: worth 150. A 75 withdrawal sells 75 of ETH: 75 left, never 50.
    const flows: BenchFlow[] = [
      { t_s: t('2026-11-01'), kind: 'in', usd: 100 },
      { t_s: t('2026-11-02'), kind: 'out', usd: 150 },
      { t_s: t('2026-11-03'), kind: 'in', usd: 200, token: { asset: 'ETH', amount: 0.1 } },
      { t_s: t('2026-11-04'), kind: 'out', usd: 75 },
    ]
    const eth = prices('ETH', { '2026-11-01': 2000, '2026-11-02': 2000, '2026-11-03': 2000, '2026-11-04': 2000, '2026-11-05': 3000 })
    const s = benchmarkSeries('mix', flows, vals({ '2026-11-02': 0, '2026-11-03': 150, '2026-11-04': 75, '2026-11-05': 75 }), eth)!
    expect(s.map((p) => p.holdUsd)).toEqual([-50, 150, 75, 0.0625 * 3000 - 50])
  })

  test('a withdrawal larger than the hold leaves it below zero (the gains taken out), as net deposited does', () => {
    const flows: BenchFlow[] = [
      { t_s: t('2026-11-01'), kind: 'in', usd: 100 },
      { t_s: t('2026-11-02'), kind: 'out', usd: 150 },
    ]
    const eth = prices('ETH', { '2026-11-01': 1000, '2026-11-02': 500, '2026-11-03': 1000 })
    // 0.1 ETH in, 0.3 ETH out at 500: −0.2 ETH; at 1,000 it is −200.
    expect(benchmarkSeries('ETH', flows, vals({ '2026-11-03': 10 }), eth)).toEqual([{ day: '2026-11-03', holdUsd: -200, netUsd: 210 }])
  })

  test('D. a day without a price takes the last one up to 3 days back; further, no benchmark', () => {
    const near = prices('ETH', { '2026-11-01': 2000, '2026-11-05': 2500 })
    expect(priceOn(near, 'ETH', '2026-11-04')).toBe(2000)
    const flows: BenchFlow[] = [{ t_s: t('2026-11-01'), kind: 'in', usd: 1000 }]
    expect(benchmarkSeries('ETH', flows, vals({ '2026-11-01': 1000, '2026-11-04': 1000, '2026-11-05': 1000 }), near)!.map((p) => p.holdUsd)).toEqual([1000, 1000, 1250])
    const far = prices('ETH', { '2026-11-01': 2000, '2026-11-06': 2500 })
    expect(priceOn(far, 'ETH', '2026-11-05')).toBeNull()
    expect(benchmarkSeries('ETH', flows, vals({ '2026-11-05': 1000 }), far)).toBeNull()
    expect(benchmarkSeries('BTC', flows, vals({ '2026-11-01': 1000 }), near)).toBeNull() // no BTC price at all
  })

  test('days before the first flow have no point (no baseline), as the USDC series', () => {
    const eth = prices('ETH', { '2026-10-31': 1900, '2026-11-01': 2000 })
    const s = benchmarkSeries('ETH', [{ t_s: t('2026-11-01'), kind: 'in', usd: 1000 }], vals({ '2026-10-31': 0, '2026-11-01': 1000 }), eth)!
    expect(s.map((p) => p.day)).toEqual(['2026-11-01'])
  })
})

// The loader against D1: two chains, the price store, the USDC series' days; the mix is not listed (USDC flows only).
const U = 1_000_000
function seeded() {
  const db = memoryD1()
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('u1', 'a@b.c', '2026-10-01T00:00:00.000Z')`)
  const acct = (key: string, chain: number, cred: string) =>
    db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('${key}', 'u1', ${chain}, '0x00000000000000000000000000000000000000b1', '[]', '${cred}', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
  acct('base-u1', 8453, 'c1')
  acct('monad-u1', 143, 'c2')
  const daily = (day: string, chain: number, key: string, total: number) =>
    db.raw.exec(`INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc) VALUES ('${day}', ${chain}, '${key}', '${key}', 'prod', 1, 1, ${total * U}, ${total * U}, ${total * U}, 0, 0, 0)`)
  const latest = (chain: number, key: string, total: number) =>
    db.raw.exec(`INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at) VALUES (${chain}, '${key}', '${key}', 'prod', 1, '2026-11-03T17:50:00.000Z', 1, ${total * U}, 0, 0, 0, ${total * U}, '[]', '2026-11-03T17:50:00.000Z')`)
  const flow = (chain: number, key: string, id: string, day: string, usd: number) =>
    db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (${chain}, '${key}', '${id}', 'in', ${t(day)}, ${usd * U}, 'x')`)
  const income = (chain: number, key: string) =>
    db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('h${chain}', ${chain}, '${key}', 'prod', 'harvest', ${t('2026-11-01')}, NULL, 0, 'x')`)
  daily('2026-11-01', 8453, 'base-u1', 600)
  daily('2026-11-02', 8453, 'base-u1', 600)
  daily('2026-11-03', 8453, 'base-u1', 610)
  daily('2026-11-02', 143, 'monad-u1', 400)
  daily('2026-11-03', 143, 'monad-u1', 410)
  latest(8453, 'base-u1', 610)
  latest(143, 'monad-u1', 410)
  flow(8453, 'base-u1', 'in:0xa:0', '2026-11-01', 600)
  flow(143, 'monad-u1', 'in:0xb:0', '2026-11-02', 400)
  income(8453, 'base-u1')
  income(143, 'monad-u1')
  const price = (asset: string, day: string, usd: number) => db.raw.exec(`INSERT INTO price_daily (asset, day, usd, source, price_at, updated_at) VALUES ('${asset}', '${day}', ${usd}, 'llama:chart', 0, 'x')`)
  for (const [d, eth, btc] of [['2026-11-01', 2000, 60_000], ['2026-11-02', 2200, 80_000], ['2026-11-03', 2100, 70_000]] as const) {
    price('ETH', d, eth)
    price('BTC', d, btc)
  }
  return db
}

describe('loadBenchmarks (otto/mamoru#519)', () => {
  const NOW = new Date('2026-11-03T18:00:00.000Z')

  test('B on D1: Base and Monad flows, Total value of both chains, prices from the store', async () => {
    const db = seeded()
    const snap: { flows?: Flow[] } = {}
    const v = await loadVsIdle(db, 'u1', NOW, true, snap)
    const view = { ...v, netDeposited: { ...v.netDeposited, status: 'complete' as const } }
    expect(view.series.map((p) => p.netUsd)).toEqual([0, 0, 20])
    const b = await loadBenchmarks(db, view, snap.flows!)
    expect(b.map((x) => x.asset)).toEqual(['ETH', 'BTC']) // the mix is asked for separately (loadBenchmarks' `mix`)
    const btc = b.find((x) => x.asset === 'BTC')!
    expect(btc.series).toEqual([
      { day: '2026-11-01', holdUsd: 600, netUsd: 0 },
      { day: '2026-11-02', holdUsd: 1200, netUsd: -200 },
      { day: '2026-11-03', holdUsd: 1050, netUsd: -30 },
    ])
    // ETH: 0.3 + 400/2200 ETH, at 2,100 on the 3rd.
    const eth = b.find((x) => x.asset === 'ETH')!
    expect(eth.series.at(-1)!.holdUsd).toBe(Math.round((0.3 + 400 / 2200) * 2100 * 100) / 100)
  })

  test('net deposited not complete: no benchmark; a price missing: that one is not listed', async () => {
    const db = seeded()
    const snap: { flows?: Flow[] } = {}
    const v = await loadVsIdle(db, 'u1', NOW, true, snap)
    expect(await loadBenchmarks(db, { ...v, netDeposited: { ...v.netDeposited, status: 'partial' } }, snap.flows!)).toEqual([])
    db.raw.exec(`DELETE FROM price_daily WHERE asset = 'BTC'`)
    const b = await loadBenchmarks(db, { ...v, netDeposited: { ...v.netDeposited, status: 'complete' } }, snap.flows!)
    expect(b.map((x) => x.asset)).toEqual(['ETH'])
  })

  test('review #530 (5): the benchmarks use the flows the view was built from, not a later read', async () => {
    const db = seeded()
    const snap: { flows?: Flow[] } = {}
    const v = await loadVsIdle(db, 'u1', NOW, true, snap)
    // A Monad deposit lands in D1 after Total value and the USDC series were built: it is in neither, nor in the benchmark.
    db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (143, 'monad-u1', 'in:0xc:0', 'in', ${t('2026-11-03')}, ${1000 * U}, 'x')`)
    const b = await loadBenchmarks(db, { ...v, netDeposited: { ...v.netDeposited, status: 'complete' } }, snap.flows!)
    expect(b.find((x) => x.asset === 'BTC')!.series.at(-1)).toEqual({ day: '2026-11-03', holdUsd: 1050, netUsd: -30 })
  })

  test('review #530 (6): deposits reach the math with their token', async () => {
    const recorded: Flow[] = [
      { kind: 'in', t_s: t('2026-11-01'), usd: 100 * U, chain_id: 8453 },
      { kind: 'in', t_s: t('2026-11-02'), usd: 200 * U, chain_id: 8453, token: { asset: 'ETH', amount: 0.1 } },
      { kind: 'out', t_s: t('2026-11-03'), usd: 50 * U, chain_id: 8453 },
      { kind: 'gap', t_s: t('2026-11-03'), usd: 0, chain_id: 8453 },
    ]
    const f = benchFlows(recorded)
    expect(f).toEqual([
      { t_s: t('2026-11-01'), kind: 'in', usd: 100, token: { asset: 'USDC', amount: 100 } },
      { t_s: t('2026-11-02'), kind: 'in', usd: 200, token: { asset: 'ETH', amount: 0.1 } },
      { t_s: t('2026-11-03'), kind: 'out', usd: 50 },
    ])
    expect(mixDiffers(f)).toBe(true)
  })
})

describe('GET .../vs-idle behind the /ops flag vs_benchmarks (otto/mamoru#519)', () => {
  test('off (or scoped elsewhere): the session does not say it, and the route without ?benchmarks reads no flag; on: both', async () => {
    const h = harness(() => new Date('2026-11-29T09:30:00.000Z'))
    const res = await register(h, PASSKEY_A)
    const { accountKey } = (await res.json()) as OwnerResponse
    const cookie = sessionCookie(res)
    let flagReads = 0
    const prepare = h.db.prepare
    h.db.prepare = (sql: string) => {
      if (sql.includes('ops_flag_changes')) flagReads++
      return prepare(sql)
    }
    const read = async (q = '') => (await (await h.request(`/api/accounts/${accountKey}/vs-idle${q}`, { cookie })).json()) as { benchmarks?: unknown[] }
    const session = async () => ((await (await h.request('/api/session', { cookie })).json()) as { vsBenchmarks?: boolean }).vsBenchmarks
    let n = 0
    const flag = (scope: string) => h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('vs_benchmarks', 1, 'ot', 'test', ?, ?)`).run(`2026-11-29T00:00:0${n++}Z`, scope)
    // review #530 (7): the plain read (what the SPA sends while the session does not carry the flag) adds no flag read.
    flagReads = 0
    expect('benchmarks' in (await read())).toBe(false)
    expect(flagReads).toBe(0)
    expect(await session()).toBeUndefined()
    flag('acct_someone_else')
    expect(await session()).toBeUndefined()
    flag(accountKey)
    expect(await session()).toBe(true)
    flagReads = 0
    expect('benchmarks' in (await read())).toBe(false)
    // review #530 r2 (3): asked (the session said so), answered with no flag read of the route's own.
    expect((await read('?benchmarks=1')).benchmarks).toEqual([]) // no value yet: nothing to compare
    expect(flagReads).toBe(0)
  })
})

// vs. mix is parked (MIX_LISTED false): these run again when it is listed.
describe.skipIf(!MIX_LISTED)('vs. mix from recorded provenance (otto/mamoru#519)', () => {
  const NOW = new Date('2026-11-03T18:00:00.000Z')
  const POOL = 'pool:WETH/USDC/3000' // token0 WETH (18), token1 USDC (6)
  const entry = (db: ReturnType<typeof seeded>, recorded: 0 | 1) =>
    db.raw.exec(`INSERT INTO yield_ledger_position_entry (chain_id, token_id, account_key, address, env, pool, entry_day, entry_block, entry_amount0, entry_amount1, captured_at, mint_recorded) VALUES (8453, 7, 'base-u1', 'a', 'prod', '${POOL}', '2026-11-01', 10, '100000000000000000', '400000000', 'x', ${recorded})`)
  const minted = (db: ReturnType<typeof seeded>) =>
    db.raw.exec(`INSERT INTO yield_ledger_principal (chain_id, account_key, event_id, t_s, block, log_index, token_id, pool, dir, minted, amount0, amount1, updated_at) VALUES (8453, 'base-u1', '0xm:3', ${t('2026-11-01') + 600}, 10, 3, '7', '${POOL}', 'in', 1, '100000000000000000', '400000000', 'x')`)
  const cover = (db: ReturnType<typeof seeded>, complete: 0 | 1, chain = 8453, key = 'base-u1') => db.raw.exec(`INSERT INTO yield_ledger_principal_cover (chain_id, account_key, complete, updated_at) VALUES (${chain}, '${key}', ${complete}, 'x')`)
  const covered = (db: ReturnType<typeof seeded>) => {
    cover(db, 1)
    cover(db, 1, 143, 'monad-u1')
  }
  const run = async (db: ReturnType<typeof seeded>) => {
    const snap: { flows?: Flow[] } = {}
    const v = await loadVsIdle(db, 'u1', NOW, true, snap)
    const note: { mixUnavailable?: 'provenance' | 'price' } = {}
    const b = await loadBenchmarks(db, { ...v, netDeposited: { ...v.netDeposited, status: 'complete' } }, snap.flows!, { userId: 'u1', note })
    return { mix: b.find((x) => x.asset === 'mix'), note }
  }

  test('a position whose baseline is only observed: no mix, and why', async () => {
    const db = seeded()
    entry(db, 0)
    covered(db)
    expect(await run(db)).toEqual({ mix: undefined, note: { mixUnavailable: 'provenance' } })
  })

  test('a cover not complete: no mix', async () => {
    const db = seeded()
    entry(db, 1)
    minted(db)
    cover(db, 0)
    cover(db, 1, 143, 'monad-u1')
    expect((await run(db)).note.mixUnavailable).toBe('provenance')
  })

  test('review #539 P0: a sleeve with value but no position still needs its complete cover (Monad: none here)', async () => {
    const db = seeded()
    entry(db, 1)
    minted(db)
    cover(db, 1) // Base only
    expect(await run(db)).toEqual({ mix: undefined, note: { mixUnavailable: 'provenance' } })
  })

  test('review #539 P1: a collected fee not priced yet: no mix (never dropped)', async () => {
    const db = seeded()
    entry(db, 1)
    minted(db)
    covered(db)
    db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('0xf:1', 8453, 'base-u1', 'prod', 'harvest', ${t('2026-11-02')}, NULL, NULL, 'x')`)
    expect(await run(db)).toEqual({ mix: undefined, note: { mixUnavailable: 'price' } })
  })

  test('covered: the position\'s entry amounts held for the fresh capital, idle USDC as USDC, across Base and Monad', async () => {
    const db = seeded()
    entry(db, 1)
    minted(db)
    covered(db)
    const { mix, note } = await run(db)
    expect(note).toEqual({})
    // 11-01: 600 in, position minted with 0.1 ETH + 400 USDC (600 at 2,000), all fresh. 11-02: Monad +400 USDC.
    // 11-03 at ETH 2,100: 0.1 × 2,100 + 800 = 1,010; Total value 1,020.
    expect(mix!.series).toEqual([
      { day: '2026-11-01', holdUsd: 600, netUsd: 0 },
      { day: '2026-11-02', holdUsd: 1020, netUsd: -20 },
      { day: '2026-11-03', holdUsd: 1010, netUsd: 10 },
    ])
  })
})

describe('vs. mix parked (otto/mamoru#519)', () => {
  test('not listed, no note, and no provenance read, whatever the account has recorded', async () => {
    const db = seeded()
    const snap: { flows?: Flow[] } = {}
    const v = await loadVsIdle(db, 'u1', new Date('2026-11-03T18:00:00.000Z'), true, snap)
    const note: { mixUnavailable?: 'provenance' | 'price' } = {}
    const b = await loadBenchmarks(db, { ...v, netDeposited: { ...v.netDeposited, status: 'complete' } }, snap.flows!, { userId: 'u1', note })
    expect(MIX_LISTED).toBe(false)
    expect(b.map((x) => x.asset)).toEqual(['ETH', 'BTC'])
    expect(note).toEqual({})
  })
})
