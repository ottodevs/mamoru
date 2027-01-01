import { beforeEach, describe, expect, test } from 'bun:test'
import { feeGrowthInside, positionFees } from '@mamoru/uniswap-v3/fees'
import { memoryD1 } from './d1.ts'
import {
  writeReceipts,
  type DayReceiptWire,
  dayOf,
  feeReadinessUsd,
  fetchSnapshot,
  pullWorkedSamples,
  pullYieldLedger,
  writeAccountSnapshot,
  DAILY_OPEN_SQL,
  DAILY_SETTLE_MS,
  dailyOpen,
  writeYieldLedger,
  writeBridges,
  writeWorkedSamples,
  type OperatorFetch,
  type PositionWire,
  type SafeWire,
  type SnapshotWire,
} from '../../src/api/yield-ledger.ts'

const CHAIN_ID = 8453
/** otto/mamoru#589: account_daily refuses a settled day by the real clock, so the fixtures' day is today (UTC). */
const D = new Date().toISOString().slice(0, 10)
const SAFE = '0xAbCdEf0000000000000000000000000000001234'
const ACCOUNT_KEY = 'acct-yield-1'

function seedAccount(db: ReturnType<typeof memoryD1>) {
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('u1', 'a@b.c', '2026-10-01T00:00:00.000Z')`)
  db.raw.exec(
    `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
     VALUES ('${ACCOUNT_KEY}', 'u1', ${CHAIN_ID}, '${SAFE.toLowerCase()}', '[]', 'cred', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`,
  )
}

// A real position: liquidity 1_000_000, fee growth moved by Q128/2 inside the range since the checkpoint, nothing
// owed — the same arithmetic packages/uniswap-v3/src/fees.ts verifies against a simulated collect (#136).
const Q128 = 1n << 128n
const inside = feeGrowthInside(0, -100, 100, Q128, Q128 / 2n, { feeGrowthOutside0X128: 0n, feeGrowthOutside1X128: 0n }, { feeGrowthOutside0X128: 0n, feeGrowthOutside1X128: 0n })
const fees = positionFees({ liquidity: 1_000_000n, feeGrowthInside0LastX128: 0n, feeGrowthInside1LastX128: 0n, tokensOwed0: 0n, tokensOwed1: 0n }, inside)

function position(over: Partial<PositionWire> = {}): PositionWire {
  return {
    tokenId: '42',
    pool: 'pool:USDC/cbBTC/500',
    token0: 'USDC',
    token1: 'cbBTC',
    liquidity: '1000000',
    tickLower: -100,
    tickUpper: 100,
    inRange: true,
    amount0: '5000000',
    amount1: '0',
    accrued0: fees.accrued0.toString(),
    accrued1: fees.accrued1.toString(),
    owed0: '0',
    owed1: '0',
    collectable0: fees.collectable0.toString(),
    collectable1: fees.collectable1.toString(),
    valueUsdc: '5000000',
    feesUsdc: fees.accrued0.toString(),
    owedUsdc: '0',
    holdValueUsdc: '5000000',
    entryAmount0: '5000000',
    entryAmount1: '0',
    entryBlock: 1000,
    entryDay: `${D}`,
    ...over,
  }
}

function safe(over: Partial<SafeWire> = {}): SafeWire {
  return {
    accountKey: ACCOUNT_KEY.slice(0, 8),
    safe: SAFE,
    active: true,
    armed: false,
    deployed: true,
    eth: '0',
    tokens: {},
    positions: [position()],
    idleUsdc: '1000000',
    lpUsdc: '5000000',
    feesUsdc: fees.accrued0.toString(),
    owedUsdc: '0',
    totalUsdc: '6000000',
    ...over,
  }
}

function snapshot(over: Partial<SnapshotWire> = {}): SnapshotWire {
  return {
    chainId: CHAIN_ID,
    block: '1000',
    readAt: `${D}T09:00:00.000Z`,
    pools: { 'pool:USDC/cbBTC/500': { sqrtPriceX96: (1n << 96n).toString(), tick: 0, feeGrowthGlobal0X128: '0', feeGrowthGlobal1X128: '0' } },
    safes: [safe()],
    calls: 6,
    lastError: null,
    ...over,
  }
}

describe('writeAccountSnapshot (otto/mamoru#129, phase 2 of #136)', () => {
  let db: ReturnType<typeof memoryD1>
  beforeEach(() => {
    db = memoryD1()
    seedAccount(db)
  })

  test('one account whose write fails does not stop the others: their daily rows are still written (otto/mamoru#589)', async () => {
    const other = '0x5a7e000000000000000000000000000000005a7e'
    db.raw.exec(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
       VALUES ('5a7e-acct-2', 'u1', ${CHAIN_ID}, '${other}', '[]', 'cred2', '0x1', '0x2', '2', 'v1', '2026-10-01T00:00:00.000Z')`,
    )
    // The first safe is malformed (no positions list): its write throws; the second is written anyway.
    const broken = safe({ safe: other, positions: null as unknown as PositionWire[] })
    const res = await writeAccountSnapshot(db, snapshot({ safes: [broken, safe()] }), new Date(`${D}T09:00:05Z`))
    expect(res).toEqual({ written: 1, unmatched: 0, failed: 1 })
    const days = db.raw.query('SELECT account_key FROM account_daily WHERE day = ?').all(`${D}`) as { account_key: string }[]
    expect(days.map((d) => d.account_key)).toEqual([ACCOUNT_KEY])
  })

  test('a settled day (closed over an hour ago, by the clock when the row is written) gets no daily row; the latest read is still written (otto/mamoru#589)', async () => {
    const old = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10)
    const late = snapshot({ readAt: `${old}T23:59:00.000Z` })
    // The `now` the caller passes does not open the day: the cutoff is taken inside the statement.
    expect((await writeAccountSnapshot(db, late, new Date(`${old}T23:59:05.000Z`))).written).toBe(1)
    expect(db.raw.query('SELECT COUNT(*) AS n FROM account_daily').get()).toEqual({ n: 0 })
    expect((db.raw.query('SELECT read_at FROM account_snapshot_latest').get() as { read_at: string }).read_at).toBe(`${old}T23:59:00.000Z`)
    // A snapshot of the open day is written.
    await writeAccountSnapshot(db, snapshot(), new Date())
    expect(db.raw.query('SELECT day FROM account_daily').all()).toEqual([{ day: D }])
  })

  test('the writer cutoff in SQL has the reader boundary exactly: open below DAILY_SETTLE_MS after the close, refused at it', async () => {
    const open = (closeMs: number) => (db.raw.query(`SELECT ${DAILY_OPEN_SQL} AS ok`).get(closeMs) as { ok: number }).ok === 1
    const nowSec = () => (db.raw.query("SELECT CAST(strftime('%s', 'now') AS INTEGER) AS s").get() as { s: number }).s
    // Retry when the clock ticks a second between reading it and the checks.
    for (;;) {
      const t = nowSec() * 1000
      const atBoundary = open(t - DAILY_SETTLE_MS)
      const justBefore = open(t - DAILY_SETTLE_MS + 1000)
      if (nowSec() * 1000 !== t) continue
      expect(atBoundary).toBe(false)
      expect(justBefore).toBe(true)
      // The reader agrees at the same instants.
      const day = (closeMs: number) => new Date(closeMs - 86_400_000).toISOString().slice(0, 10)
      const close = Date.parse(`${D}T00:00:00.000Z`)
      expect(dailyOpen(day(close), new Date(close + DAILY_SETTLE_MS))).toBe(false)
      expect(dailyOpen(day(close), new Date(close + DAILY_SETTLE_MS - 1))).toBe(true)
      break
    }
  })

  test('resolves account_key by address and writes account_snapshot_latest', async () => {
    const { written, unmatched } = await writeAccountSnapshot(db, snapshot(), new Date(`${D}T09:00:05Z`))
    expect(written).toBe(1)
    expect(unmatched).toBe(0)
    const row = db.raw.query('SELECT * FROM account_snapshot_latest WHERE chain_id = ? AND address = ?').get(CHAIN_ID, SAFE.toLowerCase()) as Record<string, unknown>
    expect(row.account_key).toBe(ACCOUNT_KEY)
    expect(row.env).toBe('prod')
    expect(row.total_usdc).toBe(6_000_000)
  })

  test('rows carry the account environment (#130): beta stays beta, a test account is test', async () => {
    db.raw.exec(`UPDATE accounts SET env = 'beta' WHERE account_key = '${ACCOUNT_KEY}'`)
    await writeAccountSnapshot(db, snapshot(), new Date(`${D}T09:00:05Z`))
    const latest = () => db.raw.query('SELECT env FROM account_snapshot_latest WHERE address = ?').get(SAFE.toLowerCase()) as { env: string }
    const daily = () => db.raw.query('SELECT env FROM account_daily WHERE address = ?').get(SAFE.toLowerCase()) as { env: string }
    expect(latest().env).toBe('beta')
    expect(daily().env).toBe('beta')
    db.raw.exec(`UPDATE accounts SET is_test = 1 WHERE account_key = '${ACCOUNT_KEY}'`)
    await writeAccountSnapshot(db, snapshot(), new Date(`${D}T09:10:05Z`))
    expect(latest().env).toBe('test')
    expect(daily().env).toBe('test')
  })

  test('a row written as unknown before the account had an environment is corrected on the next pull', async () => {
    await writeAccountSnapshot(db, snapshot(), new Date(`${D}T09:00:05Z`))
    db.raw.exec(`UPDATE account_snapshot_latest SET env = 'unknown'`)
    db.raw.exec(`UPDATE account_daily SET env = 'unknown'`)
    await writeAccountSnapshot(db, snapshot(), new Date(`${D}T09:10:05Z`))
    expect((db.raw.query('SELECT env FROM account_snapshot_latest').get() as { env: string }).env).toBe('prod')
    expect((db.raw.query('SELECT env FROM account_daily').get() as { env: string }).env).toBe('prod')
  })

  test('a safe with no matching account is skipped, not written, not an error', async () => {
    const { written, unmatched } = await writeAccountSnapshot(db, snapshot({ safes: [safe({ safe: '0x0000000000000000000000000000000000dEaD' })] }), new Date())
    expect(written).toBe(0)
    expect(unmatched).toBe(1)
  })

  test('account_daily: first call of the day opens; a later call the same day only moves the close columns', async () => {
    await writeAccountSnapshot(db, snapshot({ readAt: `${D}T09:00:00.000Z`, block: '1000' }), new Date(`${D}T09:00:05Z`))
    await writeAccountSnapshot(db, snapshot({ readAt: `${D}T18:00:00.000Z`, block: '1500', safes: [safe({ totalUsdc: '7000000' })] }), new Date(`${D}T18:00:05Z`))
    const row = db.raw.query('SELECT * FROM account_daily WHERE day = ? AND chain_id = ? AND address = ?').get(`${D}`, CHAIN_ID, SAFE.toLowerCase()) as Record<string, unknown>
    expect(row.block_open).toBe(1000)
    expect(row.block_close).toBe(1500)
    expect(row.total_open_usdc).toBe(6_000_000)
    expect(row.total_close_usdc).toBe(7_000_000)
  })

  test('collected_usdc and gas_paid_wei stay null until a receipt carries them, and a later call without one does not erase them', async () => {
    const now = new Date(`${D}T09:00:05Z`)
    await writeAccountSnapshot(db, snapshot(), now)
    let row = db.raw.query('SELECT collected_usdc, gas_paid_wei FROM account_daily WHERE day = ?').get(`${D}`) as Record<string, unknown>
    expect(row.collected_usdc).toBeNull()
    expect(row.gas_paid_wei).toBeNull()

    const receipts = new Map([[ACCOUNT_KEY, { collectedUsd: 42, gasWei: '12345' }]])
    await writeAccountSnapshot(db, snapshot(), now, receipts)
    row = db.raw.query('SELECT collected_usdc, gas_paid_wei FROM account_daily WHERE day = ?').get(`${D}`) as Record<string, unknown>
    expect(row.collected_usdc).toBe(42)
    expect(row.gas_paid_wei).toBe('12345')

    await writeAccountSnapshot(db, snapshot(), now)
    row = db.raw.query('SELECT collected_usdc, gas_paid_wei FROM account_daily WHERE day = ?').get(`${D}`) as Record<string, unknown>
    expect(row.collected_usdc).toBe(42)
    expect(row.gas_paid_wei).toBe('12345')
  })
})

