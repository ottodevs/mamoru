// Dev only (otto/mamoru#481): replay one real account's Portfolio in the fixtures SPA.
//
//   bun scripts/replay.ts <account-key prefix, 8+ hex>      e.g. bun scripts/replay.ts 3e4d1d49
//   VITE_FIXTURES=1 VITE_FIXTURE_GATE=live bunx vite  ->  http://localhost:5173/?replay=3e4d1d49
//
// Reads (SELECT only) the remote D1 rows of that account's owner, loads them into an in-memory SQLite with every
// migration applied, and runs the same loaders the Worker routes run after their ownership check (value-series,
// vs-idle, yield). The payloads are written to apps/mamoru-app/.replay/<prefix>.json (gitignored); raw rows are never
// written to disk. Only what the owner's own session would get back is kept: no passkey, owners or other accounts.
//
// Funding and history come from the operator, which this script cannot ask. Funding is rebuilt from the operator's last
// snapshot in D1 (account_snapshot_latest: idle, LP positions, owed; the rest of `total_usdc` is the vault); approval,
// engine state and history are not known here, so they are left out (no signature band, no events). The public APY and
// pools come from beta's public endpoints.
import { Database } from 'bun:sqlite'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FundingView, SessionView } from '@mamoru/domain'
import type { Db, DbStatement, DbValue } from '../src/api/env.ts'
import { loadValueSeries } from '../src/api/accounts/value-series.ts'
import { loadVsIdle } from '../src/api/accounts/vs-idle.ts'
import { loadYieldLedger } from '../src/api/accounts/yield.ts'
import { sleevesOfUser } from '../src/api/accounts/store.ts'

const APP = join(import.meta.dir, '..')
const MIGRATIONS = join(APP, '../../migrations/d1')
const OUT = join(APP, '.replay')

/** Tables the Portfolio's loaders read, every one keyed by account_key. */
const ACCOUNT_TABLES = [
  'account_daily',
  'account_flow_cover',
  'account_flows',
  'account_savings_daily',
  'account_snapshot_latest',
  'account_worked_samples',
  'yield_ledger_account_receipts',
  'yield_ledger_bridges',
  'yield_ledger_income',
  'yield_ledger_position_collected',
  'yield_ledger_position_daily',
  'yield_ledger_position_entry',
  'yield_ledger_vault_samples',
]

function remote(sql: string): Record<string, DbValue>[] {
  if (!/^\s*SELECT\b/i.test(sql)) throw new Error('replay reads only')
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'mamoru', '--remote', '--json', '--command', sql], { cwd: APP, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const parsed = JSON.parse(out) as { results: Record<string, DbValue>[] }[]
  return parsed.flatMap((p) => p.results)
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`

class Statement implements DbStatement {
  constructor(private readonly db: Database, private readonly sql: string, private readonly values: DbValue[] = []) {}
  bind(...values: DbValue[]): DbStatement {
    return new Statement(this.db, this.sql, values)
  }
  async first<T>(): Promise<T | null> {
    return (this.db.query(this.sql).get(...this.values) as T | null) ?? null
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.db.query(this.sql).all(...this.values) as T[] }
  }
  async run(): Promise<unknown> {
    return this.db.query(this.sql).run(...this.values)
  }
}

function memory(): { db: Db; raw: Database } {
  const raw = new Database(':memory:', { strict: true })
  for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith('.sql')).sort()) raw.exec(readFileSync(join(MIGRATIONS, f), 'utf8'))
  return { raw, db: { prepare: (sql) => new Statement(raw, sql), batch: async () => [] } }
}

function insert(raw: Database, table: string, rows: Record<string, DbValue>[]) {
  if (!rows.length) return
  const local = new Set((raw.query(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name))
  for (const r of rows) {
    const cols = Object.keys(r).filter((c) => local.has(c))
    raw.query(`INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => r[c] ?? null))
  }
}

type Snap = { chain_id: number; account_key: string; address: string; block: number; read_at: string; deployed: number; idle_usdc: number; lp_usdc: number; owed_usdc: number; total_usdc: number; positions_json: string; tokens_json: string | null }
type SnapPosition = { owed0?: string; owed1?: string; tokenId: string; pool: string; inRange: boolean; valueUsdc: string; token0: string; token1: string; amount0: string; amount1: string; value0Usdc: string; value1Usdc: string }

