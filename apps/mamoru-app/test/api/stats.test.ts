import { describe, expect, test } from 'bun:test'
import type { StatsView } from '@mamoru/domain'
import { memoryD1 } from './d1.ts'
import { harness } from './helpers.ts'
import { inFlightNow, rowExposure, statsInput } from '../../src/api/stats/queries.ts'
import { guardStats, lastPublished, servedView, withheldReport, withheldWhy } from '../../src/api/stats/privacy.ts'
import { refreshStatsView, STALE_SERVE_MS, statsRebuild, STATS_VIEW_SHAPE, storeStatsView, STORED_TTL_S } from '../../src/api/stats/routes.ts'

// Spec 013 amendment A1, task A1-D3: GET /api/stats v2 from D1 fixtures.

const USDC = 1_000_000
const NOW = new Date('2026-11-06T19:00:00.000Z')
const READ = '2026-11-06T18:55:00.000Z'
type Db = ReturnType<typeof memoryD1>
const addr = (i: number) => `0x${i.toString(16).padStart(40, '0')}`

function user(db: Db, id: string) {
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('${id}', '${id}@x.y', '2026-10-01T00:00:00.000Z')`)
}
function account(db: Db, key: string, userId: string, chain: number, address: string, env = 'prod', isTest = 0) {
  db.raw.exec(
    `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at, env, is_test)
     VALUES ('${key}', '${userId}', ${chain}, '${address}', '[]', 'cred-${key}', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z', '${env}', ${isTest})`,
  )
}
/** A latest row: idle (by token), one USDC/WETH position split 60/40, and a vault (the remainder of total). */
function latest(db: Db, chain: number, key: string, o: { idle: number; lp: number; vault: number; fees?: number; tokens?: Record<string, number> | null; readAt?: string; block?: number }) {
  const fees = o.fees ?? 0
  const positions = o.lp > 0 ? [{ tokenId: '1', pool: 'pool:WETH/USDC/500', token0: 'WETH', token1: 'USDC', valueUsdc: String(o.lp), value0Usdc: String(o.lp * 0.4), value1Usdc: String(o.lp * 0.6), feesUsdc: String(fees), owedUsdc: '0' }] : []
  const tokens = o.tokens === null ? 'NULL' : `'${JSON.stringify(Object.fromEntries(Object.entries(o.tokens ?? { USDC: o.idle }).map(([k, v]) => [k, String(v)])))}'`
  db.raw.exec(
    `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at, tokens_json)
     VALUES (${chain}, '${key}-${chain}', '${key}', 'prod', ${o.block ?? 100}, '${o.readAt ?? READ}', 1, ${o.idle}, ${o.lp}, ${fees}, 0, ${o.idle + o.lp + fees + o.vault}, '${JSON.stringify(positions)}', '${o.readAt ?? READ}', ${tokens})`,
  )
}
function daily(db: Db, day: string, chain: number, key: string, o: { total: number; idle: number; lp: number; feesOpen?: number; feesClose?: number; collected?: number | null }) {
  db.raw.exec(
    `INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc, collected_usdc)
     VALUES ('${day}', ${chain}, '${key}-${chain}', '${key}', 'prod', 1, 1, ${o.total}, ${o.total}, ${o.idle}, ${o.lp}, ${o.feesOpen ?? 0}, ${o.feesClose ?? 0}, ${o.collected ?? 'NULL'})`,
  )
}

/**
 * A pull writes the day row of a read with its latest row (otto/mamoru#633: a net deposited is whole only when the newest day row is of the day and block of
 * the latest row): the newest day row of the Safe is carried to the read's day and block, as the next pull would.
 */
function carried(db: Db, chain: number, key: string) {
  const last = db.raw.query(`SELECT block, read_at FROM account_snapshot_latest WHERE chain_id = ${chain} AND account_key = '${key}'`).get() as { block: number; read_at: string }
  const newest = db.raw.query(`SELECT * FROM account_daily WHERE chain_id = ${chain} AND account_key = '${key}' ORDER BY day DESC LIMIT 1`).get() as Record<string, number | string> | null
  const day = last.read_at.slice(0, 10)
  if (!newest) return
  if (newest.day === day) db.raw.exec(`UPDATE account_daily SET block_close = ${last.block} WHERE chain_id = ${chain} AND account_key = '${key}' AND day = '${day}'`)
  else
    db.raw.exec(`INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc) VALUES ('${day}', ${chain}, '${newest.address}', '${key}', 'prod', 1, ${last.block}, ${newest.total_close_usdc}, ${newest.total_close_usdc}, ${newest.idle_close_usdc}, ${newest.lp_close_usdc}, ${newest.fees_close_usdc}, ${newest.fees_close_usdc})`)
}

/** n owners, each with a Base account (idle 100, LP 200, vault 300) and the first three a Monad sleeve (idle 50). */
function platform(n: number) {
  const db = memoryD1()
  for (let i = 1; i <= n; i++) {
    user(db, `u${i}`)
    account(db, `key-${i}`, `u${i}`, 8453, addr(i))
    latest(db, 8453, `key-${i}`, { idle: 100 * USDC, lp: 200 * USDC, vault: 300 * USDC })
    if (i <= 3) {
      account(db, `mon-${i}`, `u${i}`, 143, addr(i))
      latest(db, 143, `mon-${i}`, { idle: 50 * USDC, lp: 0, vault: 0 })
    }
  }
  return db
}