describe('writeYieldLedger (otto/mamoru#129): reconciliation against the fee math', () => {
  let db: ReturnType<typeof memoryD1>
  beforeEach(() => {
    db = memoryD1()
    seedAccount(db)
  })

  test('accrued0_close/accrued1_close/accrued_usd_close match packages/uniswap-v3/src/fees.ts exactly', async () => {
    const { written, skipped } = await writeYieldLedger(db, snapshot(), new Date(`${D}T09:00:05Z`))
    expect(written).toBe(1)
    expect(skipped).toBe(0)
    const row = db.raw.query('SELECT * FROM yield_ledger_position_daily WHERE day = ? AND token_id = ?').get(`${D}`, 42) as Record<string, unknown>
    expect(row.env).toBe('prod')
    expect(BigInt(row.accrued0_close as string)).toBe(fees.accrued0)
    expect(BigInt(row.accrued1_close as string)).toBe(fees.accrued1)
    expect(row.accrued_usd_close).toBe(Number(fees.accrued0))
  })

  test('a position without holdValueUsdc (the yield_ledger flag off on the operator) is skipped, not written with a guessed baseline', async () => {
    const { written, skipped } = await writeYieldLedger(db, snapshot({ safes: [safe({ positions: [position({ holdValueUsdc: undefined })] })] }), new Date())
    expect(written).toBe(0)
    expect(skipped).toBe(1)
  })

  test('a position missing just one entry* field is skipped too, even with holdValueUsdc present (code-review finding: these four must travel together)', async () => {
    const { written, skipped } = await writeYieldLedger(db, snapshot({ safes: [safe({ positions: [position({ entryDay: undefined })] })] }), new Date())
    expect(written).toBe(0)
    expect(skipped).toBe(1)
  })

  test('the entry baseline is captured once and never moved by a later read with different amounts', async () => {
    await writeYieldLedger(db, snapshot(), new Date(`${D}T09:00:00Z`))
    await writeYieldLedger(db, snapshot({ readAt: `${D}T18:00:00Z`, safes: [safe({ positions: [position({ amount0: '9999999' })] })] }), new Date(`${D}T18:00:00Z`))
    const entry = db.raw.query('SELECT * FROM yield_ledger_position_entry WHERE token_id = 42').get() as Record<string, unknown>
    expect(entry.entry_amount0).toBe('5000000')
    expect(entry.env).toBe('prod')
  })

  test('yield_ledger_position_entry stores entryAmount0/1, not the position\'s current amount0/1, even when they differ (code-review finding, PR #43)', async () => {
    // The operator's baseline (entryAmount0) can differ from the position's amount0 on the very tick the Worker
    // first observes it: a reorder/rerange between the operator's capture and the Worker's pull, for example.
    await writeYieldLedger(db, snapshot({ safes: [safe({ positions: [position({ amount0: '123456', entryAmount0: '5000000' })] })] }), new Date())
    const entry = db.raw.query('SELECT entry_amount0 FROM yield_ledger_position_entry WHERE token_id = 42').get() as Record<string, unknown>
    expect(entry.entry_amount0).toBe('5000000')
    expect(entry.entry_amount0).not.toBe('123456')
  })

  test('value vs hold is derivable from stored columns: equal entry and current value means zero drift', async () => {
    await writeYieldLedger(db, snapshot(), new Date())
    const row = db.raw.query('SELECT value_usd, hold_value_usd FROM yield_ledger_position_daily WHERE token_id = 42').get() as Record<string, unknown>
    expect(row.value_usd).toBe(row.hold_value_usd)
  })

  test('fee readiness: collected_usd from a receipt sets fee_accrued_usd to 10%, stored, and survives a later call without one', async () => {
    const receipts = new Map([['42', { collectedUsd: 100, collected0: '100000000', collected1: '0' }]])
    await writeYieldLedger(db, snapshot(), new Date(`${D}T09:00:00Z`), receipts)
    let row = db.raw.query('SELECT collected_usd, fee_accrued_usd FROM yield_ledger_position_daily WHERE token_id = 42').get() as Record<string, unknown>
    expect(row.collected_usd).toBe(100)
    expect(row.fee_accrued_usd).toBe(10)
    expect(feeReadinessUsd(100)).toBe(10)
    expect(feeReadinessUsd(null)).toBeNull()

    await writeYieldLedger(db, snapshot({ readAt: `${D}T18:00:00Z` }), new Date(`${D}T18:00:00Z`))
    row = db.raw.query('SELECT collected_usd, fee_accrued_usd FROM yield_ledger_position_daily WHERE token_id = 42').get() as Record<string, unknown>
    expect(row.collected_usd).toBe(100)
    expect(row.fee_accrued_usd).toBe(10)
  })
})

