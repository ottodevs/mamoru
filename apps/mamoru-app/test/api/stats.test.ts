import { describe, expect, test } from 'bun:test'
import type { StatsView } from '@mamoru/domain'
import { memoryD1 } from './d1.ts'
import { harness } from './helpers.ts'
import { goneHomeSleeves, inFlightNow, rowExposure, statsInput } from '../../src/api/stats/queries.ts'
import { guardStats } from '../../src/api/stats/privacy.ts'
import { refreshStatsView, STORED_TTL_S } from '../../src/api/stats/routes.ts'
import { writeLeft } from '../../src/api/yield-ledger.ts'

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
function daily(db: Db, day: string, chain: number, key: string, o: { total: number; idle: number; lp: number; feesOpen?: number; feesClose?: number; collected?: number | null; block?: number }) {
  db.raw.exec(
    `INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc, collected_usdc)
     VALUES ('${day}', ${chain}, '${key}-${chain}', '${key}', 'prod', 1, ${o.block ?? 1}, ${o.total}, ${o.total}, ${o.idle}, ${o.lp}, ${o.feesOpen ?? 0}, ${o.feesClose ?? 0}, ${o.collected ?? 'NULL'})`,
  )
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

  test('a day with no rows inside the history keeps the days after it, contiguous, and the 7-day APR is not taken across it', async () => {
    const db = history(11, { gap: 4 })
    const v = guardStats(await statsInput(db, LATER))
    expect(v.series.totalDeposits?.map((p) => p.day)).toEqual(['2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'])
    const apr = v.series.apr?.all ?? []
    expect(apr.filter((p) => p.apr7d !== undefined).map((p) => p.day)).toEqual(['2026-11-11'])
  })

  test('more than three incomplete trailing days: the data is stale and the series are withheld', async () => {
    const db = history(12, { vaultFrom: 8 })
    const input = await statsInput(db, LATER)
    const v = guardStats(input)
    expect(v.series.totalDeposits).toBeUndefined()
    expect(v.series.apr).toBeUndefined()
    expect(input.snapshots.apr7d?.complete).toBe(false)
  })
})