const DECIMALS: Record<string, number> = { USDC: 6, USDT: 6, EURC: 6, cbBTC: 8, WETH: 18, WMON: 18 }
const VAULT_LABEL: Record<string, string> = { 'vault:gtUSDCp': 'Morpho · Gauntlet USDC Prime' }

/** The operator's last snapshot as the FundingView it served then (what the snapshot holds; nothing else). */
function fundingOf(s: Snap, vaultName: string | null): FundingView {
  // The operator's funding lists a position only with liquidity or tokens owed (operator.ts sizingPositions filter); the
  // snapshot keeps emptied NFTs too, at 0.
  const positions: FundingView['positions'] = (JSON.parse(s.positions_json) as SnapPosition[]).filter((p) => p.valueUsdc !== '0' || (p.owed0 ?? '0') !== '0' || (p.owed1 ?? '0') !== '0').map((p) => ({
    tokenId: p.tokenId,
    pool: p.pool,
    liquidity: '1',
    inRange: p.inRange,
    amountUsdc: p.token0 === 'USDC' ? p.amount0 : p.token1 === 'USDC' ? p.amount1 : '0',
    amountCbbtc: p.token0 === 'cbBTC' ? p.amount0 : p.token1 === 'cbBTC' ? p.amount1 : '0',
    valueUsdc: p.valueUsdc,
    amounts: [
      { token: p.token0, amount: p.amount0, decimals: DECIMALS[p.token0] ?? 18, valueUsdc: p.value0Usdc },
      { token: p.token1, amount: p.amount1, decimals: DECIMALS[p.token1] ?? 18, valueUsdc: p.value1Usdc },
    ],
  }))
  const vault = s.total_usdc - s.idle_usdc - s.lp_usdc - s.owed_usdc
  if (vault > 10_000 && vaultName) {
    positions.push({ tokenId: vaultName, pool: vaultName, liquidity: '1', inRange: true, amountUsdc: String(vault), amountCbbtc: '0', valueUsdc: String(vault), amounts: [{ token: 'USDC', amount: String(vault), decimals: 6, valueUsdc: String(vault) }], vault: { name: vaultName, label: VAULT_LABEL[vaultName] ?? vaultName, shares: '1', withdrawableUsdc: String(vault) } })
  }
  const tokens = s.tokens_json ? (JSON.parse(s.tokens_json) as Record<string, string>) : { USDC: String(s.idle_usdc) }
  return {
    address: s.address as FundingView['address'],
    deployed: !!s.deployed,
    block: s.block,
    usdc: tokens.USDC ?? '0',
    eth: '0',
    capUsdc: '100000000000',
    deployMinUsdc: '1000000',
    cbbtc: tokens.cbBTC ?? '0',
    gasReserveWei: '0',
    active: true,
    engine: { placing: false, nextReviewAt: null },
    idle: Object.entries(tokens).filter(([t]) => t === 'USDC').map(([token, amount]) => ({ token, amount, decimals: DECIMALS[token] ?? 18, valueUsdc: amount })),
    positions,
  } as FundingView
}