describe('writeReceipts (otto/mamoru#129): the operator\'s per-day gas and collected fees', () => {
  let db: ReturnType<typeof memoryD1>
  beforeEach(() => {
    db = memoryD1()
    seedAccount(db)
  })
  const day = `${D}`
  const now = new Date(`${D}T09:00:05Z`)
  const withReceipts = (days: DayReceiptWire[], safeAddr: string = SAFE) => snapshot({ receipts: [{ safe: safeAddr, days }] })
  const accountRow = () => db.raw.query('SELECT collected_usdc, gas_paid_wei FROM account_daily WHERE day = ?').get(day) as Record<string, unknown>
  const positionRow = () => db.raw.query('SELECT collected0, collected1, collected_usd, fee_accrued_usd FROM yield_ledger_position_daily WHERE day = ? AND token_id = 42').get(day) as Record<string, unknown>
  const collectedRow = (tokenId: number) => db.raw.query('SELECT account_key, env, collected0, collected1, collected_usd FROM yield_ledger_position_collected WHERE day = ? AND token_id = ?').get(day, tokenId) as Record<string, unknown> | null

  test('fills the day\'s rows, and writing the same totals again changes nothing', async () => {
    await writeAccountSnapshot(db, snapshot(), now)
    await writeYieldLedger(db, snapshot(), now)
    const r = withReceipts([{ day, gasWei: '777', collectedUsdc: '500', positions: [{ tokenId: '42', collected0: '500', collected1: '3', collectedUsdc: '500' }] }])
    await writeReceipts(db, r, now)
    await writeReceipts(db, r, now)
    expect(accountRow()).toEqual({ collected_usdc: 500, gas_paid_wei: '777' })
    expect(positionRow()).toEqual({ collected0: '500', collected1: '3', collected_usd: 500, fee_accrued_usd: 50 })
    expect(collectedRow(42)).toEqual({ account_key: ACCOUNT_KEY, env: 'prod', collected0: '500', collected1: '3', collected_usd: 500 })
    expect(db.raw.query('SELECT COUNT(*) AS n FROM yield_ledger_position_collected').get()).toEqual({ n: 1 })
  })

  test('gas in USDC (#380): a later unpriced op makes the day unknown again, not the stale sum; an unmigrated table keeps the receipts syncing', async () => {
    const gas = () => db.raw.query('SELECT gas_paid_wei, gas_paid_usdc FROM yield_ledger_account_receipts WHERE day = ?').get(day) as Record<string, unknown>
    await writeReceipts(db, withReceipts([{ day, gasWei: '100', gasUsdc: '300', positions: [] }]), now)
    expect(gas()).toEqual({ gas_paid_wei: '100', gas_paid_usdc: 300 })
    await writeReceipts(db, withReceipts([{ day, gasWei: '150', positions: [] }]), now)
    expect(gas()).toEqual({ gas_paid_wei: '150', gas_paid_usdc: null })
    db.raw.exec('ALTER TABLE yield_ledger_account_receipts DROP COLUMN gas_paid_usdc')
    await writeReceipts(db, withReceipts([{ day, gasWei: '200', gasUsdc: '400', positions: [] }]), now)
    expect(db.raw.query('SELECT gas_paid_wei FROM yield_ledger_account_receipts WHERE day = ?').get(day)).toEqual({ gas_paid_wei: '200' })
    expect((db.raw.query('SELECT digest FROM yield_ledger_account_receipts WHERE day = ?').get(day) as { digest: string }).digest.startsWith('nogas:')).toBe(true) // rewritten once the column exists
  })

  test('slippage in USDC (#441): written next to the gas, NULL when the day has none; an unmigrated column keeps the gas syncing', async () => {
    const row = () => db.raw.query('SELECT gas_paid_usdc, slippage_usdc, digest FROM yield_ledger_account_receipts WHERE day = ?').get(day) as { gas_paid_usdc: number | null; slippage_usdc: number | null; digest: string }
    await writeReceipts(db, withReceipts([{ day, gasWei: '100', gasUsdc: '300', slippageUsdc: '-25', positions: [] }]), now)
    expect(row()).toMatchObject({ gas_paid_usdc: 300, slippage_usdc: -25 })
    await writeReceipts(db, withReceipts([{ day, gasWei: '100', gasUsdc: '300', slippageUsdc: '1200', positions: [] }]), now)
    expect(row()).toMatchObject({ gas_paid_usdc: 300, slippage_usdc: 1200 })
    await writeReceipts(db, withReceipts([{ day, gasWei: '100', gasUsdc: '300', positions: [] }]), now)
    expect(row()).toMatchObject({ gas_paid_usdc: 300, slippage_usdc: null })
    db.raw.exec('ALTER TABLE yield_ledger_account_receipts DROP COLUMN slippage_usdc')
    const old = () => db.raw.query('SELECT gas_paid_usdc, digest FROM yield_ledger_account_receipts WHERE day = ?').get(day) as { gas_paid_usdc: number | null; digest: string }
    await writeReceipts(db, withReceipts([{ day, gasWei: '200', gasUsdc: '400', slippageUsdc: '7', positions: [] }]), now)
    expect(old().gas_paid_usdc).toBe(400)
    expect(old().digest.startsWith('noslip:')).toBe(true) // rewritten once the column exists
    await writeReceipts(db, withReceipts([{ day, gasWei: '300', gasUsdc: '500', positions: [] }]), now)
    expect(old().digest.startsWith('noslip:')).toBe(false) // nothing missing: the day is whole
  })

  test('a day not priced yet keeps the stored USD figure but still takes the gas and raw amounts', async () => {
    await writeAccountSnapshot(db, snapshot(), now)
    await writeYieldLedger(db, snapshot(), now)
    await writeReceipts(db, withReceipts([{ day, gasWei: '1', collectedUsdc: '9', positions: [{ tokenId: '42', collected0: '9', collected1: '0', collectedUsdc: '9' }] }]), now)
    await writeReceipts(db, withReceipts([{ day, gasWei: '2', positions: [{ tokenId: '42', collected0: '10', collected1: '0' }] }]), now)
    expect(accountRow()).toEqual({ collected_usdc: 9, gas_paid_wei: '2' })
    expect(positionRow()).toEqual({ collected0: '10', collected1: '0', collected_usd: 9, fee_accrued_usd: 1 })
    expect(collectedRow(42)?.collected_usd).toBe(9)
  })

  test('a position burned before any snapshot of the day saw it keeps its collected fees', async () => {
    await writeAccountSnapshot(db, snapshot(), now)
    await writeReceipts(db, withReceipts([{ day, gasWei: '5', collectedUsdc: '70', positions: [{ tokenId: '77', collected0: '70', collected1: '0', collectedUsdc: '70' }] }]), now)
    expect(db.raw.query('SELECT COUNT(*) AS n FROM yield_ledger_position_daily WHERE token_id = 77').get()).toEqual({ n: 0 })
    expect(collectedRow(77)?.collected_usd).toBe(70)
    expect(accountRow().collected_usdc).toBe(70)
  })

  const receiptsRow = (d = day) => db.raw.query('SELECT account_key, gas_paid_wei, collected_usdc FROM yield_ledger_account_receipts WHERE day = ?').get(d) as Record<string, unknown> | null

  test('a day with no snapshot row (account stopped right after an op) is kept in the account receipts, never as an invented account_daily row', async () => {
    await writeReceipts(db, withReceipts([{ day, gasWei: '5', collectedUsdc: '0', positions: [] }]), now)
    expect(db.raw.query('SELECT COUNT(*) AS n FROM account_daily').get()).toEqual({ n: 0 })
    expect(receiptsRow()).toEqual({ account_key: ACCOUNT_KEY, gas_paid_wei: '5', collected_usdc: 0 })
  })

  test('an unchanged day is skipped by digest; a changed or long-past day is written', async () => {
    const d = { day, gasWei: '5', collectedUsdc: '1', positions: [] }
    await writeReceipts(db, withReceipts([d]), now)
    db.raw.exec(`UPDATE yield_ledger_account_receipts SET gas_paid_wei = 'tampered'`)
    await writeReceipts(db, withReceipts([d]), now)
    expect(receiptsRow()?.gas_paid_wei).toBe('tampered')
    await writeReceipts(db, withReceipts([{ ...d, gasWei: '6' }, { day: '2025-01-01', gasWei: '9', positions: [] }]), now)
    expect(receiptsRow()?.gas_paid_wei).toBe('6')
    expect(receiptsRow('2025-01-01')?.gas_paid_wei).toBe('9')
  })

  test('a snapshot row created after the day\'s receipt was delivered (stopped, then restarted) still carries it', async () => {
    await writeReceipts(db, withReceipts([{ day, gasWei: '5', collectedUsdc: '95', positions: [{ tokenId: '42', collected0: '95', collected1: '0', collectedUsdc: '95' }] }]), now)
    await writeAccountSnapshot(db, snapshot(), now)
    await writeYieldLedger(db, snapshot(), now)
    expect(accountRow()).toEqual({ collected_usdc: 95, gas_paid_wei: '5' })
    expect(positionRow()).toEqual({ collected0: '95', collected1: '0', collected_usd: 95, fee_accrued_usd: 10 })
    await writeAccountSnapshot(db, snapshot({ readAt: `${D}T18:00:00.000Z` }), now)
    expect(accountRow()).toEqual({ collected_usdc: 95, gas_paid_wei: '5' })
  })

  test('skips a safe no account owns', async () => {
    await writeAccountSnapshot(db, snapshot(), now)
    await writeReceipts(db, withReceipts([{ day, gasWei: '5', positions: [{ tokenId: '9', collected0: '1', collected1: '1' }] }], '0x0000000000000000000000000000000000dEaD'), now)
    expect(accountRow().gas_paid_wei).toBeNull()
    expect(collectedRow(9)).toBeNull()
    expect(db.raw.query('SELECT COUNT(*) AS n FROM yield_ledger_account_receipts').get()).toEqual({ n: 0 })
  })
})