describe('pure pieces', () => {
  test('rowExposure splits fees by leg and puts the vault in USDC', () => {
    const e = rowExposure({ account_key: 'k', chain_id: 8453, total_usdc: 610, idle_usdc: 0, lp_usdc: 100, fees_usdc: 10, owed_usdc: 0, read_at: READ, block: 1, tokens_json: null, positions_json: JSON.stringify([{ token0: 'WETH', token1: 'USDC', valueUsdc: '100', value0Usdc: '40', value1Usdc: '60', feesUsdc: '10', owedUsdc: '0' }]) })!
    expect(Object.fromEntries(e.byToken)).toEqual({ WETH: 44, USDC: 566 })
    expect(Object.fromEntries(e.byPlace)).toEqual({ 'Volatile pairs': 110, 'Stable vaults': 500 })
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
    expect(v.distributions.byChain).toBeUndefined() // Monad backed by one real owner: merged with Base, then a one-slice split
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

  test('a gap in an account\'s daily rows leaves that day incomplete', async () => {
    const db = platform(5)
    for (const day of ['2026-11-03', '2026-11-04', '2026-11-05']) {
      for (let i = 1; i <= 5; i++) if (!(i === 2 && day === '2026-11-04')) daily(db, day, 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
    }
    expect(guardStats(await statsInput(db, NOW)).series.totalDeposits?.map((p) => p.day)).toEqual(['2026-11-05'])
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

  test('a stored view older than 15 min is built again on the request and stored', async () => {
    const h = harness(() => NOW, { statsCache: () => null })
    const db = platform(5)
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - (STORED_TTL_S + 60) * 1000))
    user(db, 'u6')
    account(db, 'key-6', 'u6', 8453, addr(6))
    latest(db, 8453, 'key-6', { idle: 100 * USDC, lp: 200 * USDC, vault: 300 * USDC })
    const v = (await (await h.request('/api/stats')).json()) as StatsView
    expect(v.snapshots.totalDeposits?.value).toBe(3750)
    const row = db.raw.query('SELECT built_ms FROM stats_view WHERE id = 1').get() as { built_ms: number }
    expect(row.built_ms).toBe(NOW.getTime())
  })

  test('an older build never overwrites a newer stored view', async () => {
    const db = platform(5)
    await refreshStatsView(db, NOW)
    await refreshStatsView(db, new Date(NOW.getTime() - 60_000))
    const row = db.raw.query('SELECT built_ms FROM stats_view WHERE id = 1').get() as { built_ms: number }
    expect(row.built_ms).toBe(NOW.getTime())
  })

  test('a newer view the cron stored while the request was building is the one served', async () => {
    const db = platform(5)
    const h = harness(() => NOW, { statsCache: () => null })
    h.env.DB = db
    await refreshStatsView(db, new Date(NOW.getTime() - (STORED_TTL_S + 60) * 1000))
    // The cron's newer build lands after the request read the stale row and before it stores its own.
    const prepare = db.prepare.bind(db)
    let reads = 0
    db.prepare = ((sql: string) => {
      if (sql.startsWith('SELECT view_json') && ++reads === 1) {
        const stmt = prepare(sql)
        return { ...stmt, bind: stmt.bind.bind(stmt), first: async () => {
          const row = await stmt.first()
          db.raw.exec(`INSERT INTO stats_view (id, view_json, built_ms) VALUES (1, '{"dataAsOf":null,"snapshots":{},"distributions":{},"series":{}}', ${NOW.getTime() + 1000}) ON CONFLICT (id) DO UPDATE SET view_json = excluded.view_json, built_ms = excluded.built_ms`)
          return row
        } }
      }
      return prepare(sql)
    }) as typeof db.prepare
    const v = (await (await h.request('/api/stats')).json()) as StatsView
    expect(v.snapshots.totalDeposits).toBeUndefined()
  })
})

describe('otto/mamoru#464: a sleeve whose money went home', () => {
  const OLD = '2026-11-03T10:00:00.000Z'
  function bridge(db: Db, id: string, key: string, amount: number, burn: number, minted: number, mintedAt: string) {
    db.raw.exec(
      `INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at)
       VALUES ('${id}', 'home', '${key}', 'prod', ${amount}, 'minted', ${burn}, '${mintedAt}', ${minted}, '${mintedAt}', '${mintedAt}')`,
    )
  }
  /** platform(5) plus u4's sleeve, last read on 3 Nov (block 500, $80), and days 1–5 Nov; the sleeve's rows end on 3 Nov. */
  function left(home: 'after-read' | 'before-read' | 'none') {
    const db = platform(5)
    account(db, 'mon-4', 'u4', 143, addr(4))
    latest(db, 143, 'mon-4', { idle: 80 * USDC, lp: 0, vault: 0, readAt: OLD, block: 500 })
    for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']) {
      for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC, block: day < '2026-11-03' ? 85 : 95 })
      for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0, block: 1000 })
      if (day <= '2026-11-03') daily(db, day, 143, 'mon-4', { total: 80 * USDC, idle: 80 * USDC, lp: 0, block: 500 })
    }
    // Burned on Monad after the sleeve's read (600 > 500) and minted on Base by the Base reads (90 <= 95, 100).
    if (home === 'after-read') bridge(db, 'home-1', 'key-4', 80 * USDC, 600, 90, '2026-11-03T10:20:00.000Z')
    // Burned before the sleeve's read: that read is after the transfer and still holds $80 of its own.
    if (home === 'before-read') bridge(db, 'home-1', 'key-4', 80 * USDC, 400, 90, '2026-11-03T09:00:00.000Z')
    return db
  }

  test('its stale read neither withholds the snapshot nor counts in any total', async () => {
    const v = guardStats(await statsInput(left('after-read'), NOW))
    expect(v.snapshots.totalDeposits?.value).toBe(3150) // Base holds the $80 now; the sleeve's old read is not added
    expect(v.snapshots.idleCapital?.value).toBe(650)
    expect(v.snapshots.largestAccount?.value).toBe(650)
    expect(v.distributions.byChain).toEqual([{ key: 'Base', usd: 3000, pct: 95.2 }, { key: 'Monad', usd: 150, pct: 4.8 }])
    expect(v.distributions.byToken).toBeDefined()
    expect(v.dataAsOf).toBe(READ)
  })

  test('the days from the mint on are complete, and the day of the mint counts the money once', async () => {
    const input = await statsInput(left('after-read'), NOW)
    expect(input.totalDeposits.map((d) => [d.day, d.usd, d.complete])).toEqual([
      ['2026-11-01', 1730, true],
      ['2026-11-02', 1730, true],
      ['2026-11-03', 1650, true], // Base's close already holds the mint, the sleeve's close is from before the burn
      ['2026-11-04', 1650, true],
      ['2026-11-05', 1650, true],
    ])
    expect(guardStats(input).series.totalDeposits?.at(-1)).toEqual({ day: '2026-11-05', usd: 1650 })
  })

  test('no home transfer: the funded stale sleeve still withholds the snapshot and leaves the days after its rows incomplete', async () => {
    const input = await statsInput(left('none'), NOW)
    expect(guardStats(input).snapshots.totalDeposits).toBeUndefined()
    expect(input.totalDeposits.filter((d) => !d.complete).map((d) => d.day)).toEqual(['2026-11-04', '2026-11-05'])
  })

  test('a transfer minted before the sleeve\'s last read does not make it gone', async () => {
    const input = await statsInput(left('before-read'), NOW)
    expect(guardStats(input).snapshots.totalDeposits).toBeUndefined()
    expect(input.totalDeposits.filter((d) => !d.complete).map((d) => d.day)).toEqual(['2026-11-04', '2026-11-05'])
  })

  test('goneHomeSleeves: only a sleeve emptied (under a cent left) by mints the Base read holds', () => {
    const row = (total: number, block: number) => ({ account_key: 's', chain_id: 143, total_usdc: total, idle_usdc: total, lp_usdc: 0, fees_usdc: 0, owed_usdc: 0, read_at: OLD, block, positions_json: '[]', tokens_json: null })
    const base = { ...row(0, 100), account_key: 'b', chain_id: 8453 }
    const t = (amount: number, burn: number, minted: number, mintedAt: string | null = '2026-11-03T10:20:00.000Z') => ({ id: `x${burn}`, direction: 'home', account_key: 'b', amount_usdc: amount, state: 'minted', burn_block: burn, minted_block: minted, minted_at: mintedAt })
    const gone = (r: ReturnType<typeof row>, bs: ReturnType<typeof t>[]) => goneHomeSleeves([r], bs, () => 'b', (c) => (c === 8453 ? base : r)).since
    expect(gone(row(80 * USDC, 500), [t(80 * USDC, 600, 90)])).toEqual(new Map([['143:s', '2026-11-03']]))
    expect(gone(row(80 * USDC + 5_000, 500), [t(80 * USDC, 600, 90)]).size).toBe(1) // half a cent of dust left
    expect(gone(row(80 * USDC, 500), [t(50 * USDC, 600, 90)]).size).toBe(0) // $30 still there
    expect(gone(row(80 * USDC, 500), [t(80 * USDC, 400, 90)]).size).toBe(0) // burned before the read
    expect(gone(row(80 * USDC, 500), [t(80 * USDC, 600, 150)]).size).toBe(0) // Base has not read the mint yet
    expect(gone(row(80 * USDC, 500), [t(80 * USDC, 600, 90, null)]).size).toBe(0) // a mint not placed in time
  })
})

