import { describe, expect, test } from 'bun:test'
import type { OwnerResponse } from '@mamoru/domain'
import { memoryD1 } from './d1.ts'
import { harness, register, PASSKEY_A, PASSKEY_B, sessionCookie } from './helpers.ts'
import { loadVsIdle, mamoruFeeUsdc, MAMORU_FEE_FROM } from '../../src/api/accounts/vs-idle.ts'

// otto/mamoru#380: "vs idle USDC": net = total value - pending fees - net deposited - Mamoru fee, on realized yield.

const U = 1_000_000
const NOW = new Date('2026-11-06T18:00:00.000Z')
const t = (iso: string) => Date.parse(iso) / 1000

function seed() {
  const db = memoryD1()
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('u1', 'a@b.c', '2026-10-01T00:00:00.000Z')`)
  db.raw.exec(
    `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
     VALUES ('base-u1', 'u1', 8453, '0x00000000000000000000000000000000000000b1', '[]', 'c1', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`,
  )
  return db
}
type Db = ReturnType<typeof seed>
const daily = (db: Db, day: string, total: number, fees: number) =>
  db.raw.exec(
    `INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc)
     VALUES ('${day}', 8453, 'base-u1', 'base-u1', 'prod', 1, 1, ${total * U}, ${total * U}, 0, ${total * U}, 0, ${fees * U})`,
  )
const latest = (db: Db, fees: number, total: number) =>
  db.raw.exec(
    `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at)
     VALUES (8453, 'base-u1', 'base-u1', 'prod', 1, '2026-11-06T17:50:00.000Z', 1, 0, 0, ${fees * U}, 0, ${total * U}, '[]', '2026-11-06T17:50:00.000Z')`,
  )
const flow = (db: Db, id: string, kind: 'in' | 'out', at: string, usdc: number) =>
  db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (8453, 'base-u1', '${id}', '${kind}', ${t(at)}, ${usdc * U}, '${at}')`)
const gasDay = (db: Db, day: string, wei: string, usdc: number | null) =>
  db.raw.exec(`INSERT INTO yield_ledger_account_receipts (day, chain_id, address, account_key, env, gas_paid_wei, gas_paid_usdc, collected_usdc, digest, updated_at) VALUES ('${day}', 8453, 'base-u1', 'base-u1', 'prod', '${wei}', ${usdc === null ? 'NULL' : Math.round(usdc * U)}, NULL, 'd${day}', 'x')`)
// otto/mamoru#441: a receipts day with its realized swap slippage (signed raw USDC; null: no swap with the figure).
const costDay = (db: Db, day: string, wei: string, gas: number | null, slippage: number | null) =>
  db.raw.exec(`INSERT INTO yield_ledger_account_receipts (day, chain_id, address, account_key, env, gas_paid_wei, gas_paid_usdc, slippage_usdc, collected_usdc, digest, updated_at) VALUES ('${day}', 8453, 'base-u1', 'base-u1', 'prod', '${wei}', ${gas === null ? 'NULL' : Math.round(gas * U)}, ${slippage === null ? 'NULL' : Math.round(slippage * U)}, NULL, 'd${day}', 'x')`)