describe('GET /api/stats v2', () => {
  test('public, cacheable, and S1–S3, S7–S10 and the three distributions add up', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    h.env.DB = platform(5)
    const res = await h.request('/api/stats')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=300')
    const v = (await res.json()) as StatsView
    expect(v.snapshots.totalDeposits?.value).toBe(3150) // 5 × 600 + 3 × 50
    expect(v.snapshots.moneyWorking?.value).toBe(2500)
    expect(v.snapshots.idleCapital?.value).toBe(650)
    expect(v.snapshots.totalAccounts?.value).toBe(5)
    expect(v.snapshots.averageAccount?.value).toBe(630)
    expect(v.snapshots.largestAccount?.value).toBe(650)
    // Stable: idle USDC 650 + USDC legs 5 × 120 + vaults 1,500 = 2,750 of 3,150.
    expect(v.snapshots.inStablecoins?.value).toBe(87.3)
    expect(v.distributions.byToken).toEqual([{ key: 'USDC', usd: 2750, pct: 87.3 }, { key: 'WETH', usd: 400, pct: 12.7 }])
    expect(v.distributions.byChain).toEqual([{ key: 'Base', usd: 3000, pct: 95.2 }, { key: 'Monad', usd: 150, pct: 4.8 }])
    expect(v.distributions.byPlace).toEqual([{ key: 'Stable vaults', usd: 1500, pct: 47.6 }, { key: 'Volatile pairs', usd: 1000, pct: 31.7 }, { key: 'Idle', usd: 650, pct: 20.6 }])
    expect(v.dataAsOf).toBe(READ)
  })

  test('deposited (#481): every owner\'s net deposited summed once each is vouched; one not vouched withholds it', async () => {
    const db = memoryD1()
    for (let i = 1; i <= 3; i++) {
      user(db, `u${i}`)
      account(db, `key-${i}`, `u${i}`, 8453, addr(i))
      latest(db, 8453, `key-${i}`, { idle: 610 * USDC, lp: 0, vault: 0 })
      daily(db, '2026-11-05', 8453, `key-${i}`, { total: 600 * USDC, idle: 600 * USDC, lp: 0 })
      carried(db, 8453, `key-${i}`)
      db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (8453, 'key-${i}', 'in:${i}', 'in', ${Date.parse('2026-11-05T01:00:00.000Z') / 1000}, ${600 * USDC}, 'x')`)
    }
    // No cover yet (the operator's backfill has not run): withheld, the rest is published.
    expect(guardStats(await statsInput(db, NOW)).snapshots.netDeposited).toBeUndefined()
    for (let i = 1; i <= 3; i++) db.raw.exec(`INSERT INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (8453, 'key-${i}', 1, 100, '[]', '[]', 'x')`)
    const v = guardStats(await statsInput(db, NOW))
    expect(v.snapshots.netDeposited?.value).toBe(1800)
    expect(v.snapshots.totalDeposits?.value).toBe(1830)
    db.raw.exec(`UPDATE account_flow_cover SET open_json = '["0xabc"]' WHERE account_key = 'key-2'`)
    expect(guardStats(await statsInput(db, NOW)).snapshots.netDeposited).toBeUndefined()
  })

  test('deposited (#481): k >= 3 counts the owners whose own net deposited reaches the floor; a negative one withholds it', async () => {
    const setup = (amounts: number[], out: number[] = []) => {
      const db = memoryD1()
      amounts.forEach((usd, k) => {
        const i = k + 1
        user(db, `u${i}`)
        account(db, `key-${i}`, `u${i}`, 8453, addr(i))
        latest(db, 8453, `key-${i}`, { idle: 610 * USDC, lp: 0, vault: 0 })
        daily(db, '2026-11-05', 8453, `key-${i}`, { total: usd * USDC, idle: 0, lp: 0 })
        if (out[k]) daily(db, '2026-11-06', 8453, `key-${i}`, { total: 10 * USDC, idle: 0, lp: 0 })
        carried(db, 8453, `key-${i}`)
        const at = Date.parse('2026-11-05T01:00:00.000Z') / 1000
        db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (8453, 'key-${i}', 'in:${i}', 'in', ${at}, ${usd * USDC}, 'x')`)
        if (out[k]) db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (8453, 'key-${i}', 'out:${i}', 'out', ${at + 86_400}, ${out[k]! * USDC}, 'x')`)
        db.raw.exec(`INSERT INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (8453, 'key-${i}', 1, 100, '[]', '[]', 'x')`)
      })
      return db
    }
    // Three funded owners, one whose own net deposited is a cent: only two stand behind the sum, so it is withheld.
    expect(guardStats(await statsInput(setup([600, 600, 0.01]), NOW)).snapshots.netDeposited).toBeUndefined()
    expect(guardStats(await statsInput(setup([600, 600, 600]), NOW)).snapshots.netDeposited?.value).toBe(1800)
    // One owner took out more than they sent in (gains withdrawn): withheld, never a sum that hides it.
    expect(guardStats(await statsInput(setup([600, 600, 600, 100], [0, 0, 0, 150]), NOW)).snapshots.netDeposited).toBeUndefined()
  })

  test('S02: no account key, address, user id or owner count in the body', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    h.env.DB = platform(5)
    const raw = await (await h.request('/api/stats')).text()
    for (let i = 1; i <= 5; i++) for (const s of [`key-${i}`, `mon-${i}`, addr(i), `"u${i}"`]) expect(raw).not.toContain(s)
    expect(raw).not.toMatch(/owners|not counted|NOT_COUNTED/i)
  })

  test('every figure counts every chain: a chain with accounts but no read hides the snapshots', async () => {
    const db = platform(5)
    db.raw.exec('DELETE FROM account_snapshot_latest WHERE chain_id = 143')
    const v = guardStats(await statsInput(db, NOW))
    expect(v.snapshots.totalDeposits).toBeUndefined()
    expect(v.distributions.byChain).toBeUndefined()
    expect(v.snapshots.totalAccounts?.value).toBe(5)
  })

  test('a funded row older than 1 h hides the snapshot figures; a row without the token split hides D1, D3 and S10 only', async () => {
    const stale = platform(5)
    stale.raw.exec(`UPDATE account_snapshot_latest SET read_at = '2026-11-06T17:00:00.000Z' WHERE account_key = 'key-1'`)
    expect(guardStats(await statsInput(stale, NOW)).snapshots.totalDeposits).toBeUndefined()
    const noSplit = platform(5)
    noSplit.raw.exec(`UPDATE account_snapshot_latest SET tokens_json = NULL WHERE account_key = 'key-2'`)
    const v = guardStats(await statsInput(noSplit, NOW))
    expect(v.snapshots.totalDeposits?.value).toBe(3150)
    expect(v.distributions.byToken).toBeUndefined()
    expect(v.distributions.byPlace).toBeUndefined()
    expect(v.snapshots.inStablecoins).toBeUndefined()
  })

  test('S17: two owners: nothing about their money is published', async () => {
    const v = guardStats(await statsInput(platform(2), NOW))
    expect(v.snapshots.totalDeposits).toBeUndefined()
    expect(v.snapshots.largestAccount).toBeUndefined()
    expect(v.distributions).toEqual({})
  })

  test('test accounts are in no figure', async () => {
    const db = platform(5)
    user(db, 'ut')
    account(db, 'key-test', 'ut', 8453, addr(99), 'prod', 1)
    latest(db, 8453, 'key-test', { idle: 9999 * USDC, lp: 0, vault: 0 })
    const v = guardStats(await statsInput(db, NOW))
    expect(v.snapshots.totalDeposits?.value).toBe(3150)
    expect(v.snapshots.totalAccounts?.value).toBe(5)
  })
})

describe('days: T1, T2, T3 and S6 from account_daily', () => {
  test('a day counts once every chain is known; earned = accrued change + collected; APR over the average working capital', async () => {
    const db = platform(5)
    for (let d = 1; d <= 6; d++) {
      const day = `2026-11-0${d}`
      for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesOpen: 0, feesClose: 0.05 * USDC, collected: d % 2 ? 0.01 * USDC : null })
      if (d >= 3) for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    const v = guardStats(await statsInput(db, NOW))
    expect(v.series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual([['2026-11-03', 1650], ['2026-11-04', 1650], ['2026-11-05', 1650]])
    expect(v.series.earnedPerDay?.at(-1)).toEqual({ day: '2026-11-05', usd: 0.3, collectedUsd: 0.05 })
    // Closed days only, from the first day every chain with accounts has rows (Monad from the 3rd here).
    expect(v.series.apr?.all.map((p) => p.day)).toEqual(['2026-11-03', '2026-11-04', '2026-11-05'])
    // 5 × 0.06 earned on 5 × 200 working: 0.03 % a day, 10.95 % a year.
    expect(v.series.apr?.all[0]?.apr).toBe(11)
    expect(v.snapshots.apr7d).toBeUndefined() // only 3 closed days with every chain known
  })

  test('vault money without vault yield in the ledger leaves the day incomplete', async () => {
    const db = platform(5)
    for (let i = 1; i <= 5; i++) daily(db, '2026-11-05', 8453, `key-${i}`, { total: 600 * USDC, idle: 100 * USDC, lp: 200 * USDC })
    for (let i = 1; i <= 3; i++) daily(db, '2026-11-05', 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    expect(guardStats(await statsInput(db, NOW)).series.apr).toBeUndefined()
    // The backfill's full-day vault yield completes the day (and is used instead of ledger rows).
    for (let i = 1; i <= 5; i++) db.raw.exec(`INSERT INTO stats_vault_daily (day, chain_id, account_key, usd) VALUES ('2026-11-05', 8453, 'key-${i}', ${0.1 * USDC})`)
    const v = guardStats(await statsInput(db, NOW))
    expect(v.series.earnedPerDay).toEqual([{ day: '2026-11-05', usd: 0.5, collectedUsd: 0 }])
  })

  /** Days 1..lastDay of Nov: Base (5 accounts, no vault) and Monad every day; `gap` has no rows, `vaultFrom` days hold unpriced vault money. */
  function history(lastDay: number, o: { gap?: number; vaultFrom?: number }) {
    const db = platform(5)
    for (let d = 1; d <= lastDay; d++) {
      if (d === o.gap) continue
      const day = `2026-11-${String(d).padStart(2, '0')}`
      const vault = o.vaultFrom !== undefined && d >= o.vaultFrom ? 300 : 0
      for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: (300 + vault) * USDC, idle: 100 * USDC, lp: 200 * USDC, feesOpen: 0, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    return db
  }
  const LATER = new Date('2026-11-14T10:00:00.000Z')

  test('an incomplete last closed day is dropped; the days before it, and the 7-day APR, still show', async () => {
    // 1..12 Nov; the 12th has vault money and no priced vault yield (ticket otto/mamoru#404).
    const db = history(12, { vaultFrom: 12 })
    const input = await statsInput(db, LATER)
    const v = guardStats(input)
    expect(v.series.totalDeposits?.at(0)?.day).toBe('2026-11-01')
    expect(v.series.totalDeposits?.at(-1)?.day).toBe('2026-11-11')
    expect(v.series.earnedPerDay?.at(-1)?.day).toBe('2026-11-11')
    expect(v.series.apr?.all.at(-1)).toMatchObject({ day: '2026-11-11' })
    expect(v.series.apr?.all.at(-1)?.apr7d).toBeDefined()
    expect(input.snapshots.apr7d?.complete).toBe(true)
    expect(Number.isFinite(input.snapshots.apr7d?.value)).toBe(true)
  })

  test('served route: GET /api/stats with 12 Nov incomplete still serves the three series', async () => {
    const h = harness(() => LATER, { statsCache: () => null })
    h.env.DB = history(12, { vaultFrom: 12 })
    const res = await h.request('/api/stats')
    expect(res.status).toBe(200)
    const v = (await res.json()) as StatsView
    expect(v.series.totalDeposits?.length).toBe(11)
    expect(v.series.earnedPerDay?.length).toBe(11)
    expect(v.series.apr?.all.length).toBe(11)
    expect(v.series.apr?.all.at(-1)?.apr7d).toBeDefined()
  })

  test('a day with no rows inside the history is left out alone (#474: the days before it stay); the 7-day APR averages the days around it (#518)', async () => {
    const db = history(11, { gap: 4 })
    const v = guardStats(await statsInput(db, LATER))
    expect(v.series.totalDeposits?.map((p) => p.day)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'])
    const apr = v.series.apr?.all ?? []
    // 4 Nov has no point (the series does not span 7 days yet); from 7 Nov each 7-day figure has at least 4 days.
    expect(apr.some((p) => p.day === '2026-11-04')).toBe(false)
    expect(apr.filter((p) => p.apr7d !== undefined).map((p) => p.day)).toEqual(['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'])
  })

  test('#518: S6b over 30 days with one day without rows inside: averaged over 29 days, and the view says so', async () => {
    const db = platform(5)
    for (let d = 0; d < 31; d++) {
      if (d === 10) continue
      const day = new Date(Date.parse('2026-10-14T00:00:00.000Z') + d * 86_400_000).toISOString().slice(0, 10)
      for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesOpen: 0, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    const input = await statsInput(db, LATER)
    expect(input.snapshots.apr30d?.complete).toBe(true)
    expect(input.snapshots.apr30d?.value).toBeCloseTo(9.1, 0)
    expect(input.aprWindow).toEqual({ apr30d: { days: 29, of: 30, min: 15 } })
    expect(input.snapshots.apr7d?.complete).toBe(true)
  })

  test('S6b: the 30-day APR needs 30 valid days; "since" is the first day of the history', async () => {
    const days = (n: number) => {
      const db = platform(5)
      for (let d = 0; d < n; d++) {
        const day = new Date(Date.parse('2026-10-14T00:00:00.000Z') + d * 86_400_000).toISOString().slice(0, 10)
        for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesOpen: 0, feesClose: 0.05 * USDC })
        for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
      }
      return db
    }
    // 14 Oct .. 13 Nov: 31 closed days before LATER (14 Nov).
    const input = await statsInput(days(31), LATER)
    expect(input.snapshots.apr30d?.complete).toBe(true)
    // 5 × 0.05 earned a day on 5 × ~200 working: ~9.1 % a year (the reads are older than LATER, so the guard is not run here).
    expect(input.snapshots.apr30d?.value).toBeCloseTo(9.1, 0)
    expect(input.snapshots.apr30d?.owners.size).toBe(5)
    expect(input.since).toBe('2026-10-14')
    // 29 closed days: withheld, the 7-day figure still shows.
    const short = await statsInput(days(29), new Date('2026-11-12T10:00:00.000Z'))
    expect(short.snapshots.apr30d?.complete).toBe(false)
    expect(short.snapshots.apr7d?.complete).toBe(true)
  })

  test('more than three incomplete trailing days: the charts end at the last known day; the 7-day figure for now is withheld', async () => {
    const db = history(12, { vaultFrom: 8 })
    const input = await statsInput(db, LATER)
    const v = guardStats(input)
    expect(v.series.totalDeposits?.at(-1)?.day).toBe('2026-11-07')
    expect(v.series.earnedPerDay?.at(-1)?.day).toBe('2026-11-07')
    expect(v.series.apr?.all.at(-1)?.day).toBe('2026-11-07')
    expect(input.snapshots.apr7d?.complete).toBe(false)
    expect(v.snapshots.apr7d).toBeUndefined()
    expect(v.snapshots.apr30d).toBeUndefined()
  })
})

describe('pure pieces', () => {
  test('rowExposure splits fees by leg and puts the vault in USDC', () => {
    const e = rowExposure({ account_key: 'k', chain_id: 8453, total_usdc: 610, idle_usdc: 0, lp_usdc: 100, fees_usdc: 10, owed_usdc: 0, read_at: READ, block: 1, tokens_json: null, positions_json: JSON.stringify([{ token0: 'WETH', token1: 'USDC', valueUsdc: '100', value0Usdc: '40', value1Usdc: '60', feesUsdc: '10', owedUsdc: '0' }]) })!
    expect(Object.fromEntries(e.byToken)).toEqual({ WETH: 44, USDC: 566 })
    expect(Object.fromEntries(e.byPlace)).toEqual({ 'Volatile pairs': 110, 'Stable vaults': 500 })
  })
  test('bitcoin held on purpose is its own place, not idle; never more than the idle it is part of (otto/mamoru#618, spec 020 HB-23)', () => {
    const row = { account_key: 'k', chain_id: 8453, total_usdc: 1_000, idle_usdc: 310, lp_usdc: 0, fees_usdc: 0, owed_usdc: 0, read_at: READ, block: 1, tokens_json: JSON.stringify({ USDC: '10', cbBTC: '300' }), positions_json: '[]' }
    expect(Object.fromEntries(rowExposure({ ...row, held: 'hold:cbBTC' })!.byPlace)).toEqual({ 'Held bitcoin': 300, Idle: 10, 'Stable vaults': 690 })
    expect(Object.fromEntries(rowExposure({ ...row, held: 'hold:cbBTC' })!.byToken)).toEqual({ USDC: 700, cbBTC: 300 })
    expect(Object.fromEntries(rowExposure({ ...row, idle_usdc: 299, held: 'hold:cbBTC', tokens_json: JSON.stringify({ cbBTC: '300' }) })!.byPlace)).toEqual({ 'Held bitcoin': 299, 'Stable vaults': 701 })
    expect(Object.fromEntries(rowExposure(row)!.byPlace)).toEqual({ Idle: 310, 'Stable vaults': 690 })
  })
  test('in flight: counted once on the destination chain; a transfer both reads hold is taken out once', () => {
    const rows = new Map([['8453:b', { block: 150 }], ['143:s', { block: 900 }]])
    const at = (c: number, k: string) => rows.get(`${c}:${k}`) as never
    const t = (direction: string, state: string, burn_block: number | null, minted_block: number | null) => ({ id: 'x', direction, account_key: 'b', amount_usdc: 50, state, burn_block, minted_block })
    expect(inFlightNow([t('out', 'burned', 100, null)], at, () => 's').moves).toEqual([{ baseKey: 'b', chainId: 143, amount: 50 }])
    expect(inFlightNow([t('home', 'burned', 800, null)], at, () => 's').moves).toEqual([{ baseKey: 'b', chainId: 8453, amount: 50 }])
    expect(inFlightNow([t('out', 'minted', 100, 800)], at, () => 's').moves).toEqual([])
    rows.set('8453:b', { block: 90 })
    expect(inFlightNow([t('out', 'minted', 100, 800)], at, () => 's').moves).toEqual([{ baseKey: 'b', chainId: 143, amount: -50 }])
  })

})

describe('review fixes', () => {
  test('dust owners do not count: two $0.01 sleeves do not unmask a single Monad owner', async () => {
    const db = memoryD1()
    for (let i = 1; i <= 5; i++) {
      user(db, `u${i}`)
      account(db, `key-${i}`, `u${i}`, 8453, addr(i))
      latest(db, 8453, `key-${i}`, { idle: 100 * USDC, lp: 200 * USDC, vault: 300 * USDC })
      account(db, `mon-${i}`, `u${i}`, 143, addr(i))
      latest(db, 143, `mon-${i}`, { idle: i === 1 ? 500 * USDC : i <= 3 ? 10_000 : 0, lp: 0, vault: 0 })
    }
    const v = guardStats(await statsInput(db, NOW))
    // otto/mamoru#455: the split is not under the owner guard; Monad's one funded owner shows as Monad.
    expect(v.distributions.byChain?.map((x) => x.key)).toEqual(['Base', 'Monad'])
    expect(v.snapshots.totalDeposits?.value).toBe(3500)
  })

  test('an account the operator never read holds nothing; any stale read, even of $0, hides the snapshot figures', async () => {
    const db = platform(5)
    user(db, 'u9')
    account(db, 'key-9', 'u9', 8453, addr(9))
    expect(guardStats(await statsInput(db, NOW)).snapshots.totalDeposits?.value).toBe(3150)
    latest(db, 8453, 'key-9', { idle: 0, lp: 0, vault: 0, readAt: '2026-11-06T12:00:00.000Z' })
    expect(guardStats(await statsInput(db, NOW)).snapshots.totalDeposits).toBeUndefined()
  })

  test('a Monad sleeve nobody reads after its money went home does not withhold any figure or series (30 Nov outage)', async () => {
    const db = platform(5)
    // mon-1's owner went home: the minted return is on Base; the sleeve's last read (with money) is two days old.
    db.raw.exec(`UPDATE account_snapshot_latest SET read_at = '2026-11-04T12:00:00.000Z' WHERE account_key = 'mon-1'`)
    db.raw.exec(`INSERT INTO yield_ledger_bridges (id, direction, account_key, amount_usdc, state, burn_block, minted_block, env, updated_at) VALUES ('h1', 'home', 'key-1', ${50 * USDC}, 'minted', 900, 120, 'prod', '${READ}')`)
    // mon-2 holds nothing and is not read any more either.
    db.raw.exec(`UPDATE account_snapshot_latest SET read_at = '2026-11-04T12:00:00.000Z', idle_usdc = 0, total_usdc = 0 WHERE account_key = 'mon-2'`)
    for (const day of ['2026-11-03', '2026-11-04', '2026-11-05']) {
      for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) if (day === '2026-11-03' || i === 3) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    const v = guardStats(await statsInput(db, NOW))
    expect(v.snapshots.totalDeposits?.value).toBe(3050) // 5 × 600 on Base + mon-3's 50; mon-1's last read is not counted
    expect(v.distributions.byToken).toBeDefined()
    expect(v.series.totalDeposits?.at(-1)?.day).toBe('2026-11-05')
  })

  test('otto/mamoru#619: an emptied sleeve the operator still reads (a fresh 0) counts like one nobody reads', async () => {
    const figures = async (readAt: string, left = 0) => {
      const db = platform(5)
      db.raw.exec(`UPDATE account_snapshot_latest SET read_at = '${readAt}', idle_usdc = ${left}, lp_usdc = 0, total_usdc = ${left}, positions_json = '[]', tokens_json = '{}' WHERE account_key = 'mon-1'`)
      return guardStats(await statsInput(db, NOW)).snapshots
    }
    const fresh = await figures(READ)
    expect(fresh.totalDeposits?.value).toBe(3100)
    expect(fresh).toEqual(await figures('2026-11-04T12:00:00.000Z'))
    // Under a cent the writer keeps no history of it either: the same limit on both sides.
    expect(await figures(READ, 9_999)).toEqual(fresh)
  })

  test('a minted return smaller than the sleeve\'s last read does not close it', async () => {
    const db = platform(5)
    db.raw.exec(`UPDATE account_snapshot_latest SET read_at = '2026-11-04T12:00:00.000Z' WHERE account_key = 'mon-1'`)
    db.raw.exec(`INSERT INTO yield_ledger_bridges (id, direction, account_key, amount_usdc, state, burn_block, minted_block, env, updated_at) VALUES ('h1', 'home', 'key-1', ${20 * USDC}, 'minted', 900, 120, 'prod', '${READ}')`)
    expect(guardStats(await statsInput(db, NOW)).snapshots.totalDeposits).toBeUndefined()
  })

  test('a stale Monad sleeve still holding money with no return home keeps the snapshot withheld, not the series', async () => {
    const db = platform(5)
    db.raw.exec(`UPDATE account_snapshot_latest SET read_at = '2026-11-04T12:00:00.000Z' WHERE account_key = 'mon-1'`)
    for (let i = 1; i <= 5; i++) daily(db, '2026-11-03', 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC })
    for (let i = 1; i <= 3; i++) daily(db, '2026-11-03', 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    const v = guardStats(await statsInput(db, NOW))
    expect(v.snapshots.totalDeposits).toBeUndefined()
    expect(v.series.totalDeposits?.at(-1)?.day).toBe('2026-11-03')
  })

  // otto/mamoru#589: one account without a row on a day never drops that day from the global series.
  const DAYS = ['2026-11-03', '2026-11-04', '2026-11-05']
  function fiveDays(skip: (i: number, day: string) => boolean = () => false) {
    const db = platform(5)
    for (const day of DAYS) {
      for (let i = 1; i <= 5; i++) if (!skip(i, day)) daily(db, day, 8453, `key-${i}`, { total: (300 + i) * USDC, idle: (100 + i) * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    return db
  }

  test('all accounts present: every day is drawn from every account', async () => {
    const input = await statsInput(fiveDays(), NOW)
    const v = guardStats(input)
    expect(v.series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual(DAYS.map((d) => [d, 1665]))
    expect(v.series.earnedPerDay?.map((p) => [p.day, p.usd])).toEqual(DAYS.map((d) => [d, 0.25]))
    expect(v.series.apr?.all.map((p) => p.day)).toEqual(DAYS)
  })

  test('one account missing a day: the day is still drawn, its last close carried into Total value, its earnings left out', async () => {
    const input = await statsInput(fiveDays((i, day) => i === 2 && day === '2026-11-04'), NOW)
    const v = guardStats(input)
    // Total value: key-2 carries its 3 Nov close (302) into 4 Nov, so the line has no hole and no dip.
    expect(v.series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual(DAYS.map((d) => [d, 1665]))
    // Earned per day and APR on 4 Nov come from the four accounts that reported.
    expect(v.series.earnedPerDay?.map((p) => [p.day, p.usd])).toEqual([['2026-11-03', 0.25], ['2026-11-04', 0.2], ['2026-11-05', 0.25]])
    expect(v.series.apr?.all.map((p) => p.day)).toEqual(DAYS)
    const day4 = input.apr.all.find((d) => d.day === '2026-11-04')!
    expect(day4.complete).toBe(true)
    expect(day4.owners.size).toBe(4)
  })

  test('a closed day is published only an hour after it closed, carried account or not (a late write could still fill it)', async () => {
    for (const db of [fiveDays(), fiveDays((i, day) => i === 2 && day === '2026-11-05')]) {
    const early = guardStats(await statsInput(db, new Date('2026-11-06T00:30:00.000Z')))
    expect(early.series.totalDeposits?.map((p) => p.day)).toEqual(['2026-11-03', '2026-11-04'])
    const later = guardStats(await statsInput(db, new Date('2026-11-06T01:00:00.000Z')))
    expect(later.series.totalDeposits?.map((p) => p.day)).toEqual(DAYS)
    }
  })

  test('an account that starts later is not expected before its first row, and is counted from it', async () => {
    const input = await statsInput(fiveDays((i, day) => i === 5 && day < '2026-11-05'), NOW)
    const v = guardStats(input)
    expect(v.series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual([['2026-11-03', 1360], ['2026-11-04', 1360], ['2026-11-05', 1665]])
    expect(v.series.earnedPerDay?.map((p) => p.usd)).toEqual([0.2, 0.2, 0.25])
  })

  test('an account whose rows stopped with money in its last close is carried; the latest read does not change a settled day', async () => {
    const db = fiveDays((i, day) => i === 3 && day > '2026-11-03')
    const before = guardStats(await statsInput(db, NOW)).series.totalDeposits?.map((p) => [p.day, p.usd])
    expect(before).toEqual(DAYS.map((d) => [d, 1665]))
    // Its balance read now drops to nothing: the days already settled keep the carried close.
    db.raw.exec(`UPDATE account_snapshot_latest SET idle_usdc = 0, lp_usdc = 0, total_usdc = 0, positions_json = '[]', tokens_json = '{}' WHERE account_key = 'key-3'`)
    expect(guardStats(await statsInput(db, NOW)).series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual(before)
  })

  test('an account whose rows stopped at a close under $1 is not carried', async () => {
    const db = fiveDays((i, day) => i === 3 && day > '2026-11-03')
    db.raw.exec(`UPDATE account_daily SET total_close_usdc = ${0.5 * USDC}, idle_close_usdc = ${0.5 * USDC}, lp_close_usdc = 0, fees_close_usdc = 0 WHERE account_key = 'key-3'`)
    expect(guardStats(await statsInput(db, NOW)).series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual([['2026-11-03', 1363], ['2026-11-04', 1362], ['2026-11-05', 1362]])
  })

  test('a Monad sleeve missing a day is not carried (its money usually went home)', async () => {
    const db = platform(5)
    for (const day of DAYS) {
      for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: (300 + i) * USDC, idle: (100 + i) * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) if (i !== 1 || day !== '2026-11-04') daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    expect(guardStats(await statsInput(db, NOW)).series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual([['2026-11-03', 1665], ['2026-11-04', 1615], ['2026-11-05', 1665]])
  })

  test('a Base account is carried at most 2 days after its last row: missing 1 or 2 days carried, the 3rd not', async () => {
    const db = platform(5)
    for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']) {
      for (let i = 1; i <= 5; i++) if (i !== 3 || day === '2026-11-01') daily(db, day, 8453, `key-${i}`, { total: (300 + i) * USDC, idle: (100 + i) * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    expect(guardStats(await statsInput(db, NOW)).series.totalDeposits?.map((p) => [p.day, p.usd])).toEqual([
      ['2026-11-01', 1665], ['2026-11-02', 1665], ['2026-11-03', 1665], ['2026-11-04', 1362], ['2026-11-05', 1362],
    ])
  })

  test('earned figures are raw USDC from earned.ts: $1.50 of income and $0.30 accrued per account', async () => {
    const db = platform(5)
    db.raw.exec("UPDATE account_snapshot_latest SET fees_usdc = 300000, total_usdc = total_usdc + 300000")
    for (const k of ['key-1', 'key-2', 'key-3', 'key-4', 'key-5']) db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('0x${k}:1', 8453, '${k}', 'prod', 'harvest', ${Date.parse('2026-11-05T10:00:00Z') / 1000}, NULL, 1500000, '${READ}')`)
    const v = guardStats(await statsInput(db, NOW))
    expect(v.snapshots.totalEarned?.value).toBe(9.9) // 5 × (1.50 + 0.30) on Base + 3 × 0.30 accrued on Monad
  })

  test('the collected part of a day goes out only with 3 collectors', async () => {
    const db = platform(5)
    for (let i = 1; i <= 5; i++) daily(db, '2026-11-05', 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC, collected: i === 1 ? 412 * USDC : null })
    for (let i = 1; i <= 3; i++) daily(db, '2026-11-05', 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    const v = guardStats(await statsInput(db, NOW))
    expect(v.series.earnedPerDay).toEqual([{ day: '2026-11-05', usd: 412.25 }])
  })
})