describe('otto/mamoru#464: a sleeve that left Monad with nothing', () => {
  const OLD = '2026-11-03T10:00:00.000Z'
  /** platform(5) plus u4's sleeve, last read on 3 Nov with `usd` in it; days 1–5 Nov, the sleeve's rows end on 3 Nov. */
  function leftEmpty(usd: number) {
    const db = platform(5)
    account(db, 'mon-4', 'u4', 143, addr(4))
    latest(db, 143, 'mon-4', { idle: usd * USDC, lp: 0, vault: 0, readAt: OLD, block: 500 })
    for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']) {
      for (let i = 1; i <= 5; i++) daily(db, day, 8453, `key-${i}`, { total: 300 * USDC, idle: 100 * USDC, lp: 200 * USDC, feesClose: 0.05 * USDC })
      for (let i = 1; i <= 3; i++) daily(db, day, 143, `mon-${i}`, { total: 50 * USDC, idle: 50 * USDC, lp: 0 })
      if (day <= '2026-11-03') daily(db, day, 143, 'mon-4', { total: usd * USDC, idle: usd * USDC, lp: 0 })
    }
    return db
  }
  // The operator's snapshot names the Safe left (its Stop), and the pull marks its row.
  const markLeft = (db: Db, at: string) => writeLeft(db, { chainId: 143, block: '1', readAt: READ, pools: {}, safes: [], calls: 1, lastError: null, left: [{ safe: 'mon-4-143', at }] })

  test('marked left after a $0 read: the snapshot is complete and the days after it are too', async () => {
    const db = leftEmpty(0)
    expect(await markLeft(db, '2026-11-03T11:18:00.000Z')).toBe(1)
    const input = await statsInput(db, NOW)
    const v = guardStats(input)
    expect(v.snapshots.totalDeposits?.value).toBe(3150)
    expect(v.dataAsOf).toBe(READ)
    expect(input.totalDeposits.every((d) => d.complete)).toBe(true)
  })

  test('no mark: the same stale $0 sleeve still withholds the snapshot', async () => {
    expect(guardStats(await statsInput(leftEmpty(0), NOW)).snapshots.totalDeposits).toBeUndefined()
  })

  test('a mark from before the last read, or a read that still held money, does not make it gone', async () => {
    const before = leftEmpty(0)
    await markLeft(before, '2026-11-03T09:00:00.000Z')
    expect(guardStats(await statsInput(before, NOW)).snapshots.totalDeposits).toBeUndefined()
    const funded = leftEmpty(80)
    await markLeft(funded, '2026-11-03T11:18:00.000Z')
    const input = await statsInput(funded, NOW)
    expect(guardStats(input).snapshots.totalDeposits).toBeUndefined()
    expect(input.totalDeposits.filter((d) => !d.complete).map((d) => d.day)).toEqual(['2026-11-04', '2026-11-05'])
  })
})