async function main() {
  const prefix = process.argv[2] ?? ''
  if (!/^[0-9a-f]{8}[0-9a-f-]*$/.test(prefix)) throw new Error('usage: bun scripts/replay.ts <account-key prefix, 8+ hex>')
  const owner = remote(`SELECT DISTINCT user_id FROM accounts WHERE account_key LIKE ${quote(`${prefix}%`)}`)
  if (owner.length !== 1) throw new Error(`${owner.length} owners match ${prefix}`)
  const userId = String(owner[0]!.user_id)
  // Only the columns the loaders read; passkey and owners are placeholders.
  const accounts = remote(`SELECT account_key, user_id, chain_id, address, salt_nonce, preset, policy_version, created_at, env, is_test, remote_json FROM accounts WHERE user_id = ${quote(userId)}`)
  const keys = accounts.map((a) => String(a.account_key))
  const { db, raw } = memory()
  insert(raw, 'accounts', accounts.map((a) => ({ ...a, owners_json: '[]', passkey_credential_id: `replay-${a.account_key}`, passkey_x: '0x0', passkey_y: '0x0', recovery_ack_at: 'x' })))
  const inKeys = keys.map(quote).join(',')
  for (const t of ACCOUNT_TABLES) insert(raw, t, remote(`SELECT * FROM ${t} WHERE account_key IN (${inKeys})`))

  const now = new Date()
  const sleeves = await sleevesOfUser(db, userId)
  const base = sleeves.find((s) => s.chain_id === 8453) ?? sleeves[0]!
  const session: SessionView = { userId: 'replay', accountKey: base.account_key, sleeves: sleeves.map((s) => ({ accountKey: s.account_key, chainId: s.chain_id, chain: s.chain_id === 143 ? 'Monad' : 'Base', address: s.address as `0x${string}` })) } as SessionView
  const funding: Record<string, FundingView> = {}
  const yieldLedger: Record<string, unknown> = {}
  for (const s of sleeves) {
    const snap = raw.query('SELECT * FROM account_snapshot_latest WHERE account_key = ? AND chain_id = ?').get(s.account_key, s.chain_id) as Snap | null
    const vaults = raw.query("SELECT vault FROM yield_ledger_vault_samples WHERE account_key = ? ORDER BY t_s DESC LIMIT 1").get(s.account_key) as { vault: string } | null
    if (snap) funding[s.account_key] = fundingOf(snap, vaults?.vault ?? (s.chain_id === 8453 ? 'vault:gtUSDCp' : null))
    yieldLedger[s.account_key] = await loadYieldLedger(db, s.chain_id, s.account_key, now)
  }
  // The home operator's money map (it always sends one): every chain it reads, here from their snapshots. A sleeve whose
  // last read is over a day old was left (Leave Monad): the operator no longer counts it, and its old read would count
  // the same USDC twice, so it is out of the map.
  const home = funding[base.account_key]
  if (home) {
    const chains = sleeves
      .filter((s) => funding[s.account_key])
      .map((s) => ({ s, f: funding[s.account_key]!, snap: raw.query('SELECT read_at, total_usdc FROM account_snapshot_latest WHERE account_key = ?').get(s.account_key) as { read_at: string; total_usdc: number } }))
      .filter((c) => c.s.chain_id === base.chain_id || now.getTime() - Date.parse(c.snap.read_at) < 86_400_000)
      .map(({ s, f, snap }) => ({ chainId: s.chain_id, safe: s.address, explorerUrl: '', read: { block: f.block, at: snap.read_at, stale: false }, idle: f.idle ?? [], positions: f.positions.map((p) => ({ ...p, chainId: s.chain_id })), gas: { symbol: s.chain_id === 143 ? 'MON' : 'ETH', amount: '0' }, totalUsdc: String(snap.total_usdc) }))
    home.money = { totalUsdc: String(chains.reduce((n, c) => n + Number(c.totalUsdc), 0)), complete: true, chains, inFlight: [] } as unknown as FundingView['money']
  }
  // The public rates the Portfolio also reads (no session): live from beta, so the plan rates are today's, not the fixture's.
  const pub = async (path: string) => {
    try {
      const r = await fetch(`https://beta.mamoru.lol${path}`)
      return r.ok ? await r.json() : null
    } catch {
      return null
    }
  }
  const payload = {
    replay: prefix,
    apy: await pub('/api/apy'),
    pools: await pub('/api/pools'),
    pulledAt: now.toISOString(),
    session,
    funding,
    yieldLedger,
    valueSeries: await loadValueSeries(db, userId, now),
    vsIdle: await loadVsIdle(db, userId, now),
  }
  mkdirSync(OUT, { recursive: true })
  writeFileSync(join(OUT, `${prefix}.json`), JSON.stringify(payload, null, 1))
  const v = payload.vsIdle
  console.log(`${prefix}: ${sleeves.length} sleeve(s), ${payload.valueSeries.points.length} days, netDeposited ${v.netDeposited.status} ${v.netDeposited.usd}, value ${v.valueUsd}, net ${v.breakdown?.netUsd ?? 'n/a'}, notCounted [${v.notCounted.join(',')}] -> .replay/${prefix}.json`)
}

await main()