describe('GET /api/stats reads the view the cron stored', () => {
  test('a stored view younger than 15 min is served as stored, without building it again', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - 60_000))
    // Money added after the build is not read: the request served the stored row.
    latest(db, 8453, 'key-99', { idle: 1000 * USDC, lp: 0, vault: 0 })
    const v = (await (await h.request('/api/stats')).json()) as StatsView
    expect(v.snapshots.totalDeposits?.value).toBe(3150)
  })

  test('a stored view older than 15 min is served at once and built again after the answer (#595)', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - (STORED_TTL_S + 60) * 1000))
    user(db, 'u6')
    account(db, 'key-6', 'u6', 8453, addr(6))
    latest(db, 8453, 'key-6', { idle: 100 * USDC, lp: 200 * USDC, vault: 300 * USDC })
    // The answer is the stored view: the request does not wait for the build.
    const first = await h.request('/api/stats')
    expect(((await first.json()) as StatsView).snapshots.totalDeposits?.value).toBe(3150)
    // No cache may keep it: it could outlive the hour A1 allows.
    expect(first.headers.get('cache-control')).toBe('no-store')
    expect(statsRebuild()).not.toBeNull()
    await statsRebuild()
    const row = db.raw.query('SELECT built_ms FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { built_ms: number }
    expect(row.built_ms).toBe(NOW.getTime())
    // The next request reads the view built in the background.
    const v = (await (await h.request('/api/stats')).json()) as StatsView
    expect(v.snapshots.totalDeposits?.value).toBe(3750)
  })

  test('requests while the background build runs start no second build (#595)', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - (STORED_TTL_S + 60) * 1000))
    await h.request('/api/stats')
    const building = statsRebuild()
    await h.request('/api/stats')
    expect(statsRebuild()).toBe(building)
    await building
  })

  test('a stored view older than an hour is not served: the request builds and stores its own (#595, A1)', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - STALE_SERVE_MS - 60_000))
    user(db, 'u6')
    account(db, 'key-6', 'u6', 8453, addr(6))
    latest(db, 8453, 'key-6', { idle: 100 * USDC, lp: 200 * USDC, vault: 300 * USDC })
    const v = (await (await h.request('/api/stats')).json()) as StatsView
    expect(v.snapshots.totalDeposits?.value).toBe(3750)
    expect(statsRebuild()).toBeNull()
    const row = db.raw.query('SELECT built_ms FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { built_ms: number }
    expect(row.built_ms).toBe(NOW.getTime())
  })

  test('an older build never overwrites a newer stored view', async () => {
    const db = platform(5)
    await refreshStatsView(db, NOW)
    await refreshStatsView(db, new Date(NOW.getTime() - 60_000))
    const row = db.raw.query('SELECT built_ms FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { built_ms: number }
    expect(row.built_ms).toBe(NOW.getTime())
  })

  test('a newer view the cron stored while the request was building is the one served', async () => {
    const db = platform(5)
    const h = harness(() => NOW, { statsCache: () => null })
    h.env.DB = db
    // Older than an hour, so the request builds on its own (a younger one is served while it builds in the background).
    await refreshStatsView(db, new Date(NOW.getTime() - STALE_SERVE_MS - 60_000))
    // The cron's newer build lands after the request read the stale row and before it stores its own.
    const prepare = db.prepare.bind(db)
    let reads = 0
    db.prepare = ((sql: string) => {
      if (sql.startsWith('SELECT view_json') && ++reads === 1) {
        const stmt = prepare(sql)
        // The read binds the build's shape: the hook sits on the bound statement's first().
        return { ...stmt, bind: (...args: Parameters<typeof stmt.bind>) => { const bound = stmt.bind(...args); return { ...bound, first: async () => {
          const row = await bound.first()
          db.raw.exec(`INSERT INTO stats_views (shape, view_json, built_ms) VALUES ('${STATS_VIEW_SHAPE}', '{"dataAsOf":null,"snapshots":{},"distributions":{},"series":{},"shape":"${STATS_VIEW_SHAPE}"}', ${NOW.getTime() + 1000}) ON CONFLICT (shape) DO UPDATE SET view_json = excluded.view_json, built_ms = excluded.built_ms`)
          return row
        } } } }
      }
      return prepare(sql)
    }) as typeof db.prepare
    const v = (await (await h.request('/api/stats')).json()) as StatsView
    expect(v.snapshots.totalDeposits).toBeUndefined()
  })
})