const income = (db: Db, id: string, at: string, usdc: number) =>
  db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('${id}', 8453, 'base-u1', 'prod', 'harvest', ${t(at)}, NULL, ${usdc * U}, 'x')`)

function funded() {
  const db = seed()
  daily(db, '2026-11-04', 1000, 0)
  daily(db, '2026-11-05', 1006, 2)
  daily(db, '2026-11-06', 1010, 4)
  latest(db, 4, 1010)
  flow(db, 'in:0xa:0', 'in', '2026-11-04T09:00:00.000Z', 1000)
  income(db, '0xh1:0', '2026-11-04T12:00:00.000Z', 3) // before 5 Nov: earned, not charged
  income(db, '0xh2:0', '2026-11-05T12:00:00.000Z', 2) // charged: 0.20
  return db
}

describe('mamoruFeeUsdc', () => {
  test('10 % of income realized from 5 Nov on, up to the cut; nothing before', () => {
    const rows = [{ t_s: MAMORU_FEE_FROM - 1, usd: 100 * U }, { t_s: MAMORU_FEE_FROM, usd: 5 * U }, { t_s: MAMORU_FEE_FROM + 86_400, usd: 5 * U }]
    expect(mamoruFeeUsdc(rows, MAMORU_FEE_FROM + 1)).toBe(500_000n)
    expect(mamoruFeeUsdc(rows, MAMORU_FEE_FROM + 90_000)).toBe(1_000_000n)
    expect(mamoruFeeUsdc([{ t_s: MAMORU_FEE_FROM - 1, usd: 100 * U }], MAMORU_FEE_FROM + 90_000)).toBe(0n)
  })
})

describe('loadVsIdle', () => {
  test('rows add up exactly to net; uncollected fees are in Total value and in yield (#481); the series ends on net', async () => {
    const v = await loadVsIdle(funded(), 'u1', NOW, true)
    expect(v.totalUsd).toBe(1010)
    expect(v.pendingUsd).toBe(4)
    expect(v.netDeposited).toEqual({ usd: 1000, status: 'partial', since: '2026-11-04' }) // the arithmetic is run with a complete baseline
    // otto/mamoru#481: net = 1010 (4 of it uncollected fees) - 1000 deposited - 0.20 fee = 9.80; yield = 5.00 realized
    // (3 + 2) + 4.00 uncollected; the fee is on realized income only.
    expect(v.breakdown).toEqual({ feesUsd: 9, priceMoveUsd: 1, costsUsd: -0, mamoruFeeUsd: -0.2, netUsd: 9.8 })
    const b = v.breakdown!
    expect(Math.round((b.feesUsd + b.priceMoveUsd! + b.mamoruFeeUsd + b.costsUsd) * 100)).toBe(Math.round(b.netUsd! * 100))
    // 11-05: 1006 - 1000 deposited - 0.20 (the fee on the income up to that day's end); yield 5 realized + 2 uncollected
    // otto/mamoru#468: each day carries its rows: yield by income booked up to its end, the fee on it, the gas up to it.
    expect(v.series).toEqual([
      { day: '2026-11-04', netUsd: 0, yieldUsd: 3, costsUsd: 0, feeUsd: 0 },
      { day: '2026-11-05', netUsd: 5.8, yieldUsd: 7, costsUsd: 0, feeUsd: -0.2 },
      { day: '2026-11-06', netUsd: 9.8, yieldUsd: 9, costsUsd: 0, feeUsd: -0.2 },
    ])
    // Total value: what a withdrawal pays out now, uncollected fees in, less the fee owed: deposited + net.
    expect(v.valueUsd).toBe(1009.8)
    // It differs from the value read (positions with their uncollected fees, plus idle) only by the fee owed.
    expect(Math.round(v.valueUsd! * 100)).toBe(Math.round(v.totalUsd! * 100) + Math.round(v.breakdown!.mamoruFeeUsd * 100))
    expect(v.values.at(-1)!.usd).toBe(v.valueUsd!)
    expect(v.notCounted).toEqual([])
    expect(v.status).toBe('complete')
  })

  test('otto/mamoru#682: it says the block that its value is of, which is the one of the day row and not of a later read', async () => {
    const db = funded()
    db.raw.exec(`UPDATE account_daily SET block_close = CASE day WHEN '2026-11-06' THEN 109 WHEN '2026-11-05' THEN 105 ELSE 101 END`)
    db.raw.exec('UPDATE account_snapshot_latest SET block = 112')
    expect((await loadVsIdle(db, 'u1', NOW, true)).block).toBe(109)
    // The Safe on another network has blocks of its own.
    db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
      VALUES ('monad-u1', 'u1', 143, '0x00000000000000000000000000000000000000b1', '[]', 'c2', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
    db.raw.exec(`INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc) VALUES ('2026-11-06', 143, 'monad-u1', 'monad-u1', 'prod', 1, 9999, ${5 * U}, ${5 * U}, 0, ${5 * U}, 0, 0)`)
    const both = await loadVsIdle(db, 'u1', NOW, true)
    expect([both.totalUsd, both.block]).toEqual([1015, 109])
    expect('block' in (await loadVsIdle(seed(), 'u1', NOW))).toBe(false)
    // The column cannot be empty, and 0 is the block of no read.
    db.raw.exec(`UPDATE account_daily SET block_close = 0 WHERE chain_id = 8453 AND day = '2026-11-06'`)
    expect('block' in (await loadVsIdle(db, 'u1', NOW, true))).toBe(false)
  })

  test('otto/mamoru#468: a period is the difference of two points; its rows add up to its net, the last point is the breakdown', async () => {
    const db = funded()
    gasDay(db, '2026-11-05', '5000', 0.3)
    gasDay(db, '2026-11-06', '7000', 0.2)
    const v = await loadVsIdle(db, 'u1', NOW, true)
    const c = (n: number) => Math.round(n * 100)
    const last = v.series.at(-1)!
    expect(last).toEqual({ day: '2026-11-06', netUsd: v.breakdown!.netUsd!, yieldUsd: v.breakdown!.feesUsd, costsUsd: v.breakdown!.costsUsd || 0, feeUsd: v.breakdown!.mamoruFeeUsd || 0 })
    expect(v.series[1]).toMatchObject({ costsUsd: -0.3, feeUsd: -0.2, yieldUsd: 7 })
    for (const a of [v.series[0]!, v.series[1]!]) {
      const b = last
      const price = c(b.netUsd) - c(a.netUsd) - (c(b.yieldUsd) - c(a.yieldUsd)) - (c(b.costsUsd) - c(a.costsUsd)) - (c(b.feeUsd) - c(a.feeUsd))
      expect(c(b.yieldUsd) - c(a.yieldUsd) + price + (c(b.costsUsd) - c(a.costsUsd)) + (c(b.feeUsd) - c(a.feeUsd))).toBe(c(b.netUsd) - c(a.netUsd))
    }
    expect(Math.round(v.valueUsd! * 100)).toBe(c(v.netDeposited.usd) + c(v.breakdown!.netUsd!))
  })

  test('costs are the gas paid in USDC; the price move gives them back; unpriced gas makes costs partial, not zero', async () => {
    const db = funded()
    gasDay(db, '2026-11-05', '5000', 0.3)
    gasDay(db, '2026-11-06', '7000', 0.2)
    const v = await loadVsIdle(db, 'u1', NOW, true)
    // net 9.80 = yield 9.00 + price move 1.50 - costs 0.50 - fee 0.20
    expect(v.breakdown).toEqual({ feesUsd: 9, priceMoveUsd: 1.5, costsUsd: -0.5, mamoruFeeUsd: -0.2, netUsd: 9.8 })
    expect(v.notCounted).toEqual([])
    gasDay(db, '2026-11-07', '4000', 9) // after the last value day: not in the balance shown
    expect((await loadVsIdle(db, 'u1', NOW, true)).breakdown!.costsUsd).toBe(-0.5)
    gasDay(db, '2026-11-04', '9000', null)
    const part = await loadVsIdle(db, 'u1', NOW, true)
    expect(part.notCounted).toEqual(['costs'])
    expect(part.breakdown!.costsUsd).toBe(-0.5)
    expect(part.status).toBe('partial')
  })

  test('otto/mamoru#441: costs are gas plus realized slippage; rows and every period still add up to the cent; no figure is 0, not partial', async () => {
    const db = funded()
    costDay(db, '2026-11-04', '1000', 0.01, null) // read before slippage existed: 0, and not partial
    costDay(db, '2026-11-05', '5000', 0.3, 1.234567)
    costDay(db, '2026-11-06', '7000', 0.2, -0.004) // a swap that paid more than quoted lowers the costs
    const v = await loadVsIdle(db, 'u1', NOW, true)
    // costs = 0.01 + 0.30 + 1.234567 + 0.20 - 0.004 = 1.740567 -> 1.74
    expect(v.breakdown).toEqual({ feesUsd: 9, priceMoveUsd: 2.74, costsUsd: -1.74, mamoruFeeUsd: -0.2, netUsd: 9.8 })
    expect(v.notCounted).toEqual([])
    expect(v.status).toBe('complete')
    const b = v.breakdown!
    const c = (n: number) => Math.round(n * 100)
    expect(c(b.feesUsd) + c(b.priceMoveUsd!) + c(b.costsUsd) + c(b.mamoruFeeUsd)).toBe(c(b.netUsd!))
    expect(v.series.map((p) => p.costsUsd)).toEqual([-0.01, -1.54, -1.74])
    const last = v.series.at(-1)!
    expect(last.costsUsd).toBe(b.costsUsd)
    for (const a of v.series.slice(0, -1)) {
      const price = c(last.netUsd) - c(a.netUsd) - (c(last.yieldUsd) - c(a.yieldUsd)) - (c(last.costsUsd) - c(a.costsUsd)) - (c(last.feeUsd) - c(a.feeUsd))
      expect(c(last.yieldUsd) - c(a.yieldUsd) + price + (c(last.costsUsd) - c(a.costsUsd)) + (c(last.feeUsd) - c(a.feeUsd))).toBe(c(last.netUsd) - c(a.netUsd))
    }
    // Unpriced gas still makes costs partial; the slippage of that day is counted all the same.
    costDay(db, '2026-11-03', '9000', null, 0.5)
    const part = await loadVsIdle(db, 'u1', NOW, true)
    expect(part.notCounted).toEqual(['costs'])
    expect(part.breakdown!.costsUsd).toBe(-2.24)
  })

  test('otto/mamoru#441: a Worker ahead of the slippage migration reads the gas alone, complete', async () => {
    const db = funded()
    gasDay(db, '2026-11-05', '5000', 0.3)
    db.raw.exec('ALTER TABLE yield_ledger_account_receipts DROP COLUMN slippage_usdc')
    const v = await loadVsIdle(db, 'u1', NOW, true)
    expect(v.breakdown!.costsUsd).toBe(-0.3)
    expect(v.notCounted).toEqual([])
  })

  test('income newer than the balance read is not in the fee yet; a stale or carried value is named', async () => {
    const db = funded()
    income(db, '0xh3:0', '2026-11-06T17:55:00.000Z', 100) // after the 17:50 read
    const v = await loadVsIdle(db, 'u1', NOW, true)
    expect(v.breakdown!.netUsd).toBe(9.8)
    expect(v.breakdown!.mamoruFeeUsd).toBe(-0.2)
    expect(v.notCounted).toEqual([])
    const stale = await loadVsIdle(db, 'u1', new Date('2026-11-08T18:00:00.000Z'), true)
    expect(stale.notCounted).toEqual(['value'])
    expect(stale.status).toBe('partial')
  })

  test('a loss shows negative: price move carries it', async () => {
    const db = seed()
    daily(db, '2026-11-06', 970, 0)
    latest(db, 0, 970)
    flow(db, 'in:0xa:0', 'in', '2026-11-04T09:00:00.000Z', 975)
    income(db, '0xh2:0', '2026-11-05T12:00:00.000Z', 6)
    const v = await loadVsIdle(db, 'u1', NOW, true)
    expect(v.breakdown).toEqual({ feesUsd: 6, priceMoveUsd: -11, costsUsd: -0, mamoruFeeUsd: -0.6, netUsd: -5.6 })
  })

  test('the baseline is recorded flows only (never complete yet): net, price move and series are n/a, fees, costs and the fee still show', async () => {
    const v = await loadVsIdle(funded(), 'u1', NOW)
    expect(v.netDeposited.status).toBe('partial')
    expect(v.breakdown).toEqual({ feesUsd: 9, priceMoveUsd: null, costsUsd: -0, mamoruFeeUsd: -0.2, netUsd: null })
    expect(v.series).toEqual([])
    // otto/mamoru#481: Total value by day needs no baseline; its last point is the Total value shown.
    expect(v.values.length).toBeGreaterThan(0)
    expect(v.values.at(-1)!.usd).toBe(v.valueUsd!)
    expect(v.notCounted).toEqual(['flows'])
    expect(v.status).toBe('partial')
    expect(v.totalUsd).toBe(1010)
    expect(v.pendingUsd).toBe(4)
    const db = funded()
    db.raw.exec('DELETE FROM account_flows')
    const none = await loadVsIdle(db, 'u1', NOW)
    expect(none.netDeposited.status).toBe('none')
    expect(none.breakdown!.netUsd).toBeNull()
  })

  test('savings (#481): the vault part of the latest counted, recent savings row; pending, partial or old rows are not shown', async () => {
    const row = (day: string, status: string, readAt: string) =>
      `INSERT OR REPLACE INTO account_savings_daily (day, chain_id, account_key, env, usdc, basis_usdc, pending_usdc, status, vaults_json, block, read_at, updated_at) VALUES ('${day}', 8453, 'base-u1', 'prod', 7590618, 7587354, 1420411, '${status}', '[{"vault":"vault:gtUSDCp","shares":"5","usdc":"6170207","basisUsdc":"6166943"}]', 1, '${readAt}', 'x')`
    const db = funded()
    expect((await loadVsIdle(db, 'u1', NOW)).savingsUsd).toBe(0)
    db.raw.exec(row('2026-11-06', 'counted', '2026-11-06T17:50:00.000Z'))
    expect((await loadVsIdle(db, 'u1', NOW)).savingsUsd).toBe(6.17)
    db.raw.exec(row('2026-11-06', 'partial', '2026-11-06T17:50:00.000Z'))
    expect((await loadVsIdle(db, 'u1', NOW)).savingsUsd).toBe(0)
    db.raw.exec(row('2026-11-06', 'counted', '2026-11-03T17:50:00.000Z'))
    expect((await loadVsIdle(db, 'u1', NOW)).savingsUsd).toBe(0)
  })

  test('nothing read yet', async () => {
    const v = await loadVsIdle(seed(), 'u1', NOW)
    expect(v).toMatchObject({ asOf: null, totalUsd: null, breakdown: null, series: [], values: [], pendingUsd: 0, since: null })
  })
})

describe('APR · 30-day avg', () => {
  const END = '2026-11-06T17:50:00.000Z'
  /** A sample every 20 minutes from `fromIso` to END, skipping [hole[0], hole[1]) when given. */
  const run = (db: Db, fromIso: string, chain = 8453, key = 'base-u1', hole?: [string, string]) => {
    const rows: string[] = []
    for (let x = t(fromIso); x <= t(END); x += 1200) {
      if (hole && x >= t(hole[0]) && x < t(hole[1])) continue
      rows.push(`(${chain}, '${key}', '${new Date(x * 1000).toISOString()}', ${x}, 'pool:WETH/USDC/3000', ${1000 * U}, 1)`)
    }
    db.raw.exec(`INSERT INTO account_worked_samples (chain_id, account_key, read_at, t_s, pool, value_usd, in_range) VALUES ${rows.join(',')}`)
  }
  const old = () => {
    const db = seed()
    daily(db, '2026-09-01', 1000, 0)
    daily(db, '2026-11-06', 1000, 0)
    latest(db, 0, 1000)
    return db
  }
  const month = '2026-10-07T17:50:00.000Z' // END minus 30 days
  const monad = `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('monad-u1', 'u1', 143, '0x00000000000000000000000000000000000000b1', '[]', 'c2', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`

  test('real net APR: income of the sampled window over the capital-time of the same intervals, annualised', async () => {
    const db = old()
    run(db, month)
    income(db, '0xh:0', '2026-10-20T10:10:00.000Z', 2.5) // before the fee: whole; 1000 USDC x 30 days
    expect((await loadVsIdle(db, 'u1', NOW)).apr).toEqual({ pct: 3, reason: null })
  })

  test('income booked where nothing was sampled is not counted (the same intervals as the capital-time)', async () => {
    const db = old()
    run(db, month, 8453, 'base-u1', ['2026-10-20T00:00:00.000Z', '2026-10-22T00:00:00.000Z']) // a 2-day hole: coverage still above the minimum
    income(db, '0xh:0', '2026-10-21T10:10:00.000Z', 2.5) // inside the hole
    expect((await loadVsIdle(db, 'u1', NOW)).apr).toEqual({ pct: 0, reason: null })
  })

  test('a window sampled under the minimum is not measured; a young account has none; nothing sampled is not measured', async () => {
    const sparse = old()
    run(sparse, '2026-10-30T00:00:00.000Z') // 7 of 30 days
    income(sparse, '0xh:0', '2026-11-05T12:10:00.000Z', 30)
    expect((await loadVsIdle(sparse, 'u1', NOW)).apr).toEqual({ pct: null, reason: 'not-measured' })
    const young = seed()
    daily(young, '2026-10-20', 1000, 0)
    daily(young, '2026-11-06', 1000, 0)
    latest(young, 0, 1000)
    run(young, '2026-10-30T00:00:00.000Z')
    expect((await loadVsIdle(young, 'u1', NOW)).apr).toEqual({ pct: null, reason: 'first-30-days' })
    expect((await loadVsIdle(funded(), 'u1', NOW)).apr).toEqual({ pct: null, reason: 'not-measured' })
  })

  test('every contributing sleeve must be sampled enough; a chain with no samples in the window is left out with its income', async () => {
    const thin = old()
    thin.raw.exec(monad)
    run(thin, month)
    run(thin, '2026-11-01T00:00:00.000Z', 143, 'monad-u1') // contributes capital, 5 of 30 days
    income(thin, '0xh:0', '2026-10-20T10:10:00.000Z', 2.5)
    expect((await loadVsIdle(thin, 'u1', NOW)).apr).toEqual({ pct: null, reason: 'not-measured' })
    const none = old()
    none.raw.exec(monad)
    run(none, month)
    income(none, '0xh:0', '2026-10-20T10:10:00.000Z', 2.5)
    none.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('0xm:0', 143, 'monad-u1', 'prod', 'harvest', ${t('2026-10-21T10:10:00.000Z')}, NULL, ${5 * U}, 'x')`)
    expect((await loadVsIdle(none, 'u1', NOW)).apr).toEqual({ pct: 3, reason: null })
  })
})

