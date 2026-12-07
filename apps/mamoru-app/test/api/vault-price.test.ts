import { beforeEach, describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { agree, alertText, blockAtTime, confirmBlock, findSampleBlock, priceAt, relDiff, TOPIC, VaultSampleBlocks, vaultMeta, type ChainLog, type ChainReader, type MorphoHistory } from '../../src/api/vault-price.ts'
import { writeIncome, type VaultFlowWire } from '../../src/api/income-ledger.ts'
import type { SnapshotWire } from '../../src/api/yield-ledger.ts'

// ---- a synthetic Base: 2 s blocks up to SWITCH, then 0.2 s blocks (five share each second), like Base since its
// block time fell. Only blockTime and head are needed for blockAtTime.
const GENESIS_T = 1_686_789_347
const SWITCH = 1_000_000
const timeOf = (n: number) => (n <= SWITCH ? GENESIS_T + 2 * n : GENESIS_T + 2 * SWITCH + Math.floor((n - SWITCH) / 5))
const slowest = (t: number) => {
  // Brute force by definition: the highest block whose time is at or before t.
  let lo = 0
  let hi = HEAD
  while (lo < hi) {
    const m = Math.ceil((lo + hi) / 2)
    if (timeOf(m) <= t) lo = m
    else hi = m - 1
  }
  return lo
}
const HEAD = 3_000_000
const synthetic = (reads = { n: 0 }) => ({ head: async () => HEAD, blockTime: async (n: number) => (reads.n++, timeOf(n)) })

describe('blockAtTime (otto/mamoru#577)', () => {
  test('the highest block at or before t, in both block-time eras and at second boundaries shared by five blocks', async () => {
    for (const t of [GENESIS_T, GENESIS_T + 1, GENESIS_T + 2 * SWITCH - 1, GENESIS_T + 2 * SWITCH, GENESIS_T + 2 * SWITCH + 1, timeOf(2_500_000), timeOf(2_500_000) + 1, timeOf(HEAD) - 1]) {
      const reads = { n: 0 }
      expect(await blockAtTime(synthetic(reads), t)).toBe(slowest(t))
      expect(reads.n).toBeLessThanOrEqual(80)
    }
  })

  test('deterministic: the same answer whatever the head the search starts from', async () => {
    const t = timeOf(2_000_123)
    const a = await blockAtTime({ head: async () => HEAD, blockTime: async (n) => timeOf(n) }, t)
    const b = await blockAtTime({ head: async () => 2_100_000, blockTime: async (n) => timeOf(n) }, t)
    expect(a).toBe(b)
    expect(timeOf(a)).toBeLessThanOrEqual(t)
    expect(timeOf(a + 1)).toBeGreaterThan(t)
  })

  test('a time not before the head is refused (not settled), and one before genesis too', async () => {
    await expect(blockAtTime(synthetic(), timeOf(HEAD))).rejects.toThrow('not settled')
    await expect(blockAtTime(synthetic(), GENESIS_T - 1)).rejects.toThrow('before genesis')
  })
})

describe('agree: the cross-check (otto/mamoru#577)', () => {
  const E24 = 10n ** 24n
  const p = (assets: bigint) => ({ assets, shares: E24 })
  const primary = { source: 'rpc:a', price: p(1_123_017_760_679n), at: 1000 }

  test('every source within its tolerance and one independent: verified', () => {
    const r = agree(primary, [{ source: 'rpc:b', price: p(1_123_017_760_679n), at: 1000, independent: true }, { source: 'morpho:1165', price: { assets: 1_123_017_971_645_000_000n, shares: 10n ** 30n }, at: 1165, independent: true }], { price: { assets: 440_552_615n, shares: 392_293_545_631_705_692_309n }, dt: 120 })
    expect(r.status).toBe('verified')
    expect(r.sources.every((s) => s.ok)).toBe(true)
  })

  test('a source off by more than its tolerance: unverified, with the disagreeing source named (fail-closed)', () => {
    // 10 ppm off at the same block: no rounding or yield explains it.
    const r = agree(primary, [{ source: 'rpc:b', price: p(1_123_028_991_000n), at: 1000, independent: true }], null)
    expect(r.status).toBe('unverified')
    expect(r.reason).toBe('rpc:b disagree')
  })

  test('the stored sample off: unverified even when the sources agree', () => {
    const r = agree(primary, [{ source: 'rpc:b', price: p(1_123_017_760_679n), at: 1000, independent: true }], { price: { assets: 441_000_000n, shares: 392_293_545_631_705_692_309n }, dt: 120 })
    expect(r.status).toBe('unverified')
    expect(r.reason).toBe('sample disagree')
  })

  test('a zeroed or dust stored value cannot widen its own tolerance: unverified', () => {
    const shares = 392_293_545_631_705_692_309n
    for (const assets of [0n, 1n]) expect(agree(primary, [{ source: 'rpc:b', price: p(1_123_017_760_679n), at: 1000, independent: true }], { price: { assets, shares }, dt: 120 }).status).toBe('unverified')
    // Shares 0 with a value: wrong; shares 0 with value 0: a closed position, fine.
    expect(agree(primary, [{ source: 'rpc:b', price: p(1_123_017_760_679n), at: 1000, independent: true }], { price: { assets: 5n, shares: 0n }, dt: 120 }).status).toBe('unverified')
    expect(agree(primary, [{ source: 'rpc:b', price: p(1_123_017_760_679n), at: 1000, independent: true }], { price: { assets: 0n, shares: 0n }, dt: 120 }).status).toBe('verified')
  })

  test('a dust event agrees trivially but vouches for nothing; a reading from the first provider vouches for nothing', () => {
    const dust = { source: 'events:dust', price: { assets: 1n, shares: 890_000_000_000n }, at: 1000, independent: true }
    expect(agree(primary, [dust], null).status).toBe('insufficient')
    expect(agree(primary, [{ source: 'events:same', price: p(1_123_017_760_679n), at: 1000, independent: false }], null).status).toBe('insufficient')
  })

  test('only the first provider answered: insufficient, never verified on one source', () => {
    expect(agree(primary, [], null).status).toBe('insufficient')
    expect(agree(null, [], null).status).toBe('insufficient')
  })

  test('the yield allowance grows with time apart: 1 ppm is fine 15 min away, not at the same block', () => {
    const off = p(1_123_018_883_697n) // +1 ppm
    expect(relDiff(off, primary.price)).toBeGreaterThan(999_000n)
    expect(agree(primary, [{ source: 'events:x', price: off, at: 1000 + 900, independent: true }], null).status).toBe('verified')
    expect(agree(primary, [{ source: 'events:x', price: off, at: 1000, independent: true }], null).status).toBe('unverified')
  })
})

// ---- a synthetic account with the numbers of the 6 Dec 2026 gtUSDCp reading on Base (otto/mamoru#577).
// Sample 03:57:17 UTC (t 1796529437) has no block, 392.29e18 shares, value 440,552,615. The account's deposit of
// 942182783787285581 shares for 1,058,088 USDC was mined at block 66695299 (03:57:15), after the block that sample
// read. Sample 04:07:18 (t 1796530038) has block 66698272 and 393.24e18 shares. Prices as both providers answered at
// block 66695298: convertToAssets(1e24) = 1,123,017,760,679; Morpho's 04:00 point 1.123017971644649. The largest vault
// event within 15 min was 9,949,988,849 for 8,860.03e18 shares at block 66699690 (t 1796530313, 878 s later: outside
// the 5-minute window); NEAR is a synthetic event 60 s after the block at the same price.
const REAL = {
  vault: 'vault:gtUSDCp',
  safe: '0x5A7e000000000000000000000000000000000031',
  key: '5a7e0031-0000-4000-8000-000000000031',
  before: { t: 1796529437, shares: 392293545631705692309n, value: 440552615n },
  after: { t: 1796530038, block: 66698272, shares: 393235728415492977890n, value: 441611006n },
  deposit: { block: 66695299, t: 1796529435, assets: 1058088n, shares: 942182783787285581n },
  c2a: 1123017760679n,
  morpho: { t: 1796529600, perShare: 1.123017971644649 },
}
const D = REAL.deposit
type Ev = { block: number; assets: bigint; shares: bigint }
const FAR: Ev = { block: 66699690, assets: 9949988849n, shares: 8860036993962237473313n }
const NEAR: Ev = { block: D.block - 1 + 300, assets: 5615088803n, shares: 5000n * 10n ** 18n }
// Five blocks a second; block 66695298 and the deposit's block share 03:57:15 as on chain (FAR lands at 1796530313).
const realTime = (n: number) => D.t + Math.floor((n - D.block + 1) / 5)
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`
const BALANCE_OF = `0x70a08231${'0'.repeat(24)}${REAL.safe.slice(2).toLowerCase()}`

type Opts = { c2a?: bigint; events?: Ev[]; balance?: (block: number) => bigint; hash?: (block: number) => string; logRanges?: number[] }
function realChain(label: string, opts: Opts = {}): ChainReader {
  return {
    label,
    head: async () => D.block + 2_000_000,
    blockTime: async (n) => realTime(n),
    blockHash: async (n) => (opts.hash ?? ((b: number) => `0x${b.toString(16)}`))(n),
    call: async (_to, data, block) => {
      if (data.toLowerCase() === BALANCE_OF) return word(opts.balance ? opts.balance(block) : block >= D.block ? REAL.after.shares : REAL.before.shares)
      if (data.startsWith('0x07a2d13a')) return word(opts.c2a ?? REAL.c2a)
      throw new Error('unexpected call')
    },
    logs: async (_a, topics, from, to): Promise<ChainLog[]> => {
      expect(topics).toEqual([TOPIC.deposit, TOPIC.withdraw])
      opts.logRanges?.push(to - from + 1)
      return (opts.events ?? [FAR, NEAR]).filter((e) => e.block >= from && e.block <= to).map((e) => ({ topics: [TOPIC.deposit], data: `${word(e.assets)}${word(e.shares).slice(2)}`, blockNumber: e.block }))
    },
  }
}
const realMorpho: MorphoHistory = async () => [REAL.morpho]
const depositFlow: VaultFlowWire = { vault: REAL.vault, kind: 'deposit', assets: D.assets.toString(), shares: D.shares.toString(), logIndex: 3, id: '0xdep:3', t: D.t, block: D.block }
// The account's earlier deposits, as one flow: they explain the 392.29e18 shares held before 03:57:15.
const earlier: VaultFlowWire = { vault: REAL.vault, kind: 'deposit', assets: '440000000', shares: REAL.before.shares.toString(), logIndex: 1, id: '0xold:1', t: 1796400000, block: 66000000 }
const meta = vaultMeta(8453, REAL.vault)!
const stored = { value: REAL.before.value, shares: REAL.before.shares }

describe('the 6 Dec reading, synthetic account (otto/mamoru#577)', () => {
  test('its block is the one just below the deposit, proven by the Safe’s shares there', async () => {
    const found = await findSampleBlock(realChain('alchemy.com'), meta.address, REAL.safe, REAL.before, [depositFlow])
    expect(found).toEqual({ block: D.block - 1, blockT: D.t, method: 'block-before-flow' })
  })

  test('a deposit and its reverse in the read window put the shares back: ambiguous, no block', async () => {
    const back = { ...depositFlow, kind: 'withdraw' as const, id: '0xwd:1', block: D.block + 10, t: D.t + 2 }
    const balance = (b: number) => (b >= D.block && b < D.block + 10 ? REAL.after.shares : REAL.before.shares)
    const found = await findSampleBlock(realChain('alchemy.com', { balance }), meta.address, REAL.safe, { t: D.t + 4, shares: REAL.before.shares }, [depositFlow, back])
    expect(found.block).toBeNull()
    expect('reason' in found && found.reason).toContain('ambiguous')
  })

  test('an empty eth_call answer (no code at that block) is an error, never a zero balance', async () => {
    const empty = { ...realChain('alchemy.com'), call: async () => '0x' }
    await expect(findSampleBlock(empty, meta.address, REAL.safe, { t: REAL.before.t, shares: 0n }, [])).rejects.toThrow('not a uint256 word')
  })

  test('a second provider confirms the block by hash, balance and boundary; another fork is caught', async () => {
    const found = { block: D.block - 1, blockT: D.t, method: 'block-before-flow' as const }
    expect(await confirmBlock(realChain('quiknode.pro'), realChain('alchemy.com'), meta.address, REAL.safe, REAL.before, found)).toBeNull()
    expect(await confirmBlock(realChain('quiknode.pro', { hash: (b) => `0xf${b}` }), realChain('alchemy.com'), meta.address, REAL.safe, REAL.before, found)).toContain('another block')
    expect(await confirmBlock(realChain('quiknode.pro', { balance: () => REAL.before.shares }), realChain('alchemy.com'), meta.address, REAL.safe, REAL.before, found)).toContain('no flow after')
  })

  test('both providers, the near vault event, Morpho and the stored value agree: verified; the event 878 s away is left out', async () => {
    const ranges: number[] = []
    const r = await priceAt([realChain('alchemy.com'), realChain('quiknode.pro', { logRanges: ranges })], 8453, meta, D.block - 1, D.t, stored, realMorpho)
    expect(r.status).toBe('verified')
    expect(r.sources.map((s) => [s.source, s.ok, s.independent])).toEqual([
      ['rpc:alchemy.com', true, false],
      ['rpc:quiknode.pro', true, true],
      [`events:${NEAR.block}@quiknode.pro`, true, true],
      [`morpho:${REAL.morpho.t}`, true, true],
      ['sample', true, false],
    ])
    expect(r.missing).toEqual([])
    expect(Math.max(...ranges)).toBeLessThanOrEqual(1000)
  })

  test('a second provider that disagrees, or answers a zero: unverified (fail-closed)', async () => {
    const off = await priceAt([realChain('alchemy.com'), realChain('quiknode.pro', { c2a: (REAL.c2a * 100_002n) / 100_000n })], 8453, meta, D.block - 1, D.t, stored, realMorpho)
    expect(off.status).toBe('unverified')
    expect(off.reason).toBe('rpc:quiknode.pro disagree')
    const zero = await priceAt([realChain('alchemy.com'), realChain('quiknode.pro'), realChain('drpc.org', { c2a: 0n })], 8453, meta, D.block - 1, D.t, stored, realMorpho)
    expect(zero.status).toBe('unverified')
    expect(zero.reason).toBe('rpc:drpc.org disagree')
  })

  test('two keys of one company are not independent: with no event and no Morpho, insufficient', async () => {
    const r = await priceAt([realChain('alchemy.com', { events: [] }), realChain('alchemy.com', { events: [] })], 8453, meta, D.block - 1, D.t, stored, async () => [])
    expect(r.status).toBe('insufficient')
    expect(r.missing).toEqual(['morpho'])
  })
})

describe('the repair pass prices a block-less sample through the resolver (otto/mamoru#577)', () => {
  let db: ReturnType<typeof memoryD1>
  const resolve = async () => ({ accountKey: REAL.key, env: 'beta' as const })
  const rowId = `vault:8453:${REAL.key}:${REAL.vault}:${REAL.after.t}`
  const NEXT_T = 1796530639
  const snap = (): SnapshotWire => ({
    chainId: 8453,
    block: '66701280',
    readAt: new Date(NEXT_T * 1000).toISOString(),
    pools: {},
    calls: 0,
    lastError: null,
    receipts: [{ safe: REAL.safe, days: [], vault: { flows: [earlier, depositFlow], explained: { [REAL.vault]: REAL.after.shares.toString() } } }],
    safes: [{ accountKey: REAL.key.slice(0, 8), safe: REAL.safe, active: true, armed: true, deployed: true, eth: '0', tokens: {}, positions: [], idleUsdc: '0', lpUsdc: '0', feesUsdc: '0', owedUsdc: '0', totalUsdc: '0', vaults: [{ name: REAL.vault, shares: REAL.after.shares.toString(), valueUsdc: '441611308' }] }],
  })
  // D1 as it stood on 7 Dec for that reading: the two samples and the row left not counted.
  beforeEach(() => {
    db = memoryD1()
    const ins = db.raw.query('INSERT INTO yield_ledger_vault_samples (chain_id, account_key, vault, t_s, block, shares, value_usdc, explained_shares, explained) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)')
    ins.run(8453, REAL.key, REAL.vault, REAL.before.t, null, REAL.before.shares.toString(), Number(REAL.before.value), null)
    ins.run(8453, REAL.key, REAL.vault, REAL.after.t, REAL.after.block, REAL.after.shares.toString(), Number(REAL.after.value), REAL.after.shares.toString())
    db.raw.query("INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, ?, 'beta', 'vault-yield', ?, ?, NULL, '2026-12-06T04:10:15.187Z')").run(rowId, REAL.key, REAL.after.t, REAL.before.t)
  })
  const row = (id = rowId) => db.raw.query('SELECT usd FROM yield_ledger_income WHERE event_id = ?').get(id) as { usd: number | null }
  const ref = () => db.raw.query('SELECT block, method, status, price_assets, price_shares, sources_json, alerted_at FROM yield_ledger_vault_price_refs').all() as { block: number | null; method: string | null; status: string; price_assets: string; price_shares: string; sources_json: string; alerted_at: string | null }[]
  const two = () => [realChain('alchemy.com'), realChain('quiknode.pro')]
  const blocks = (chains: ChainReader[], alerts: string[] = [], morpho: MorphoHistory = realMorpho, ok = true) => new VaultSampleBlocks(8453, chains, async (t) => (alerts.push(t), ok), morpho)
  const putRef = (status: string, resolvedAt: string, alertedAt: string | null, block: number | null = null) =>
    db.raw
      .query("INSERT INTO yield_ledger_vault_price_refs (chain_id, account_key, vault, t_s, block, method, status, sources_json, resolved_at, alerted_at) VALUES (8453, ?, ?, ?, ?, NULL, ?, '{}', ?, ?)")
      .run(REAL.key, REAL.vault, REAL.before.t, block, status, resolvedAt, alertedAt)

  test('without the resolver the row stays not counted (the 7 Dec state)', async () => {
    await writeIncome(db, snap(), new Date(), resolve)
    expect(row().usd).toBeNull()
  })

  test('with it: the row is priced at 393 (0.000393 USDC over 10 min on 441 USDC), and where the price came from is stored', async () => {
    const alerts: string[] = []
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), resolve, blocks(two(), alerts))
    expect(row().usd).toBe(393)
    expect(alerts).toEqual([])
    const [r] = ref()
    expect(r).toMatchObject({ block: D.block - 1, method: 'block-before-flow', status: 'verified', price_assets: REAL.c2a.toString(), price_shares: (10n ** 24n).toString() })
    const src = JSON.parse(r!.sources_json) as { readings: { source: string }[]; missing: string[] }
    expect(src.readings.map((s) => s.source)).toEqual(['rpc:alchemy.com', 'rpc:quiknode.pro', `events:${NEAR.block}@quiknode.pro`, `morpho:${REAL.morpho.t}`, 'sample'])
    expect(src.missing).toEqual([])
  })

  test('sources that disagree: stored unverified, one alert over two pulls, the row stays not counted', async () => {
    const alerts: string[] = []
    const bad = () => [realChain('alchemy.com'), realChain('quiknode.pro', { events: [{ ...NEAR, assets: 5_625_000_000n }] })]
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), resolve, blocks(bad(), alerts))
    await writeIncome(db, snap(), new Date('2026-12-08T00:10:00Z'), resolve, blocks(bad(), alerts))
    expect(row().usd).toBeNull()
    expect(ref().map((r) => r.status)).toEqual(['unverified'])
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain(`events:${NEAR.block}@quiknode.pro`)
    expect(alerts[0]).toContain('(disagrees)')
  })

  test('an alert not delivered is sent again on a later pull, then never more', async () => {
    const alerts: string[] = []
    const bad = () => [realChain('alchemy.com'), realChain('quiknode.pro', { c2a: 0n })]
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), resolve, blocks(bad(), alerts, realMorpho, false))
    expect(ref()[0]!.alerted_at).toBeNull()
    await writeIncome(db, snap(), new Date('2026-12-08T00:10:00Z'), resolve, blocks(bad(), alerts))
    expect(ref()[0]!.alerted_at).not.toBeNull()
    await writeIncome(db, snap(), new Date('2026-12-08T00:20:00Z'), resolve, blocks(bad(), alerts))
    expect(alerts).toHaveLength(2)
  })

  test('one company of providers: the block has no second word, stored insufficient, asked again only after 6 h', async () => {
    let asked = 0
    const counting = { ...realChain('alchemy.com'), head: async () => (asked++, D.block + 2_000_000) }
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), resolve, blocks([realChain('alchemy.com'), realChain('alchemy.com')]))
    expect(row().usd).toBeNull()
    expect(ref().map((r) => r.status)).toEqual(['insufficient'])
    await writeIncome(db, snap(), new Date('2026-12-08T05:00:00Z'), resolve, blocks([counting, realChain('quiknode.pro')]))
    expect(asked).toBe(0)
    await writeIncome(db, snap(), new Date('2026-12-08T06:30:00Z'), resolve, blocks(two()))
    expect(row().usd).toBe(393)
    expect(ref().map((r) => r.status)).toEqual(['verified'])
  })

  test('providers that do not answer: insufficient, the run budget is not spent on it again for 6 h', async () => {
    const down: ChainReader = { ...realChain('alchemy.com'), head: async () => Promise.reject(new Error('down')) }
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), resolve, blocks([down, { ...down, label: 'quiknode.pro' }]))
    expect(ref().map((r) => r.status)).toEqual(['insufficient'])
    expect(row().usd).toBeNull()
  })

  test('a spent wall-time budget reads nothing', async () => {
    let asked = 0
    const counting = { ...realChain('alchemy.com'), head: async () => (asked++, D.block + 2_000_000) }
    await writeIncome(db, snap(), new Date(), resolve, new VaultSampleBlocks(8453, [counting, realChain('quiknode.pro')], async () => true, realMorpho, -1))
    expect(asked).toBe(0)
    expect(row().usd).toBeNull()
  })

  test('another run stored unverified less than a day ago: this run does not price the row, and does not alert again', async () => {
    putRef('unverified', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z')
    const alerts: string[] = []
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:01Z'), resolve, blocks(two(), alerts))
    expect(row().usd).toBeNull()
    expect(alerts).toEqual([])
  })

  test('a run that reads agreement while D1 holds a fresh disagreement it had not loaded: not priced, the two runs disagree is said', async () => {
    putRef('unverified', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z')
    const alerts: string[] = []
    const b = blocks(two(), alerts)
    const block = await b.blockFor(db, new Map(), { chainId: 8453, accountKey: REAL.key, vault: REAL.vault, t: REAL.before.t }, REAL.safe, stored, [earlier, depositFlow], '2026-12-08T00:00:01Z')
    expect(block).toBeNull()
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('the two runs disagree')
  })

  test('a run that reads a disagreement replaces another run’s verified reading and alerts', async () => {
    putRef('verified', '2026-12-08T00:00:00Z', null, D.block - 1)
    const alerts: string[] = []
    const b = blocks([realChain('alchemy.com'), realChain('quiknode.pro', { c2a: 0n })], alerts)
    const block = await b.blockFor(db, new Map(), { chainId: 8453, accountKey: REAL.key, vault: REAL.vault, t: REAL.before.t }, REAL.safe, stored, [earlier, depositFlow], '2026-12-08T00:00:01Z')
    expect(block).toBeNull()
    expect(ref().map((r) => r.status)).toEqual(['unverified'])
    expect(alerts).toHaveLength(1)
  })

  test('a disagreement rechecked after a day by a run that cannot decide stays unverified and is not used', async () => {
    putRef('unverified', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z')
    // One company of providers: the recheck ends insufficient.
    await writeIncome(db, snap(), new Date('2026-12-09T00:10:00Z'), resolve, blocks([realChain('alchemy.com'), realChain('alchemy.com')]))
    expect(ref().map((r) => r.status)).toEqual(['unverified'])
    expect(row().usd).toBeNull()
    expect((db.raw.query('SELECT resolved_at FROM yield_ledger_vault_price_refs').get() as { resolved_at: string }).resolved_at).toBe('2026-12-09T00:10:00.000Z')
    // Even an insufficient upsert straight to D1 cannot clear it.
    const b = blocks([realChain('alchemy.com'), realChain('alchemy.com')])
    expect(await b.blockFor(db, new Map(), { chainId: 8453, accountKey: REAL.key, vault: REAL.vault, t: REAL.before.t }, REAL.safe, stored, [earlier, depositFlow], '2026-12-11T00:00:00Z')).toBeNull()
    expect(ref().map((r) => r.status)).toEqual(['unverified'])
    // A verified recheck a day later does replace it.
    await writeIncome(db, snap(), new Date('2026-12-11T00:10:00Z'), resolve, blocks(two()))
    expect(ref().map((r) => r.status)).toEqual(['verified'])
    expect(row().usd).toBe(393)
  })

  test('a resolver for another chain is never asked about this one', async () => {
    let asked = 0
    const chain = { ...realChain('alchemy.com'), head: async () => (asked++, 0) }
    await writeIncome(db, snap(), new Date(), resolve, new VaultSampleBlocks(143, [chain], async () => true, realMorpho))
    expect(asked).toBe(0)
    expect(row().usd).toBeNull()
  })

  test('the alert names the sample, the block, every source and what did not answer', () => {
    const text = alertText({ chainId: 8453, accountKey: REAL.key, vault: REAL.vault, t: REAL.before.t }, { block: null, method: null, check: { status: 'unverified', price: null, sources: [], missing: ['morpho'], reason: 'no block in the read window holds the sample shares' } })
    expect(text).toContain('vault:gtUSDCp of account 5a7e0031 at 2026-12-06T03:57:17.000Z')
    expect(text).toContain('No block: no block in the read window holds the sample shares.')
    expect(text).toContain('did not answer: morpho')
  })
})

describe('a sample on record as disagreeing is never used by time either (otto/mamoru#577)', () => {
  // Two block-less samples with no flow between them: measurable by time. A disagreement on record for the first one
  // keeps the interval not counted.
  const T1 = 1796520000
  const T2 = 1796520600
  const id = `vault:8453:${REAL.key}:${REAL.vault}:${T2}`
  const setup = () => {
    const db = memoryD1()
    const ins = db.raw.query('INSERT INTO yield_ledger_vault_samples (chain_id, account_key, vault, t_s, block, shares, value_usdc, explained_shares, explained) VALUES (8453, ?, ?, ?, NULL, ?, ?, NULL, 0)')
    ins.run(REAL.key, REAL.vault, T1, REAL.before.shares.toString(), 440552000)
    ins.run(REAL.key, REAL.vault, T2, REAL.before.shares.toString(), 440552300)
    db.raw.query("INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, ?, 'beta', 'vault-yield', ?, ?, NULL, 'x')").run(id, REAL.key, T2, T1)
    return db
  }
  const snap = (): SnapshotWire => ({
    chainId: 8453, block: '66701280', readAt: new Date(1796530639 * 1000).toISOString(), pools: {}, calls: 0, lastError: null,
    receipts: [{ safe: REAL.safe, days: [], vault: { flows: [earlier], explained: { [REAL.vault]: REAL.before.shares.toString() } } }],
    safes: [{ accountKey: REAL.key.slice(0, 8), safe: REAL.safe, active: true, armed: true, deployed: true, eth: '0', tokens: {}, positions: [], idleUsdc: '0', lpUsdc: '0', feesUsdc: '0', owedUsdc: '0', totalUsdc: '0', vaults: [{ name: REAL.vault, shares: REAL.before.shares.toString(), valueUsdc: '440553000' }] }],
  })
  const never = new VaultSampleBlocks(8453, [{ ...realChain('alchemy.com'), head: async () => Promise.reject(new Error('not asked')) }], async () => true, realMorpho)
  const usd = (db: ReturnType<typeof memoryD1>) => (db.raw.query('SELECT usd FROM yield_ledger_income WHERE event_id = ?').get(id) as { usd: number | null }).usd

  test('without a reference the interval is measured by time', async () => {
    const db = setup()
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), async () => ({ accountKey: REAL.key, env: 'beta' as const }), never)
    expect(usd(db)).not.toBeNull()
  })

  test('with an unverified reference for its first sample it stays not counted', async () => {
    const db = setup()
    db.raw.query("INSERT INTO yield_ledger_vault_price_refs (chain_id, account_key, vault, t_s, block, method, status, sources_json, resolved_at, alerted_at) VALUES (8453, ?, ?, ?, NULL, NULL, 'unverified', '{}', '2026-12-08T00:00:00Z', '2026-12-08T00:00:00Z')").run(REAL.key, REAL.vault, T1)
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:01Z'), async () => ({ accountKey: REAL.key, env: 'beta' as const }), never)
    expect(usd(db)).toBeNull()
  })
})