// otto/mamoru#518: the APR card came and went on beta. Beta and production share D1, so both crons wrote the one stored
// view; production's build (before 646e90e) had no apr30d, and beta served whichever view was written last.
describe('GET /api/stats: a view another build stored (#518)', () => {
  test('reproduced: a view without apr30d stored by an older build is not served; the request builds its own', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    // What the older build's cron stored a minute ago: no shape, no apr30d, its own total.
    const older = { dataAsOf: READ, snapshots: { totalDeposits: { value: 1, dataAsOf: READ } }, distributions: {}, series: {} }
    db.raw.exec(`INSERT INTO stats_views (shape, view_json, built_ms) VALUES ('${STATS_VIEW_SHAPE}', '${JSON.stringify(older)}', ${NOW.getTime() - 60_000})`)
    const v = (await (await h.request('/api/stats')).json()) as StatsView & { shape?: string }
    expect(v.snapshots.totalDeposits?.value).toBe(3150)
    // The shape is how the row says which build wrote it; it never reaches the public view.
    expect(v.shape).toBeUndefined()
    const row = db.raw.query('SELECT view_json FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { view_json: string }
    expect(JSON.parse(row.view_json).shape).toBe(STATS_VIEW_SHAPE)
  })
  test('a view of this build\'s shape is served as stored', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - 60_000))
    latest(db, 8453, 'key-99', { idle: 1000 * USDC, lp: 0, vault: 0 })
    const v = (await (await h.request('/api/stats')).json()) as StatsView & { shape?: string }
    expect(v.snapshots.totalDeposits?.value).toBe(3150)
    expect(v.shape).toBeUndefined()
  })
  test('which guard withheld each figure: the APR run of valid days, too few owners, a stale read', () => {
    const owners = (n: number) => new Set(Array.from({ length: n }, (_, i) => `u${i}`))
    const fresh = { value: 10, owners: owners(5), complete: true, dataAsOf: READ }
    const report = withheldReport({
      now: NOW,
      snapshots: {
        totalDeposits: fresh,
        apr30d: { ...fresh, complete: false, value: Number.NaN, note: 'run 27 of 30 days' },
        apr7d: { ...fresh, owners: owners(2) },
        earned24h: { ...fresh, dataAsOf: '2026-11-06T17:30:00.000Z' },
      },
      distributions: {},
      apr: { all: [] },
      earnedPerDay: [],
      totalDeposits: [],
    })
    expect(report.totalDeposits).toBeUndefined()
    expect(report.apr30d).toBe('incomplete (run 27 of 30 days)')
    expect(report.apr7d).toBe('owners (2)')
    expect(report.earned24h).toBe('stale')
    expect(report.largestAccount).toBe('missing')
    expect(withheldWhy({ ...fresh, value: -1 }, NOW)).toBe('negative')
    expect(withheldWhy(fresh, NOW)).toBeNull()
  })
})