describe('bitcoin held on purpose (otto/mamoru#618, spec 020 HB-21, H-15)', () => {
  test('a rise of its price is in the price row: nothing in Earned, nothing in the fee', async () => {
    const before = await loadVsIdle(funded(), 'u1', NOW, true)
    const db = funded()
    // The same account, its idle side worth 1,500 more.
    db.raw.exec(`UPDATE account_daily SET total_close_usdc = total_close_usdc + ${1500 * U}, idle_close_usdc = idle_close_usdc + ${1500 * U} WHERE day = '2026-11-06'`)
    db.raw.exec(`UPDATE account_snapshot_latest SET total_usdc = total_usdc + ${1500 * U}, idle_usdc = idle_usdc + ${1500 * U}`)
    const after = await loadVsIdle(db, 'u1', NOW, true)
    expect(after.breakdown).toEqual({ ...before.breakdown!, priceMoveUsd: before.breakdown!.priceMoveUsd! + 1500, netUsd: before.breakdown!.netUsd! + 1500 })
    expect(after.pools).toEqual(before.pools)
  })
  test('its 24 h and 30-day rates count it at 0 %: 0.09 net on 700 in the vault and 300 held is the rate over 1,000', async () => {
    const db = funded()
    const rows: string[] = []
    for (let x = t('2026-11-05T17:50:00.000Z'); x <= t('2026-11-06T17:50:00.000Z'); x += 1200)
      for (const [pool, usd] of [['vault:gtUSDCp', 700], ['hold:cbBTC', 300]] as const) rows.push(`(8453, 'base-u1', '${new Date(x * 1000).toISOString()}', ${x}, '${pool}', ${usd * U}, 1)`)
    db.raw.exec(`INSERT INTO account_worked_samples (chain_id, account_key, read_at, t_s, pool, value_usd, in_range) VALUES ${rows.join(',')}`)
    income(db, '0xh9:0', '2026-11-06T10:00:00.000Z', 0.1)
    expect((await loadVsIdle(db, 'u1', NOW)).apr24h).toEqual({ pct: 3.3, reason: null })
  })
})

