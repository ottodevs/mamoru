// otto/mamoru#476: a fixture account for the report: a Base account and its Monad sleeve, 36 days of closes, a deposit on
// each chain, a second deposit and a withdrawal inside the last 30 days, daily fee collections and vault growth, a few
// re-ranges, ten-minute worked samples with each pool out of range once, the snapshot of today and Mamoru's daily price
// history (price_daily: ETH, BTC, MON). `volatile` (otto/mamoru#476, Rowan on beta, 5 Dec) adds a USDC/cbBTC position on
// Base, idle cbBTC and WMON, and the Monad Safe's 2 MON gas reserve (native, not money: never in a total). Figures are made up.
import type { memoryD1 } from './d1.ts'

type Db = ReturnType<typeof memoryD1>
const U = 1_000_000
export const REPORT_NOW = new Date('2026-11-29T09:30:00.000Z')
export const FIRST_DAY = '2026-10-25'
const DAY_S = 86_400
const t0 = Date.parse(`${FIRST_DAY}T00:00:00.000Z`) / 1000
const dayOf = (i: number) => new Date((t0 + i * DAY_S) * 1000).toISOString().slice(0, 10)
const at = (i: number, h: number) => t0 + i * DAY_S + h * 3600
const DAYS = 36 // 25 Oct .. 29 Nov
/** Days the WETH pool (Base) and the WMON pool (Monad) were out of range: [start hour, end hour) from FIRST_DAY. */
const OUT_BASE: [number, number] = [21 * 24 + 6, 21 * 24 + 32] // 15-16 Nov, 26 h
const OUT_MONAD: [number, number] = [26 * 24, 26 * 24 + 60] // 20-22 Nov, 60 h

export type ReportFixture = { userId: string; baseKey: string; monadKey: string }
/** Mamoru's closes of day i from FIRST_DAY (negative: before it). */
export const ethOn = (i: number) => 3120 - i * 1.2 + Math.sin(i / 3) * 40
export const btcOn = (i: number) => 91_000 + i * 150 + Math.sin(i / 5) * 900
export const monOn = (i: number) => 0.05 + Math.sin(i / 2) * 0.002
/** The Monad Safe's gas reserve, native MON: kept for network fees, never money of the account. */
export const GAS_RESERVE_MON = 2