describe('dayOf', () => {
  test('is the UTC date of an ISO timestamp', () => {
    expect(dayOf(`${D}T23:59:59.999Z`)).toBe(`${D}`)
  })
})

function fetcher(status: number, body: unknown): OperatorFetch {
  return async () => new Response(JSON.stringify(body), { status })
}

describe('fetchSnapshot', () => {
  test('404 (loop off) and 503 (no read yet) both answer null, never throw', async () => {
    expect(await fetchSnapshot('http://op', 'secret', fetcher(404, { error: 'snapshot off' }))).toBeNull()
    expect(await fetchSnapshot('http://op', 'secret', fetcher(503, { error: 'no snapshot yet' }))).toBeNull()
  })

  test('an unreachable operator answers null instead of throwing', async () => {
    const broken: OperatorFetch = async () => {
      throw new Error('connect refused')
    }
    expect(await fetchSnapshot('http://op', 'secret', broken)).toBeNull()
  })

  test('200 parses the body as the snapshot', async () => {
    const snap = snapshot()
    expect(await fetchSnapshot('http://op', 'secret', fetcher(200, snap))).toEqual(snap)
  })
})

describe('pullYieldLedger: one cron tick end to end', () => {
  test('null when the operator has nothing to say; writes both tables when it does', async () => {
    const db = memoryD1()
    seedAccount(db)
    expect(await pullYieldLedger(db, 'http://op', 'secret', fetcher(404, {}), new Date())).toBeNull()
    const result = await pullYieldLedger(db, 'http://op', 'secret', fetcher(200, snapshot()), new Date())
    expect(result).toEqual({ accounts: 1, positions: 1 })
  })
})