describe('APR · last 24 h (otto/mamoru#468)', () => {
  const END = '2026-11-06T17:50:00.000Z'
  const sample = (db: Db, fromIso: string) => {
    const rows: string[] = []
    for (let x = t(fromIso); x <= t(END); x += 1200) rows.push(`(8453, 'base-u1', '${new Date(x * 1000).toISOString()}', ${x}, 'pool:WETH/USDC/3000', ${1000 * U}, 1)`)
    db.raw.exec(`INSERT INTO account_worked_samples (chain_id, account_key, read_at, t_s, pool, value_usd, in_range) VALUES ${rows.join(',')}`)
  }
  test('realized income of the last day, net of the fee, over the capital that worked in it, annualised', async () => {
    const db = funded()
    sample(db, '2026-11-05T17:50:00.000Z')
    income(db, '0xh9:0', '2026-11-06T10:00:00.000Z', 0.1) // 0.09 net on 1000 USDC for a day: 3.3 %
    expect((await loadVsIdle(db, 'u1', NOW)).apr24h).toEqual({ pct: 3.3, reason: null })
  })
  test('a sleeve whose income cannot be read: not measured, never the other sleeves over all the capital', async () => {
    const db = funded()
    sample(db, '2026-11-05T17:50:00.000Z')
    income(db, '0xh9:0', '2026-11-06T10:00:00.000Z', 0.1)
    db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('monad-u1', 'u1', 143, '0x00000000000000000000000000000000000000b1', '[]', 'c2', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
    db.raw.exec(`INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at) VALUES (143, 'monad-u1', 'monad-u1', 'prod', 1, 'not-a-date', 1, 0, 0, 0, 0, 0, '[]', 'x')`)
    expect((await loadVsIdle(db, 'u1', NOW)).apr24h).toEqual({ pct: null, reason: 'not-measured' })
  })
  test('nothing worked in the day: not measured', async () => {
    expect((await loadVsIdle(funded(), 'u1', NOW)).apr24h).toEqual({ pct: null, reason: 'not-measured' })
  })
})

describe('a sleeve with value but no snapshot', () => {
  test('makes fees and costs partial (n/a), never silently 0', async () => {
    const db = funded()
    db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('monad-u1', 'u1', 143, '0x00000000000000000000000000000000000000b1', '[]', 'c2', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
    expect((await loadVsIdle(db, 'u1', NOW, true)).breakdown!.feesUsd).toBe(9) // a sleeve that never had value is not a gap (5 realized + 4 uncollected)
    db.raw.exec(`INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc) VALUES ('2026-11-06', 143, 'monad-u1', 'monad-u1', 'prod', 1, 1, ${10 * U}, ${10 * U}, 0, ${10 * U}, 0, 0)`)
    const v = await loadVsIdle(db, 'u1', NOW, true)
    expect(v.breakdown).toBeNull()
    expect(v.notCounted).toEqual(expect.arrayContaining(['fees', 'costs']))
    expect(v.status).toBe('partial')
  })
})

describe('fee base and APR chains', () => {
  test('day-total backfill rows are not in the fee base either', async () => {
    const db = funded()
    db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('backfill:8453:base-u1:2026-11-06', 8453, 'base-u1', 'prod', 'backfill', ${t('2026-11-06T00:00:00.000Z')}, NULL, ${40 * U}, 'x')`)
    expect((await loadVsIdle(db, 'u1', NOW, true)).breakdown!.mamoruFeeUsd).toBe(-0.2)
  })

  test('a vault first-sample backfill is never in the fee base', async () => {
    const db = funded()
    db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('vault-backfill:8453:base-u1:vault:gtUSDCp', 8453, 'base-u1', 'prod', 'backfill', ${t('2026-11-06T10:00:00.000Z')}, NULL, ${50 * U}, 'x')`)
    const v = await loadVsIdle(db, 'u1', NOW, true)
    expect(v.breakdown!.mamoruFeeUsd).toBe(-0.2) // 10 % of the 2 USDC harvest only
  })
})

describe('GET /api/accounts/:key/vs-idle', () => {
  test('needs a session; another owner and a malformed key get the same 404', async () => {
    const h = harness()
    const a = await register(h, PASSKEY_A)
    const b = await register(h, PASSKEY_B)
    const owner = (await a.json()) as OwnerResponse
    expect((await h.request(`/api/accounts/${owner.accountKey}/vs-idle`)).status).toBe(401)
    expect((await h.request(`/api/accounts/${owner.accountKey}/vs-idle`, { cookie: sessionCookie(b) })).status).toBe(404)
    expect((await h.request(`/api/accounts/not-a-key/vs-idle`, { cookie: sessionCookie(a) })).status).toBe(404)
    const res = await h.request(`/api/accounts/${owner.accountKey}/vs-idle`, { cookie: sessionCookie(a) })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ asOf: null, totalUsd: null, breakdown: null, series: [] })
  })
})