// otto/mamoru#518 (prototype v26e): a withheld figure keeps its last published value, dated, instead of going blank.
describe('GET /api/stats: the last published value of a withheld figure (#518, v26e)', () => {
  const OLD = '2026-11-05T12:38:00.000Z'
  test('the row keeps the last value of each figure, carried from a row of this build\'s shape', async () => {
    const db = platform(5)
    // A row this build's shape stored yesterday, when the 30-day APR was published.
    const earlier = { dataAsOf: OLD, snapshots: { apr30d: { value: 24.6, dataAsOf: OLD } }, distributions: {}, series: {}, shape: STATS_VIEW_SHAPE }
    db.raw.exec(`INSERT INTO stats_views (shape, view_json, built_ms) VALUES ('${STATS_VIEW_SHAPE}', '${JSON.stringify(earlier)}', ${NOW.getTime() - 86_400_000})`)
    await refreshStatsView(db, NOW)
    const row = JSON.parse((db.raw.query('SELECT view_json FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { view_json: string }).view_json) as StatsView
    expect(row.snapshots.apr30d).toBeUndefined()
    expect(row.last?.apr30d).toEqual({ value: 24.6, dataAsOf: OLD })
    // What is published now is its own last value too.
    expect(row.last?.totalDeposits).toEqual(row.snapshots.totalDeposits)
    // The next build carries it again.
    await refreshStatsView(db, new Date(NOW.getTime() + 600_000))
    const next = JSON.parse((db.raw.query('SELECT view_json FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { view_json: string }).view_json) as StatsView
    expect(next.last?.apr30d).toEqual({ value: 24.6, dataAsOf: OLD })
  })
  test('review r6: a row of another shape (an older build) gives nothing to `last`, neither its figures nor its own `last`', async () => {
    const db = platform(5)
    // An older build published an APR this build withholds on purpose; another shape's `last` is not trusted either.
    const older = { dataAsOf: OLD, snapshots: { apr30d: { value: 24.6, dataAsOf: OLD } }, last: { apr7d: { value: 30, dataAsOf: OLD } }, distributions: {}, series: {} }
    db.raw.exec(`INSERT INTO stats_views (shape, view_json, built_ms) VALUES ('${STATS_VIEW_SHAPE}', '${JSON.stringify(older)}', ${NOW.getTime() - 86_400_000})`)
    await refreshStatsView(db, NOW)
    const row = JSON.parse((db.raw.query('SELECT view_json FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { view_json: string }).view_json) as StatsView
    expect(row.last?.apr30d).toBeUndefined()
    expect(row.last?.apr7d).toBeUndefined()
    expect(row.last?.totalDeposits).toEqual(row.snapshots.totalDeposits)
  })
  test('served: `last` names only the figures withheld now; a figure gone stale moves there with its time', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - 60_000))
    const v = (await (await h.request('/api/stats')).json()) as StatsView
    expect(v.snapshots.totalDeposits?.value).toBe(3150)
    expect(v.last?.totalDeposits).toBeUndefined()
    expect(Object.keys(v.last ?? {})).not.toContain('totalDeposits')
    const stale = '2026-11-06T17:00:00.000Z'
    const view: StatsView = { dataAsOf: READ, snapshots: { totalDeposits: { value: 10, dataAsOf: READ }, earned24h: { value: 1.5, dataAsOf: stale } }, last: { apr30d: { value: 24.6, dataAsOf: OLD }, totalDeposits: { value: 9, dataAsOf: OLD } }, distributions: {}, series: {} }
    const out = servedView(view, NOW)
    expect(out.snapshots).toEqual({ totalDeposits: { value: 10, dataAsOf: READ } })
    expect(out.last).toEqual({ earned24h: { value: 1.5, dataAsOf: stale }, apr30d: { value: 24.6, dataAsOf: OLD } })
    // Everything published: no `last` at all.
    expect(servedView({ ...view, snapshots: { totalDeposits: { value: 10, dataAsOf: READ } }, last: undefined }, NOW).last).toBeUndefined()
  })
  test('only well-formed figures are carried, the newest per figure', () => {
    const last = lastPublished(
      { apr30d: { value: 20, dataAsOf: OLD } },
      { apr30d: { value: 21, dataAsOf: READ }, earned24h: { value: Number.NaN, dataAsOf: READ }, totalEarned: { value: -1, dataAsOf: READ } },
      { apr30d: { value: 19, dataAsOf: '2026-10-01T00:00:00.000Z' }, largestAccount: { value: 5, dataAsOf: 'not a date' } },
    )
    expect(last).toEqual({ apr30d: { value: 21, dataAsOf: READ } })
  })
  test('on a dataAsOf tie the later publication wins (a recomputed figure replaces the older one)', () => {
    expect(lastPublished({ apr30d: { value: 20, dataAsOf: READ } }, { apr30d: { value: 20.4, dataAsOf: READ } })).toEqual({ apr30d: { value: 20.4, dataAsOf: READ } })
  })
})

describe('storing the view: two builds that read the same row (#518, review r1)', () => {
  test('a value one build published is not dropped by an older-read build that writes after it', async () => {
    const db = platform(5)
    const OLDER = NOW.getTime() - 86_400_000
    db.raw.exec(`INSERT INTO stats_views (shape, view_json, built_ms) VALUES ('${STATS_VIEW_SHAPE}', '{"dataAsOf":null,"snapshots":{},"distributions":{},"series":{}}', ${OLDER})`)
    const A: StatsView = { dataAsOf: READ, snapshots: { apr30d: { value: 30.1, dataAsOf: READ } }, distributions: {}, series: {} }
    const B: StatsView = { dataAsOf: READ, snapshots: {}, distributions: {}, series: {} }
    // B reads the old row, then A lands before B writes.
    const prepare = db.prepare.bind(db)
    let hooked = false
    db.prepare = ((sql: string) => {
      const stmt = prepare(sql)
      if (!hooked && sql.startsWith('SELECT view_json, built_ms')) {
        hooked = true
        return { ...stmt, bind: (...args: Parameters<typeof stmt.bind>) => { const bound = stmt.bind(...args); return { ...bound, first: async () => {
          const row = await bound.first()
          db.prepare = prepare
          await storeStatsView(db, A, NOW.getTime() - 1000)
          return row
        } } } }
      }
      return stmt
    }) as typeof db.prepare
    await storeStatsView(db, B, NOW.getTime())
    const row = db.raw.query('SELECT view_json, built_ms FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { view_json: string; built_ms: number }
    expect(row.built_ms).toBe(NOW.getTime())
    expect((JSON.parse(row.view_json) as StatsView).last?.apr30d).toEqual({ value: 30.1, dataAsOf: READ })
  })
  test('the row cannot be read: it is not replaced blind (review r2)', async () => {
    const db = platform(5)
    const A: StatsView = { dataAsOf: READ, snapshots: { apr30d: { value: 30.1, dataAsOf: READ } }, distributions: {}, series: {} }
    await storeStatsView(db, A, NOW.getTime() - 1000)
    const prepare = db.prepare.bind(db)
    db.prepare = ((sql: string) => {
      if (sql.startsWith('SELECT view_json, built_ms')) throw new Error('D1 down')
      return prepare(sql)
    }) as typeof db.prepare
    await storeStatsView(db, { ...A, snapshots: {} }, NOW.getTime())
    db.prepare = prepare
    const row = db.raw.query('SELECT view_json, built_ms FROM stats_views WHERE shape = ?').get(STATS_VIEW_SHAPE) as { view_json: string; built_ms: number }
    expect(row.built_ms).toBe(NOW.getTime() - 1000)
    expect((JSON.parse(row.view_json) as StatsView).snapshots.apr30d?.value).toBe(30.1)
  })
})