describe('pullWorkedSamples (otto/mamoru#358): the Monad tick stores the Monad receipts too', () => {
  test("a Monad harvest's collected fees land under chain 143 for the account's Monad Safe; a snapshot of another chain writes nothing", async () => {
    const db = memoryD1()
    seedAccount(db)
    db.raw.exec(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
       VALUES ('${ACCOUNT_KEY}-monad', 'u1', 143, '${SAFE.toLowerCase()}', '[]', 'cred', '0x1', '0x2', '1', 'v6', '2026-11-01T00:00:00.000Z')`,
    )
    const monad = snapshot({ chainId: 143, pools: {}, safes: [], receipts: [{ safe: SAFE, days: [{ day: '2026-11-04', gasWei: '7000', collectedUsdc: '11', positions: [{ tokenId: '49417', collected0: '5', collected1: '6', collectedUsdc: '11' }] }] }] })
    expect(await pullWorkedSamples(db, 8453, 'http://op', 'secret', fetcher(200, monad), new Date())).toBeNull()
    expect(db.raw.query('SELECT COUNT(*) AS n FROM yield_ledger_account_receipts').get()).toEqual({ n: 0 })
    await pullWorkedSamples(db, 143, 'http://op', 'secret', fetcher(200, monad), new Date())
    expect(db.raw.query('SELECT chain_id, account_key, collected_usdc, gas_paid_wei FROM yield_ledger_account_receipts').all()).toEqual([
      { chain_id: 143, account_key: `${ACCOUNT_KEY}-monad`, collected_usdc: 11, gas_paid_wei: '7000' },
    ])
    expect(db.raw.query('SELECT chain_id, token_id, collected0, collected1 FROM yield_ledger_position_collected').all()).toEqual([{ chain_id: 143, token_id: 49417, collected0: '5', collected1: '6' }])
  })
})

describe('pullWorkedSamples, spec 013 B1: Monad daily totals', () => {
  test('STATS-S04: a Monad snapshot writes account_snapshot_latest and account_daily under the sleeve, chain 143; Base rows untouched', async () => {
    const db = memoryD1()
    seedAccount(db)
    db.raw.exec(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
       VALUES ('${ACCOUNT_KEY}-monad', 'u1', 143, '${SAFE.toLowerCase()}', '[]', 'cred', '0x1', '0x2', '1', 'v6', '2026-11-01T00:00:00.000Z')`,
    )
    const base = snapshot()
    const monadSafe = { ...base.safes[0]!, idleUsdc: '7000000', lpUsdc: '30000000', feesUsdc: '10000', owedUsdc: '0', totalUsdc: '37010000' }
    const monad = snapshot({ chainId: 143, safes: [monadSafe] })
    await pullWorkedSamples(db, 143, 'http://op', 'secret', fetcher(200, monad), new Date(`${D}T09:00:05Z`))
    expect(db.raw.query('SELECT chain_id, account_key, total_usdc FROM account_snapshot_latest').all()).toEqual([{ chain_id: 143, account_key: `${ACCOUNT_KEY}-monad`, total_usdc: 37010000 }])
    expect(db.raw.query('SELECT chain_id, account_key, total_close_usdc FROM account_daily').all()).toEqual([{ chain_id: 143, account_key: `${ACCOUNT_KEY}-monad`, total_close_usdc: 37010000 }])
    // A Base pull afterwards keeps the Monad rows and adds its own under chain 8453.
    await pullYieldLedger(db, 'http://op', 'secret', fetcher(200, base), new Date(`${D}T09:00:05Z`))
    expect((db.raw.query('SELECT chain_id FROM account_daily ORDER BY chain_id').all() as { chain_id: number }[]).map((r) => r.chain_id)).toEqual([143, 8453])
  })

  test('otto/mamoru#619: a stopped Safe that was emptied ends with a latest row of 0, and gets no row anywhere else', async () => {
    const db = memoryD1()
    seedAccount(db)
    db.raw.exec(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
       VALUES ('${ACCOUNT_KEY}-monad', 'u1', 143, '${SAFE.toLowerCase()}', '[]', 'cred', '0x1', '0x2', '1', 'v6', '2026-11-01T00:00:00.000Z')`,
    )
    const at = new Date(`${D}T09:00:05Z`)
    const zero = { positions: [], idleUsdc: '0', lpUsdc: '0', feesUsdc: '0', owedUsdc: '0', totalUsdc: '0' }
    const count = (t: string) => (db.raw.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n
    await pullWorkedSamples(db, 143, 'http://op', 'secret', fetcher(200, snapshot({ chainId: 143, safes: [safe({ positions: [], totalUsdc: '449550202', idleUsdc: '449550202' })] })), at)
    const before = [count('account_daily'), count('account_worked_samples')]
    const later = (over: Partial<SafeWire>, minute: number) => pullWorkedSamples(db, 143, 'http://op', 'secret', fetcher(200, snapshot({ chainId: 143, block: String(1000 + minute), readAt: `${D}T09:${minute}:00.000Z`, safes: [safe({ active: false, armed: false, ...over })] })), at)
    await later(zero, 10)
    expect(db.raw.query('SELECT total_usdc, idle_usdc, positions_json, block FROM account_snapshot_latest').all()).toEqual([{ total_usdc: 0, idle_usdc: 0, positions_json: '[]', block: 1010 }])
    expect([count('account_daily'), count('account_worked_samples')]).toEqual(before)
    expect((db.raw.query('SELECT total_close_usdc AS u FROM account_daily').get() as { u: number }).u).toBe(449550202)
    // A stopped Safe that holds money again is money like any other.
    await later({ ...zero, idleUsdc: '28860000', totalUsdc: '28860000' }, 20)
    expect((db.raw.query('SELECT total_close_usdc AS u FROM account_daily').get() as { u: number }).u).toBe(28860000)
    // An account that runs and holds nothing keeps its daily row: it is not a left one.
    await later({ ...zero, active: true }, 30)
    expect((db.raw.query('SELECT total_close_usdc AS u FROM account_daily').get() as { u: number }).u).toBe(0)
  })
})

describe('spec 013 B5: stats facts (accrued fees per sample, CCTP transfers)', () => {
  const NOW = new Date('2026-11-06T18:00:00.000Z')
  test('worked samples carry the accrued fees of each pool row; vault and idle rows have none', async () => {
    const db = memoryD1()
    seedAccount(db)
    await writeWorkedSamples(db, snapshot({ safes: [safe({ positions: [position({ feesUsdc: '1200' }), position({ tokenId: '43', feesUsdc: '300' })], vaults: [{ name: 'vault:gtUSDCp', shares: '1', valueUsdc: '5000000' }] })] }), NOW)
    expect(db.raw.query('SELECT pool, fees_usd FROM account_worked_samples ORDER BY pool').all()).toEqual([
      { pool: 'pool:USDC/cbBTC/500', fees_usd: 1500 },
      { pool: 'vault:gtUSDCp', fees_usd: null },
    ])
    // An older operator without feesUsdc: NULL, not NaN.
    const db2 = memoryD1()
    seedAccount(db2)
    const old = position({ feesUsdc: undefined as unknown as string })
    await writeWorkedSamples(db2, snapshot({ safes: [safe({ positions: [old] })] }), NOW)
    expect(db2.raw.query('SELECT fees_usd FROM account_worked_samples').all()).toEqual([{ fees_usd: null }])
  })

  test('STATS-S16: transfers are stored under the Base account, only move forward, and keep blocks once known', async () => {
    const db = memoryD1()
    seedAccount(db)
    const bridge = (state: 'sending' | 'burned' | 'minted', over = {}) => ({ id: '0xb1', direction: 'out' as const, accountKey: 'opkey', safe: SAFE.toLowerCase(), amountUsdc: '200000000', state, ...over })
    const row = () => db.raw.query('SELECT account_key, state, burn_block, minted_block FROM yield_ledger_bridges').get()
    await writeBridges(db, snapshot({ bridges: [bridge('burned', { burnBlock: '100' })] }), NOW)
    expect(row()).toEqual({ account_key: ACCOUNT_KEY, state: 'burned', burn_block: 100, minted_block: null })
    await writeBridges(db, snapshot({ bridges: [bridge('minted', { mintedBlock: '5000' })] }), NOW)
    expect(row()).toEqual({ account_key: ACCOUNT_KEY, state: 'minted', burn_block: 100, minted_block: 5000 })
    await writeBridges(db, snapshot({ bridges: [bridge('sending')] }), NOW) // a stale delivery never moves it back
    expect(row()).toEqual({ account_key: ACCOUNT_KEY, state: 'minted', burn_block: 100, minted_block: 5000 })
  })
})

describe('spec 013 A1-D2: the latest snapshot keeps positions by token and idle by token', () => {
  test('positions_json carries tokens, amounts and legs; tokens_json the idle split; an older operator leaves tokens_json NULL', async () => {
    const db = memoryD1()
    seedAccount(db)
    const legs = position({ value0Usdc: '3000000', value1Usdc: '2000000', valueUsdc: '5000000' })
    await writeAccountSnapshot(db, snapshot({ safes: [safe({ positions: [legs], tokensUsdc: { USDC: '7000000', cbBTC: '1000000' } })] }), new Date())
    const row = db.raw.query('SELECT positions_json, tokens_json FROM account_snapshot_latest').get() as { positions_json: string; tokens_json: string | null }
    expect(JSON.parse(row.positions_json)[0]).toMatchObject({ token0: 'USDC', token1: 'cbBTC', amount0: '5000000', amount1: '0', value0Usdc: '3000000', value1Usdc: '2000000' })
    expect(JSON.parse(row.tokens_json!)).toEqual({ USDC: '7000000', cbBTC: '1000000' })
    await writeAccountSnapshot(db, snapshot({ safes: [safe()] }), new Date())
    expect((db.raw.query('SELECT tokens_json FROM account_snapshot_latest').get() as { tokens_json: string | null }).tokens_json).toBeNull()
  })
})