export function seedReportAccount(db: Db, f: ReportFixture = { userId: 'u1', baseKey: 'base-u1', monadKey: 'mon-u1' }, opts: { complete?: boolean; volatile?: boolean; coverFrom?: Partial<Record<8453 | 143, number>> } = {}): ReportFixture {
  const q = (sql: string, ...v: (string | number | null)[]) => db.raw.query(sql).run(...v)
  db.raw.exec('BEGIN')
  if (!db.raw.query('SELECT 1 FROM users WHERE user_id = ?').get(f.userId)) q(`INSERT INTO users (user_id, email, created_at) VALUES (?, 'a@b.c', '2026-10-24T00:00:00.000Z')`, f.userId)
  const acct = (key: string, chain: number, addr: string) =>
    q(
      `INSERT OR IGNORE INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at)
       VALUES (?, ?, ?, ?, '[]', ?, '0x1', '0x2', '1', 'conservador', 'v1', '2026-10-24T00:00:00.000Z')`,
      key, f.userId, chain, addr, `c-${key}`,
    )
  acct(f.baseKey, 8453, '0x00000000000000000000000000000000000000b1')
  acct(f.monadKey, 143, '0x00000000000000000000000000000000000000b1')

  // Flows: 1,000 on Base on day 0, 160 on Monad on day 3, 120 on Base on 12 Nov, 100 out of Base on 27 Nov (amount + fee).
  const flow = (chain: number, key: string, id: string, kind: 'in' | 'out', t: number, usd: number) => q(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'x')`, chain, key, id, kind, t, Math.round(usd * U))
  flow(8453, f.baseKey, `in:0x${'a1'.repeat(32)}:0`, 'in', at(0, 9), 1000)
  flow(143, f.monadKey, `in:0x${'a2'.repeat(32)}:0`, 'in', at(3, 9), 160)
  flow(8453, f.baseKey, `in:0x${'a3'.repeat(32)}:4`, 'in', at(18, 15), 120)
  flow(8453, f.baseKey, `out:0x${'a4'.repeat(32)}`, 'out', at(33, 11), 100)

  // Closes: what came in, what was earned (~0.62 a day on Base, 0.24 on Monad from day 3), a price wobble, 0.30 uncollected.
  let block = 1000
  const lastBlock: Record<number, number> = {}
  const openBlock: Record<number, Record<number, number>> = { 8453: {}, 143: {} }
  const daily = (chain: number, key: string, i: number, total: number) => {
    const day = dayOf(i)
    const open = block
    block += 100
    lastBlock[chain] = block - 1
    openBlock[chain]![i] = open
    q(
      `INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc, collected_usdc, gas_paid_wei)
       VALUES (?, ?, ?, ?, 'prod', ?, ?, ?, ?, ?, ?, 300000, 300000, NULL, ?)`,
      day, chain, `${chain}`, key, open, block - 1, Math.round(total * U), Math.round(total * U), Math.round(2.4 * U), Math.round(total * 0.34 * U), chain === 8453 ? '30000000000000' : '310000000000000000',
    )
  }
  for (let i = 0; i < DAYS; i++) {
    const wobble = Math.sin(i / 4) * 3 - (i > 20 ? 2 : 0)
    const baseIn = 1000 + (i >= 18 ? 120 : 0) - (i >= 33 ? 100 : 0)
    daily(8453, f.baseKey, i, baseIn + 0.62 * i + wobble + 0.3)
    if (i >= 3) daily(143, f.monadKey, i, 160 + 0.24 * (i - 3) + wobble / 3 + 0.3)
  }

  // Mamoru's price history from a week before the first day to today (price_daily, prices/store.ts).
  for (let i = -7; i < DAYS; i++) {
    for (const [asset, usd] of [['ETH', ethOn(i)], ['BTC', btcOn(i)], ['MON', monOn(i)]] as const) q(`INSERT OR REPLACE INTO price_daily (asset, day, usd, source, price_at, updated_at) VALUES (?, ?, ?, 'llama:chart', ?, 'x')`, asset, dayOf(i), usd, at(i + 1, 0))
  }

  // Income: a collect a day per pool (and its collected row), vault growth a day, three re-ranges.
  q(`INSERT INTO yield_ledger_position_entry (chain_id, token_id, account_key, address, env, pool, entry_day, entry_block, entry_amount0, entry_amount1, captured_at) VALUES (8453, 1, ?, 'b', 'prod', 'pool:WETH/USDC/3000', ?, 1000, '86840392450649228', '147153330', 'x')`, f.baseKey, FIRST_DAY)
  q(`INSERT INTO yield_ledger_position_entry (chain_id, token_id, account_key, address, env, pool, entry_day, entry_block, entry_amount0, entry_amount1, captured_at) VALUES (143, 2, ?, 'm', 'prod', 'pool:WMON/USDC/3000', ?, 1000, '1600000000000000000000', '80000000', 'x')`, f.monadKey, dayOf(3))
  for (let i = 0; i < DAYS; i++) {
    const day = dayOf(i)
    q(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, ?, 'prod', 'harvest', ?, NULL, ?, 'x')`, `0x${String(i).padStart(64, 'b')}:1`, f.baseKey, at(i, 12), 0.42 * U)
    q(`INSERT INTO yield_ledger_position_collected (day, chain_id, token_id, account_key, address, env, collected0, collected1, collected_usd, updated_at) VALUES (?, 8453, 1, ?, 'b', 'prod', '1', '1', ?, 'x')`, day, f.baseKey, 0.42 * U)
    q(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, ?, 'prod', 'vault-yield', ?, ?, ?, 'x')`, `vault:8453:${f.baseKey}:vault:gtUSDCp:${at(i, 23)}`, f.baseKey, at(i, 23), at(i - 1, 23), 0.2 * U)
    if (i >= 3) {
      q(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 143, ?, 'prod', 'harvest', ?, NULL, ?, 'x')`, `0x${String(i).padStart(64, 'c')}:1`, f.monadKey, at(i, 12), 0.24 * U)
      q(`INSERT INTO yield_ledger_position_collected (day, chain_id, token_id, account_key, address, env, collected0, collected1, collected_usd, updated_at) VALUES (?, 143, 2, ?, 'm', 'prod', '1', '1', ?, 'x')`, day, f.monadKey, 0.24 * U)
    }
    // The WETH close of the day, as the position's entry amounts revalued at it (the market block reads it back).
    const eth = 3120 - i * 1.2 + Math.sin(i / 3) * 40
    q(
      `INSERT INTO yield_ledger_position_daily (day, chain_id, token_id, account_key, address, env, pool, block_open, block_close, accrued0_open, accrued1_open, accrued_usd_open, accrued0_close, accrued1_close, accrued_usd_close, value_usd, hold_value_usd, updated_at)
       VALUES (?, 8453, 1, ?, 'b', 'prod', 'pool:WETH/USDC/3000', 1, 2, '0', '0', 0, '0', '0', 0, 0, ?, 'x')`,
      day, f.baseKey, Math.round(147.15333 * U + 0.086840392450649228 * eth * U),
    )
    q(`INSERT INTO account_savings_daily (day, chain_id, account_key, env, usdc, basis_usdc, pending_usdc, status, vaults_json, block, read_at, updated_at) VALUES (?, 8453, ?, 'prod', ?, ?, 0, 'counted', ?, 1, ?, 'x')`, day, f.baseKey, Math.round(0.11 * (i + 1) * U), Math.round(0.1 * (i + 1) * U), JSON.stringify([{ vault: 'vault:gtUSDCp', shares: '1', usdc: String(Math.round(0.11 * (i + 1) * U)), basisUsdc: String(Math.round(0.1 * (i + 1) * U)) }]), `${day}T23:00:00.000Z`)
  }
  if (opts.volatile) {
    // A USDC/cbBTC position on Base from day 10: 100 USDC + 0.0011 cbBTC at entry, a collect a day.
    q(`INSERT INTO yield_ledger_position_entry (chain_id, token_id, account_key, address, env, pool, entry_day, entry_block, entry_amount0, entry_amount1, captured_at) VALUES (8453, 3, ?, 'b', 'prod', 'pool:USDC/cbBTC/500', ?, 1000, '100000000', '110000', 'x')`, f.baseKey, dayOf(10))
    for (let i = 10; i < DAYS; i++) {
      q(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, ?, 'prod', 'harvest', ?, NULL, ?, 'x')`, `0x${String(i).padStart(64, 'f')}:1`, f.baseKey, at(i, 13), 0.15 * U)
      q(`INSERT INTO yield_ledger_position_collected (day, chain_id, token_id, account_key, address, env, collected0, collected1, collected_usd, updated_at) VALUES (?, 8453, 3, ?, 'b', 'prod', '1', '1', ?, 'x')`, dayOf(i), f.baseKey, 0.15 * U)
      q(
        `INSERT INTO yield_ledger_position_daily (day, chain_id, token_id, account_key, address, env, pool, block_open, block_close, accrued0_open, accrued1_open, accrued_usd_open, accrued0_close, accrued1_close, accrued_usd_close, value_usd, hold_value_usd, updated_at)
         VALUES (?, 8453, 3, ?, 'b', 'prod', 'pool:USDC/cbBTC/500', 1, 2, '0', '0', 0, '0', '0', 0, 0, ?, 'x')`,
        dayOf(i), f.baseKey, Math.round((100 + 0.0011 * btcOn(i)) * U),
      )
    }
  }
  for (const [i, chain, key] of [[14, 8453, f.baseKey], [22, 8453, f.baseKey], [28, 143, f.monadKey]] as const) q(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, ?, ?, 'prod', 're-range', ?, NULL, 50000, 'x')`, `0x${String(i).padStart(64, 'd')}:2`, chain, key, at(i, 16))

  // Worked samples every ten minutes: the pools (each out of range once), the vault, idle.
  const sample = db.raw.query('INSERT INTO account_worked_samples (chain_id, account_key, read_at, t_s, pool, value_usd, in_range) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const end = Math.floor(REPORT_NOW.getTime() / 1000) - 600
  for (let t = t0 + 600; t <= end; t += 600) {
    const iso = new Date(t * 1000).toISOString()
    const h = (t - t0) / 3600
    sample.run(8453, f.baseKey, iso, t, 'pool:WETH/USDC/3000', 355 * U, h >= OUT_BASE[0] && h < OUT_BASE[1] ? 0 : 1)
    sample.run(8453, f.baseKey, iso, t, 'vault:gtUSDCp', 516 * U, 1)
    sample.run(8453, f.baseKey, iso, t, 'idle', 2.4 * U, 0)
    if (t >= at(3, 10)) sample.run(143, f.monadKey, iso, t, 'pool:WMON/USDC/3000', 160 * U, h >= OUT_MONAD[0] && h < OUT_MONAD[1] ? 0 : 1)
    if (opts.volatile && t >= at(10, 0)) sample.run(8453, f.baseKey, iso, t, 'pool:USDC/cbBTC/500', 200 * U, 1)
  }

  // Today's snapshots: Base holds the WETH pool, the vault (the rest of the total) and 2.40 idle; Monad the WMON pool.
  const lastBase = db.raw.query('SELECT total_close_usdc AS t FROM account_daily WHERE chain_id = 8453 ORDER BY day DESC LIMIT 1').get() as { t: number }
  const lastMonad = db.raw.query('SELECT total_close_usdc AS t FROM account_daily WHERE chain_id = 143 ORDER BY day DESC LIMIT 1').get() as { t: number }
  const readAt = new Date(end * 1000).toISOString()
  // Idle by token, raw USDC at the read's prices (tokens_json). With `volatile`: 1.00 USDC + 1.40 cbBTC idle on Base, 0.50
  // USDC + 1.50 WMON on Monad, and the 2 MON gas reserve listed as if a writer had put it there: it must stay out.
  const today = DAYS - 1
  const snap = (chain: number, key: string, total: number, idle: number, tokens: Record<string, number>, positions: { pool: string; lp: number }[]) =>
    q(
      `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at, tokens_json)
       VALUES (?, ?, ?, 'prod', ?, ?, 1, ?, ?, 300000, 0, ?, ?, ?, ?)`,
      chain, `${chain}`, key, lastBlock[chain]!, readAt, idle, positions.reduce((n, p) => n + p.lp, 0), total,
      JSON.stringify(positions.map((p, i) => ({ tokenId: String(i + 1), pool: p.pool, inRange: true, valueUsdc: String(p.lp), feesUsdc: i === 0 ? '300000' : '0', owedUsdc: '0' }))), readAt,
      JSON.stringify(Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, String(Math.round(v))]))),
    )
  if (opts.volatile) {
    snap(8453, f.baseKey, lastBase.t, 2.4 * U, { USDC: 1.0 * U, cbBTC: 1.4 * U }, [{ pool: 'pool:WETH/USDC/3000', lp: 355_280_000 }, { pool: 'pool:USDC/cbBTC/500', lp: 200 * U }])
    snap(143, f.monadKey, lastMonad.t, 2.0 * U, { USDC: 0.5 * U, WMON: 1.5 * U, MON: GAS_RESERVE_MON * monOn(today) * U }, [{ pool: 'pool:WMON/USDC/3000', lp: lastMonad.t - 300_000 - 2.0 * U }])
  } else {
    snap(8453, f.baseKey, lastBase.t, 2.4 * U, { USDC: 2.4 * U }, [{ pool: 'pool:WETH/USDC/3000', lp: 355_280_000 }])
    snap(143, f.monadKey, lastMonad.t, 0, {}, [{ pool: 'pool:WMON/USDC/3000', lp: lastMonad.t - 300_000 }])
  }

  // The operator's word that the recorded flows are the whole story on both chains (otto/mamoru#438). `coverFrom` makes
  // a chain's cover start at that day's first block (the flows before it not vouched: net deposited stays partial);
  // `complete: false` writes no cover at all.
  if (opts.complete !== false) {
    for (const [chain, key] of [[8453, f.baseKey], [143, f.monadKey]] as const) {
      const day = opts.coverFrom?.[chain]
      q(`INSERT INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (?, ?, ?, ?, '[]', '[]', 'x')`, chain, key, day === undefined ? 0 : openBlock[chain]![day]!, lastBlock[chain]!)
    }
  }
  db.raw.exec('COMMIT')
  return f
}
