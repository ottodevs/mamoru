import { beforeEach, describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { chainOrder, firstVaultIncome, measureInterval, REPAIR_PER_PULL, vaultYield, writeDayBackfill, writeIncome, type VaultFlowWire } from '../../src/api/income-ledger.ts'
import { earnedFrom, loadEarned } from '../../src/api/earned.ts'
import type { SnapshotWire } from '../../src/api/yield-ledger.ts'

const CHAIN = 8453
const KEY = 'acct-income-1'
const SAFE = '0x1111111111111111111111111111111111111111'
const E18 = 10n ** 18n
const resolve = async () => ({ accountKey: KEY, env: 'prod' as const })
const T0 = Date.parse('2026-11-06T12:00:00.000Z') / 1000

const flow = (kind: 'deposit' | 'withdraw', assets: bigint, shares: bigint, t: number, logIndex = 1, block?: number): VaultFlowWire => ({ vault: 'vault:gtUSDCp', kind, assets: assets.toString(), shares: shares.toString(), logIndex, id: `0x${t}:${logIndex}`, t, ...(block ? { block } : {}) })

describe('vaultYield (spec 012 HRV-R5): explained shares only, split at every flow', () => {
  test('HRV-S28: 100 explained shares at 1.00, 50 redeemed at 1.01, next sample at 1.02 → 1.5, not 2.0', () => {
    const usd = vaultYield({ t: 0, shares: 100n * E18, value: 100_000_000n, explained: 100n * E18 }, { t: 20, shares: 50n * E18, value: 51_000_000n, explained: 50n * E18 }, [flow('withdraw', 50_500_000n, 50n * E18, 10)])
    expect(usd).toBe(1_500_000n)
  })

  test('a deposit mid-interval earns only from its own price on', () => {
    const usd = vaultYield({ t: 0, shares: 100n * E18, value: 100_000_000n, explained: 100n * E18 }, { t: 20, shares: 150n * E18, value: 153_000_000n, explained: 150n * E18 }, [flow('deposit', 50_500_000n, 50n * E18, 10)])
    // 100 × 0.01 before the deposit, 150 × 0.01 after it.
    expect(usd).toBe(2_500_000n)
  })

  test('HRV-S27: 999 of 1,000 shares explained, price up 1 % → yield on the 999 only', () => {
    const usd = vaultYield({ t: 0, shares: 1000n * E18, value: 1_000_000_000n, explained: 999n * E18 }, { t: 10, shares: 1000n * E18, value: 1_010_000_000n, explained: 999n * E18 }, [])
    expect(usd).toBe(9_990_000n)
  })

  test('a share change no flow explains (a full withdrawal whose receipt is unread) → not counted, never 0', () => {
    expect(vaultYield({ t: 0, shares: 100n * E18, value: 100_000_000n, explained: 100n * E18 }, { t: 20, shares: 0n, value: 0n, explained: null }, [])).toBeNull()
  })

  test('unknown explained shares at the previous sample → not counted (null), never 0', () => {
    expect(vaultYield({ t: 0, shares: 1n, value: 1n, explained: null }, { t: 1, shares: 1n, value: 2n, explained: 1n }, [])).toBeNull()
  })
})

describe('writeIncome and writeDayBackfill', () => {
  let db: ReturnType<typeof memoryD1>
  beforeEach(() => {
    db = memoryD1()
  })
  const snap = (t: number, vaults: { shares: bigint; value: bigint }[] | null, receipts: NonNullable<SnapshotWire['receipts']>, block = '1'): SnapshotWire => ({
    chainId: CHAIN, block, readAt: new Date(t * 1000).toISOString(), pools: {}, calls: 0, lastError: null, receipts,
    safes: [{ accountKey: KEY.slice(0, 8), safe: SAFE, active: true, armed: true, deployed: true, eth: '0', tokens: {}, positions: [], idleUsdc: '0', lpUsdc: '0', feesUsdc: '0', owedUsdc: '0', totalUsdc: '0', ...(vaults ? { vaults: vaults.map((v) => ({ name: 'vault:gtUSDCp', shares: v.shares.toString(), valueUsdc: v.value.toString() })) } : {}) }],
  })
  const income = () => db.raw.query('SELECT event_id, source, t_s, from_s, usd FROM yield_ledger_income ORDER BY event_id').all() as { event_id: string; source: string; t_s: number; from_s: number | null; usd: number | null }[]

  test('fee events are inserted once; an unpriced one is filled by a later pull and never overwritten', async () => {
    await writeIncome(db, snap(T0, null, [{ safe: SAFE, days: [], events: [{ id: '0xaa:4', t: T0 - 60, source: 'harvest' }, { id: '0xaa:9', t: T0 - 60, source: 'harvest', usdc: '7' }] }]), new Date(), resolve)
    await writeIncome(db, snap(T0 + 60, null, [{ safe: SAFE, days: [], events: [{ id: '0xaa:4', t: T0 - 60, source: 'harvest', usdc: '5' }, { id: '0xaa:9', t: T0 - 60, source: 'harvest', usdc: '999' }] }]), new Date(), resolve)
    expect(income().map((r) => [r.event_id, r.usd])).toEqual([['0xaa:4', 5], ['0xaa:9', 7]])
  })

  test('a vault: first sample backfills explained value minus net deposits, the next ones write vault-yield over their interval', async () => {
    const vault = (explained: string | null) => ({ flows: [flow('deposit', 100_000_000n, 100n * E18, T0 - 3600)], explained: explained === null ? null : { 'vault:gtUSDCp': explained } })
    await writeIncome(db, snap(T0, [{ shares: 100n * E18, value: 101_000_000n }], [{ safe: SAFE, days: [], vault: vault((100n * E18).toString()) }]), new Date(), resolve)
    await writeIncome(db, snap(T0 + 600, [{ shares: 100n * E18, value: 101_500_000n }], [{ safe: SAFE, days: [], vault: vault((100n * E18).toString()) }]), new Date(), resolve)
    expect(income()).toEqual([
      { event_id: `vault-backfill:${CHAIN}:${KEY}:vault:gtUSDCp`, source: 'backfill', t_s: T0, from_s: null, usd: 1_000_000 },
      { event_id: `vault:${CHAIN}:${KEY}:vault:gtUSDCp:${T0 + 600}`, source: 'vault-yield', t_s: T0 + 600, from_s: T0, usd: 500_000 },
    ])
  })

  test('a vault left before any sample: income is what came out above what went in', async () => {
    const flows = [flow('deposit', 100_000_000n, 100n * E18, T0 - 7200, 1), flow('withdraw', 101_000_000n, 100n * E18, T0 - 3600, 2)]
    await writeIncome(db, snap(T0, [], [{ safe: SAFE, days: [], vault: { flows, explained: { 'vault:gtUSDCp': '0' } } }]), new Date(), resolve)
    expect(income()).toEqual([{ event_id: `vault-backfill:${CHAIN}:${KEY}:vault:gtUSDCp`, source: 'backfill', t_s: T0, from_s: null, usd: 1_000_000 }])
  })

  test('rows not counted while a receipt was unread are measured again once every flow is known', async () => {
    const dep = flow('deposit', 100_000_000n, 100n * E18, T0 - 3600)
    await writeIncome(db, snap(T0, [{ shares: 100n * E18, value: 101_000_000n }], [{ safe: SAFE, days: [], vault: { flows: [], explained: null } }]), new Date(), resolve)
    await writeIncome(db, snap(T0 + 600, [{ shares: 100n * E18, value: 101_500_000n }], [{ safe: SAFE, days: [], vault: { flows: [], explained: null } }]), new Date(), resolve)
    expect(income().map((r) => r.usd)).toEqual([null, null, null])
    await writeIncome(db, snap(T0 + 1200, [{ shares: 100n * E18, value: 102_000_000n }], [{ safe: SAFE, days: [], vault: { flows: [dep], explained: { 'vault:gtUSDCp': (100n * E18).toString() } } }]), new Date(), resolve)
    expect(income().map((r) => [r.source, r.from_s, r.usd])).toEqual([['backfill', null, 1_000_000], ['backfill', null, 0], ['vault-yield', T0, 500_000], ['vault-yield', T0 + 600, 500_000]])
  })

  // otto/mamoru#518: the snapshot reads at a block fixed when it starts and stamps readAt when it ends. A deposit mined
  // before the read block and a withdrawal one block after it, both within the second of readAt (3 Dec): by time the
  // withdrawal looks inside the first sample and both intervals came out not counted.
  const blockCase = () => {
    const flows = [
      flow('deposit', 100_000_000n, 100n * E18, T0 - 3600, 1, 500),
      flow('deposit', 50_500_000n, 50n * E18, T0 + 599, 1, 1999),
      flow('withdraw', 50_500_000n, 50n * E18, T0 + 600, 1, 2001),
    ]
    const known = { flows, explained: { 'vault:gtUSDCp': (100n * E18).toString() } }
    return { flows, known }
  }

  test('otto/mamoru#518: a flow one block after the read block but before readAt is ordered by block: both intervals priced', async () => {
    const { known } = blockCase()
    await writeIncome(db, snap(T0, [{ shares: 100n * E18, value: 100_000_000n }], [{ safe: SAFE, days: [], vault: known }], '1000'), new Date(), resolve)
    await writeIncome(db, snap(T0 + 600, [{ shares: 150n * E18, value: 151_500_000n }], [{ safe: SAFE, days: [], vault: known }], '2000'), new Date(), resolve)
    await writeIncome(db, snap(T0 + 1200, [{ shares: 100n * E18, value: 102_000_000n }], [{ safe: SAFE, days: [], vault: known }], '3000'), new Date(), resolve)
    expect(income().map((r) => [r.source, r.from_s, r.usd])).toEqual([['backfill', null, 0], ['vault-yield', T0, 1_000_000], ['vault-yield', T0 + 600, 1_000_000]])
    expect(db.raw.query('SELECT block FROM yield_ledger_vault_samples ORDER BY t_s').all()).toEqual([{ block: 1000 }, { block: 2000 }, { block: 3000 }])
  })

  test('otto/mamoru#518: the repair pass orders by the stored sample blocks too', async () => {
    const { known } = blockCase()
    const unread = { flows: [], explained: null }
    await writeIncome(db, snap(T0, [{ shares: 100n * E18, value: 100_000_000n }], [{ safe: SAFE, days: [], vault: unread }], '1000'), new Date(), resolve)
    await writeIncome(db, snap(T0 + 600, [{ shares: 150n * E18, value: 151_500_000n }], [{ safe: SAFE, days: [], vault: unread }], '2000'), new Date(), resolve)
    expect(income().filter((r) => r.event_id.startsWith('vault:')).map((r) => r.usd)).toEqual([null])
    await writeIncome(db, snap(T0 + 1200, [{ shares: 100n * E18, value: 102_000_000n }], [{ safe: SAFE, days: [], vault: known }], '3000'), new Date(), resolve)
    expect(income().map((r) => [r.source, r.from_s, r.usd])).toEqual([['backfill', null, 0], ['backfill', null, 0], ['vault-yield', T0, 1_000_000], ['vault-yield', T0 + 600, 1_000_000]])
  })

  test('otto/mamoru#518: chain order is block then log index when blocks are known, time otherwise', () => {
    // Same second, the later block first in the list; a lower log index in a later block still sorts after.
    const a = flow('deposit', 1n, 1n, T0, 9, 2001)
    const b = flow('withdraw', 1n, 1n, T0, 1, 2002)
    const c = flow('deposit', 1n, 1n, T0 + 1, 5, 2000)
    expect([b, c, a].sort(chainOrder).map((f) => f.block)).toEqual([2000, 2001, 2002])
    const x = flow('deposit', 1n, 1n, T0 + 1, 1)
    const y = flow('deposit', 1n, 1n, T0, 7)
    expect([x, y].sort(chainOrder).map((f) => f.t)).toEqual([T0, T0 + 1])
  })

  test('otto/mamoru#518: without a sample block (rows written before the column) flows are ordered by time', () => {
    const { flows } = blockCase()
    // By time the withdrawal at readAt's second is inside the first interval, so its shares do not match: not counted.
    expect(vaultYield({ t: T0, shares: 100n * E18, value: 100_000_000n, explained: 100n * E18 }, { t: T0 + 600, shares: 150n * E18, value: 151_500_000n, explained: 100n * E18 }, flows)).toBeNull()
    expect(vaultYield({ t: T0, block: 1000, shares: 100n * E18, value: 100_000_000n, explained: 100n * E18 }, { t: T0 + 600, block: 2000, shares: 150n * E18, value: 151_500_000n, explained: 150n * E18 }, flows)).toBe(1_000_000n)
  })

  test('otto/mamoru#405: explained shares above the held ones count only the held ones', () => {
    // 100 explained by the flows, 50 held (a withdrawal lost with its receipt): yield on 50.
    expect(vaultYield({ t: T0, shares: 50n * E18, value: 50_000_000n, explained: 100n * E18 }, { t: T0 + 600, shares: 50n * E18, value: 51_000_000n, explained: 100n * E18 }, [])).toBe(1_000_000n)
  })

  test('otto/mamoru#405: a first sample holding fewer shares than the flows explain is not counted', () => {
    const dep = flow('deposit', 100_000_000n, 100n * E18, T0 - 3600)
    expect(firstVaultIncome(50n * E18, 55_000_000n, 100n * E18, [dep], { t: T0 })).toBeNull()
    expect(firstVaultIncome(0n, 0n, 100n * E18, [dep], { t: T0 })).toBeNull()
    expect(firstVaultIncome(100n * E18, 101_000_000n, 100n * E18, [dep], { t: T0 })).toBe(1_000_000n)
  })

  test('otto/mamoru#405: a long unread period is repaired REPAIR_PER_PULL rows per pull', async () => {
    const dep = flow('deposit', 100_000_000n, 100n * E18, T0 - 3600)
    const n = REPAIR_PER_PULL + 30
    for (let i = 0; i < n; i++) await writeIncome(db, snap(T0 + i * 600, [{ shares: 100n * E18, value: 101_000_000n + BigInt(i) * 1000n }], [{ safe: SAFE, days: [], vault: { flows: [], explained: null } }]), new Date(), resolve)
    const nulls = () => income().filter((r) => r.source !== 'backfill' || !r.event_id.startsWith('vault-pending')).filter((r) => r.usd === null).length
    expect(nulls()).toBe(n)
    const known = { flows: [dep], explained: { 'vault:gtUSDCp': (100n * E18).toString() } }
    await writeIncome(db, snap(T0 + n * 600, [{ shares: 100n * E18, value: 101_000_000n + BigInt(n) * 1000n }], [{ safe: SAFE, days: [], vault: known }]), new Date(), resolve)
    expect(nulls()).toBe(30)
    await writeIncome(db, snap(T0 + (n + 1) * 600, [{ shares: 100n * E18, value: 101_000_000n + BigInt(n + 1) * 1000n }], [{ safe: SAFE, days: [], vault: known }]), new Date(), resolve)
    expect(nulls()).toBe(0)
  })

  test('while a receipt is unread a not-counted row stands for vaults this pull cannot see, closed at 0 once flows are known', async () => {
    await writeIncome(db, snap(T0, [], [{ safe: SAFE, days: [], vault: { flows: [], explained: null } }]), new Date(), resolve)
    expect(income()).toEqual([{ event_id: `vault-pending:${CHAIN}:${KEY}`, source: 'backfill', t_s: T0, from_s: null, usd: null }])
    const flows = [flow('deposit', 100_000_000n, 100n * E18, T0 - 7200, 1), flow('withdraw', 101_000_000n, 100n * E18, T0 - 3600, 2)]
    await writeIncome(db, snap(T0 + 600, [], [{ safe: SAFE, days: [], vault: { flows, explained: { 'vault:gtUSDCp': '0' } } }]), new Date(), resolve)
    expect(income().map((r) => [r.event_id.split(':')[0], r.usd])).toEqual([['vault-backfill', 1_000_000], ['vault-pending', 0]])
    // A new unread period opens it again.
    await writeIncome(db, snap(T0 + 1200, [], [{ safe: SAFE, days: [], vault: { flows: [], explained: null } }]), new Date(), resolve)
    expect(income().find((r) => r.event_id.startsWith('vault-pending'))!.usd).toBeNull()
  })

  test('a vault wire marked incomplete (a receipt given up on) stores the sample as not explained: earned is partial', async () => {
    const flows = [flow('deposit', 100_000_000n, 100n * E18, T0 - 3600)]
    await writeIncome(db, snap(T0, [{ shares: 100n * E18, value: 101_000_000n }], [{ safe: SAFE, days: [], vault: { flows, explained: { 'vault:gtUSDCp': (100n * E18).toString() }, incomplete: true } }]), new Date(), resolve)
    expect(db.raw.query('SELECT explained FROM yield_ledger_vault_samples').get()).toEqual({ explained: 0 })
  })

  test('explained shares unknown at the first sample → the backfill is not counted (null)', async () => {
    await writeIncome(db, snap(T0, [{ shares: 100n * E18, value: 101_000_000n }], [{ safe: SAFE, days: [], vault: { flows: [], explained: null } }]), new Date(), resolve)
    expect(income()[0]).toMatchObject({ source: 'backfill', usd: null })
  })

  test('HRV-S22: a day known only as a total keeps every dollar as backfill, and drops to 0 once its events cover it', async () => {
    const day = '2026-11-01'
    const dayT = Date.parse(`${day}T00:00:00.000Z`) / 1000
    db.raw.exec(`INSERT INTO yield_ledger_account_receipts (day, chain_id, address, account_key, env, gas_paid_wei, collected_usdc, digest, updated_at) VALUES ('${day}', ${CHAIN}, '${SAFE}', '${KEY}', 'prod', '0', 100, 'x', 'x')`)
    await writeDayBackfill(db, CHAIN, 'now')
    expect(income()).toEqual([{ event_id: `backfill:${CHAIN}:${KEY}:${day}`, source: 'backfill', t_s: dayT, from_s: null, usd: 100 }])
    db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('0xbb:1', ${CHAIN}, '${KEY}', 'prod', 'harvest', ${dayT + 3600}, NULL, NULL, 'x')`)
    await writeDayBackfill(db, CHAIN, 'now')
    // An unpriced event that day: the backfill is left as it was, never recomputed short.
    expect(income().find((r) => r.source === 'backfill')!.usd).toBe(100)
    db.raw.exec(`UPDATE yield_ledger_income SET usd = 100 WHERE event_id = '0xbb:1'`)
    await writeDayBackfill(db, CHAIN, 'now')
    expect(income().find((r) => r.source === 'backfill')!.usd).toBe(0)
  })

  // otto/mamoru#577: the earlier sample was stored without its block (a Worker older than #518 wrote it) and the
  // account's deposit was mined 2 s before its time stamp, after the block it was read at. By time the deposit looks
  // inside that sample and the interval was never counted; the share balance places it.
  const PREV_VALUE = 439_040_000n // 392 shares at 1.12
  const NOW_VALUE = 440_199_300n // 393 shares at 1.1201: 393 × 0.0001 = 39,300 raw earned after the deposit
  const base = [flow('deposit', 439_040_000n, 392n * E18, T0 - 3600, 1, 500)]
  const dep = flow('deposit', 1_120_000n, E18, T0 - 2, 1, 1001)
  const at = (t: number, block: number | null, shares: bigint, value: bigint) => ({ t, block, shares: shares * E18, value })
  const known = (flows: VaultFlowWire[]) => ({ flows, explained: { 'vault:gtUSDCp': flows.reduce((n, f) => n + (f.kind === 'deposit' ? 1n : -1n) * BigInt(f.shares), 0n).toString() } })

  test('otto/mamoru#577: a block-less sample is placed by its shares, below the deposit it does not hold', () => {
    const flows = [...base, dep]
    expect(measureInterval(at(T0, null, 392n, PREV_VALUE), at(T0 + 600, 1300, 393n, NOW_VALUE), flows)).toBe(39_300n)
    // The time rule alone leaves it not counted.
    expect(vaultYield({ t: T0, shares: 392n * E18, value: PREV_VALUE, explained: 393n * E18 }, { t: T0 + 600, block: 1300, shares: 393n * E18, value: NOW_VALUE, explained: 393n * E18 }, flows)).toBeNull()
  })

  test('otto/mamoru#577: two samples with their blocks give exactly vaultYield', () => {
    const flows = [...base, dep]
    const p = at(T0, 999, 392n, PREV_VALUE)
    const n = at(T0 + 600, 1300, 393n, NOW_VALUE)
    expect(measureInterval(p, n, flows)).toBe(vaultYield({ ...p, explained: 392n * E18 }, { ...n, explained: 393n * E18 }, flows))
  })

  test('otto/mamoru#577: a deposit and its reverse near block-less samples, two amounts fit: not counted', () => {
    const flows = [...base, flow('deposit', 1_120_000n, E18, T0 - 5, 1, 1001), flow('withdraw', 1_120_050n, E18, T0 - 2, 1, 1002)]
    expect(measureInterval(at(T0, null, 392n, PREV_VALUE), at(T0 + 300, null, 392n, 439_079_200n), flows)).toBeNull()
    expect(measureInterval(at(T0, null, 392n, PREV_VALUE), at(T0 + 5, 1002, 392n, 439_079_200n), flows)).toBeNull()
  })

  test('otto/mamoru#577: the same gap between flows for both samples is one place, whatever their blocks', () => {
    const flows = [...base, flow('deposit', 1_120_000n, E18, T0 - 10, 1, 1001)]
    const end = 393n * 1_120_100n // 393 shares at 1.1201
    // Both block-less, both near the deposit: before it (392 explained) or after it (393) fit alike, so not counted.
    expect(measureInterval(at(T0, null, 393n, 440_160_000n), at(T0 + 300, null, 393n, end), flows)).toBeNull()
    // The earlier with a block after the deposit, the later block-less near it.
    expect(measureInterval(at(T0, 1005, 393n, 440_160_000n), at(T0 + 300, null, 393n, end), flows)).toBe(39_300n)
    // The earlier block-less, the later at the deposit's own block.
    expect(measureInterval(at(T0 - 1, null, 393n, 440_160_000n), at(T0 + 5, 1001, 393n, end), flows)).toBe(39_300n)
  })

  test('otto/mamoru#577: shares from outside the flows never pick a place (100 transferred in, 100 withdrawn)', () => {
    const flows = [flow('deposit', 224_000_000n, 200n * E18, T0 - 3600, 1, 500), flow('withdraw', 112_000_000n, 100n * E18, T0 - 10, 1, 1001)]
    // Before the withdrawal the flows explain 200 = the shares held; after it 100 of 200. Both fit: not counted.
    expect(measureInterval(at(T0, null, 200n, 224_000_000n), at(T0 + 300, null, 200n, 224_200_000n), flows)).toBeNull()
    // The earlier sample's block says it holds the withdrawal: 100 explained shares earned.
    expect(measureInterval(at(T0, 1005, 200n, 224_000_000n), at(T0 + 300, null, 200n, 224_200_000n), flows)).toBe(100_000n)
  })

  test('otto/mamoru#577: a flow with no block near a block-less sample cannot be placed: not counted', () => {
    const flows = [...base, flow('deposit', 1_120_000n, E18, T0 - 2, 1)]
    expect(measureInterval(at(T0, null, 392n, PREV_VALUE), at(T0 + 600, 1300, 393n, NOW_VALUE), flows)).toBeNull()
  })

  test('otto/mamoru#577: both samples block-less, each with a flow near it', () => {
    const flows = [...base, dep, flow('withdraw', 1_120_100n, E18, T0 + 598, 1, 1250)]
    // The later one read before the withdrawal: 393 shares, explained by the flows up to block 1249.
    expect(measureInterval(at(T0, null, 392n, PREV_VALUE), at(T0 + 600, null, 393n, NOW_VALUE), flows)).toBe(39_300n)
  })

  test('otto/mamoru#577: the pull and the repair pass both count the interval after a block-less sample', async () => {
    const vault = known([...base, dep])
    await writeIncome(db, snap(T0, [{ shares: 392n * E18, value: PREV_VALUE }], [{ safe: SAFE, days: [], vault }], '0'), new Date(), resolve)
    expect(db.raw.query('SELECT block FROM yield_ledger_vault_samples').get()).toEqual({ block: null })
    await writeIncome(db, snap(T0 + 600, [{ shares: 393n * E18, value: NOW_VALUE }], [{ safe: SAFE, days: [], vault }], '1300'), new Date(), resolve)
    expect(income().find((r) => r.source === 'vault-yield')).toMatchObject({ from_s: T0, usd: 39_300 })
    // The row left null by an older pull (as on 6 Dec) is priced by the next pull's repair pass.
    db.raw.exec(`UPDATE yield_ledger_income SET usd = NULL WHERE source = 'vault-yield'`)
    await writeIncome(db, snap(T0 + 1200, [{ shares: 393n * E18, value: NOW_VALUE }], [{ safe: SAFE, days: [], vault }], '1600'), new Date(), resolve)
    expect(income().filter((r) => r.source === 'vault-yield').map((r) => [r.from_s, r.usd])).toEqual([[T0, 39_300], [T0 + 600, 0]])
  })
})

describe('earned (spec 012 HRV-R9): income up to the snapshot plus accrued at it', () => {
  const tA = T0
  const row = (event_id: string, source: string, t_s: number, usd: number | null, from_s: number | null = null) => ({ event_id, source, t_s, from_s, usd })

  test('HRV-S09: two harvests the same day both count; total = income + accrued; a collect after t_a waits', () => {
    const v = earnedFrom([row('0x1:1', 'harvest', tA - 7200, 10), row('0x2:1', 'harvest', tA - 3600, 15), row('0x3:1', 'harvest', tA + 60, 99)], tA, 5n, false)
    expect(v.totalUsd).toBe('30')
    expect(v.last24hUsd).toBe('25')
    expect(v.status).toBe('complete')
  })

  test('HRV-S24: a 48 h vault interval with 4 USDC, window covering its last 24 h → 2 counted, 24 h figure partial', () => {
    const v = earnedFrom([row('vault:x', 'vault-yield', tA, 4_000_000, tA - 2 * 86_400)], tA, 0n, false)
    expect(v.totalUsd).toBe('4000000')
    expect(v.last24hUsd).toBe('2000000')
    expect(v.last24hNotCounted).toContain('vault-yield')
  })

  test('a day backfill of t_a\'s own day is left out of the total and named; an older one counts but never in 24 h', () => {
    const today = tA - (tA % 86_400)
    const v = earnedFrom([row('backfill:8453:k:today', 'backfill', today, 50), row('backfill:8453:k:old', 'backfill', today - 86_400, 70)], tA, 0n, false)
    expect(v.totalUsd).toBe('70')
    expect(v.notCounted).toEqual(['history'])
    expect(v.last24hUsd).toBe('0')
  })

  test('an unpriced fee or an unexplained vault makes the total partial, named, never 0 folded in silently', () => {
    expect(earnedFrom([row('0x1:1', 'harvest', tA - 10, null)], tA, 1n, false)).toMatchObject({ totalUsd: '1', status: 'partial', notCounted: ['fees'] })
    expect(earnedFrom([], tA, 1n, true)).toMatchObject({ status: 'partial', notCounted: ['vault-yield'] })
  })

  test('receipts holding more collected fees than the income rows (no pull since the migration) → partial, history', async () => {
    const db = memoryD1()
    db.raw.exec(
      `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at)
       VALUES (${CHAIN}, '${SAFE}', '${KEY}', 'prod', 1, '${new Date(tA * 1000).toISOString()}', 1, 0, 0, 0, 0, 0, '[]', 'x')`,
    )
    db.raw.exec(`INSERT INTO yield_ledger_account_receipts (day, chain_id, address, account_key, env, gas_paid_wei, collected_usdc, digest, updated_at) VALUES ('2026-11-01', ${CHAIN}, '${SAFE}', '${KEY}', 'prod', '0', 100000000, 'x', 'x')`)
    expect(await loadEarned(db, CHAIN, KEY)).toMatchObject({ totalUsd: '0', status: 'partial', notCounted: ['history'] })
  })

  test('a held vault whose last sample is well before the snapshot (a failed income write) → partial', async () => {
    const db = memoryD1()
    db.raw.exec(
      `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at)
       VALUES (${CHAIN}, '${SAFE}', '${KEY}', 'prod', 1, '${new Date(tA * 1000).toISOString()}', 1, 0, 0, 0, 0, 0, '[]', 'x')`,
    )
    db.raw.exec(`INSERT INTO yield_ledger_vault_samples (chain_id, account_key, vault, t_s, shares, value_usdc, explained_shares, explained) VALUES (${CHAIN}, '${KEY}', 'vault:gtUSDCp', ${tA - 3600}, '100', 100, '100', 1)`)
    expect(await loadEarned(db, CHAIN, KEY)).toMatchObject({ status: 'partial', notCounted: ['vault-yield'] })
  })

  test('loadEarned reads the cutoff from the latest snapshot and is null without one', async () => {
    const db = memoryD1()
    expect(await loadEarned(db, CHAIN, KEY)).toBeNull()
    db.raw.exec(
      `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at)
       VALUES (${CHAIN}, '${SAFE}', '${KEY}', 'prod', 1, '${new Date(tA * 1000).toISOString()}', 1, 0, 0, 3, 0, 3, '[]', 'x')`,
    )
    db.raw.exec(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES ('0x1:1', ${CHAIN}, '${KEY}', 'prod', 'harvest', ${tA - 10}, NULL, 7, 'x')`)
    expect(await loadEarned(db, CHAIN, KEY)).toMatchObject({ totalUsd: '10', status: 'complete' })
  })
})
