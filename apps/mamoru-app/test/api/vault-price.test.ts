import { beforeEach, describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { agree, alertText, blockAtTime, findSampleBlock, priceAt, relDiff, TOPIC, VaultSampleBlocks, vaultMeta, type ChainLog, type ChainReader, type MorphoHistory } from '../../src/api/vault-price.ts'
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

// ---- the real 6 Dec 2026 reading of beta account 5a7e0031, gtUSDCp on Base, read from D1 and the chain on 7 Dec.
// Sample 03:57:17 UTC (t 1796529437) has no block, 392.29e18 shares, value 440,552,615. The account's deposit of
// 942182783787285581 shares for 1,058,088 USDC was mined at block 66695299 (03:57:15), after the block that sample
// read. Sample 04:07:18 (t 1796530038) has block 66698272 and 393.24e18 shares. Prices as both providers answered at
// block 66695298: convertToAssets(1e24) = 1,123,017,760,679; Morpho's 04:00 point 1.123017971644649; the largest vault
// event within 15 min: 9,949,988,849 for 8,860.036993962237473313 shares at block 66699690 (t 1796530313).
const REAL = {
  vault: 'vault:gtUSDCp',
  safe: '0x5A7e000000000000000000000000000000000031',
  key: '5a7e0031-0000-4000-8000-000000000031',
  before: { t: 1796529437, shares: 392293545631705692309n, value: 440552615n },
  after: { t: 1796530038, block: 66698272, shares: 393235728415492977890n, value: 441611006n },
  deposit: { block: 66695299, t: 1796529435, assets: 1058088n, shares: 942182783787285581n },
  c2a: 1123017760679n,
  event: { block: 66699690, t: 1796530313, assets: 9949988849n, shares: 8860036993962237473313n },
  morpho: { t: 1796529600, perShare: 1.123017971644649 },
}
const D = REAL.deposit
// Five blocks a second; block 66695298 and the deposit's block share 03:57:15 as on chain.
const realTime = (n: number) => D.t + Math.floor((n - D.block + 1) / 5)
const word = (n: bigint) => `0x${n.toString(16).padStart(64, '0')}`
const BALANCE_OF = `0x70a08231${'0'.repeat(24)}${REAL.safe.slice(2).toLowerCase()}`

function realChain(label: string, opts: { c2a?: bigint; eventPrice?: { assets: bigint; shares: bigint } } = {}): ChainReader & { calls: string[] } {
  const calls: string[] = []
  return {
    label,
    calls,
    head: async () => D.block + 2_000_000,
    blockTime: async (n) => realTime(n),
    call: async (_to, data, block) => {
      calls.push(data.slice(0, 10))
      if (data.toLowerCase() === BALANCE_OF) return word(block >= D.block ? REAL.after.shares : REAL.before.shares)
      if (data.startsWith('0x07a2d13a')) return word(opts.c2a ?? REAL.c2a)
      throw new Error('unexpected call')
    },
    logs: async (_a, topics, from, to): Promise<ChainLog[]> => {
      const e = opts.eventPrice ?? REAL.event
      expect(topics).toEqual([TOPIC.deposit, TOPIC.withdraw])
      return REAL.event.block >= from && REAL.event.block <= to ? [{ topics: [TOPIC.deposit], data: `${word(e.assets)}${word(e.shares).slice(2)}`, blockNumber: REAL.event.block }] : []
    },
  }
}
const realMorpho: MorphoHistory = async () => [REAL.morpho]
const depositFlow: VaultFlowWire = { vault: REAL.vault, kind: 'deposit', assets: D.assets.toString(), shares: D.shares.toString(), logIndex: 3, id: '0xdep:3', t: D.t, block: D.block }
// The account's earlier deposits, as one flow: they explain the 392.29e18 shares held before 03:57:15.
const earlier: VaultFlowWire = { vault: REAL.vault, kind: 'deposit', assets: '440000000', shares: REAL.before.shares.toString(), logIndex: 1, id: '0xold:1', t: 1796400000, block: 66000000 }

describe('the real 6 Dec reading (otto/mamoru#577)', () => {
  test('its block is the one just below the deposit, proven by the Safe’s shares there', async () => {
    const found = await findSampleBlock(realChain('alchemy.com'), vaultMeta(8453, REAL.vault)!.address, REAL.safe, REAL.before, [depositFlow])
    expect(found).toEqual({ block: D.block - 1, blockT: D.t, method: 'block-before-flow' })
  })

  test('an empty eth_call answer (no code at that block) is an error, never a zero balance', async () => {
    const empty = { ...realChain('alchemy.com'), call: async () => '0x' }
    await expect(findSampleBlock(empty, vaultMeta(8453, REAL.vault)!.address, REAL.safe, { t: REAL.before.t, shares: 0n }, [])).rejects.toThrow('not a uint256 word')
  })

  test('both providers, the vault event, Morpho and the stored value agree: verified', async () => {
    const meta = vaultMeta(8453, REAL.vault)!
    const r = await priceAt([realChain('alchemy.com'), realChain('quiknode.pro')], 8453, meta, D.block - 1, D.t, { value: REAL.before.value, shares: REAL.before.shares }, realMorpho)
    expect(r.status).toBe('verified')
    expect(r.sources.map((s) => [s.source, s.ok])).toEqual([
      ['rpc:alchemy.com', true],
      ['rpc:quiknode.pro', true],
      [`events:${REAL.event.block}@quiknode.pro`, true],
      [`morpho:${REAL.morpho.t}`, true],
      ['sample', true],
    ])
  })

  test('a second provider that disagrees: unverified (fail-closed)', async () => {
    const meta = vaultMeta(8453, REAL.vault)!
    const r = await priceAt([realChain('alchemy.com'), realChain('quiknode.pro', { c2a: (REAL.c2a * 100_002n) / 100_000n })], 8453, meta, D.block - 1, D.t, { value: REAL.before.value, shares: REAL.before.shares }, realMorpho)
    expect(r.status).toBe('unverified')
    expect(r.reason).toBe('rpc:quiknode.pro disagree')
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
  // D1 as production had it on 7 Dec: the two samples and the row left not counted.
  beforeEach(() => {
    db = memoryD1()
    const ins = db.raw.query('INSERT INTO yield_ledger_vault_samples (chain_id, account_key, vault, t_s, block, shares, value_usdc, explained_shares, explained) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)')
    ins.run(8453, REAL.key, REAL.vault, REAL.before.t, null, REAL.before.shares.toString(), Number(REAL.before.value), null)
    ins.run(8453, REAL.key, REAL.vault, REAL.after.t, REAL.after.block, REAL.after.shares.toString(), Number(REAL.after.value), REAL.after.shares.toString())
    db.raw.query("INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, ?, 'beta', 'vault-yield', ?, ?, NULL, '2026-12-06T04:10:15.187Z')").run(rowId, REAL.key, REAL.after.t, REAL.before.t)
  })
  const row = () => db.raw.query('SELECT usd FROM yield_ledger_income WHERE event_id = ?').get(rowId) as { usd: number | null }
  const ref = () => db.raw.query('SELECT block, method, status, price_assets, price_shares, sources_json FROM yield_ledger_vault_price_refs').all() as { block: number | null; method: string | null; status: string; price_assets: string; price_shares: string; sources_json: string }[]

  test('without the resolver the row stays not counted (the 7 Dec state)', async () => {
    await writeIncome(db, snap(), new Date(), resolve)
    expect(row().usd).toBeNull()
  })

  test('with it: the row is priced at 393 (0.000393 USDC over 10 min on 441 USDC), and where the price came from is stored', async () => {
    const alerts: string[] = []
    const blocks = new VaultSampleBlocks(8453, [realChain('alchemy.com'), realChain('quiknode.pro')], async (t) => void alerts.push(t), realMorpho)
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), resolve, blocks)
    expect(row().usd).toBe(393)
    expect(alerts).toEqual([])
    const [r] = ref()
    expect(r).toMatchObject({ block: D.block - 1, method: 'block-before-flow', status: 'verified', price_assets: REAL.c2a.toString(), price_shares: (10n ** 24n).toString() })
    expect((JSON.parse(r!.sources_json) as { source: string }[]).map((s) => s.source)).toEqual(['rpc:alchemy.com', 'rpc:quiknode.pro', `events:${REAL.event.block}@quiknode.pro`, `morpho:${REAL.morpho.t}`, 'sample'])
  })

  test('sources that disagree: the reference is stored unverified, one alert goes out, the row stays not counted', async () => {
    const alerts: string[] = []
    const chain = realChain('alchemy.com', { eventPrice: { assets: 9_960_000_000n, shares: REAL.event.shares } })
    const blocks = () => new VaultSampleBlocks(8453, [chain], async (t) => void alerts.push(t), async () => [])
    await writeIncome(db, snap(), new Date(), resolve, blocks())
    await writeIncome(db, snap(), new Date(), resolve, blocks())
    expect(row().usd).toBeNull()
    expect(ref().map((r) => r.status)).toEqual(['unverified'])
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain(`events:${REAL.event.block}`)
    expect(alerts[0]).toContain('(disagrees)')
  })

  test('no independent source answers: stored as insufficient, nothing priced, asked again only after 6 h', async () => {
    const chain = realChain('alchemy.com')
    const silent = { ...chain, logs: async () => Promise.reject(new Error('down')) }
    let asked = 0
    const counting = { ...realChain('alchemy.com'), head: async () => (asked++, D.block + 2_000_000) }
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:00Z'), resolve, new VaultSampleBlocks(8453, [silent], async () => {}, async () => []))
    expect(row().usd).toBeNull()
    expect(ref().map((r) => r.status)).toEqual(['insufficient'])
    await writeIncome(db, snap(), new Date('2026-12-08T05:00:00Z'), resolve, new VaultSampleBlocks(8453, [counting, realChain('quiknode.pro')], async () => {}, realMorpho))
    expect(asked).toBe(0)
    expect(row().usd).toBeNull()
    await writeIncome(db, snap(), new Date('2026-12-08T06:30:00Z'), resolve, new VaultSampleBlocks(8453, [realChain('alchemy.com'), realChain('quiknode.pro')], async () => {}, realMorpho))
    expect(row().usd).toBe(393)
    expect(ref().map((r) => r.status)).toEqual(['verified'])
  })

  test('another Worker stored unverified first: this run does not price the row even if its own reading agreed', async () => {
    db.raw
      .query("INSERT INTO yield_ledger_vault_price_refs (chain_id, account_key, vault, t_s, block, method, status, sources_json, resolved_at) VALUES (8453, ?, ?, ?, NULL, NULL, 'unverified', '[]', '2026-12-08T00:00:00Z')")
      .run(REAL.key, REAL.vault, REAL.before.t)
    const alerts: string[] = []
    await writeIncome(db, snap(), new Date('2026-12-08T00:00:01Z'), resolve, new VaultSampleBlocks(8453, [realChain('alchemy.com'), realChain('quiknode.pro')], async (t) => void alerts.push(t), realMorpho))
    expect(row().usd).toBeNull()
    expect(alerts).toEqual([])
  })

  test('a resolver for another chain is never asked about this one', async () => {
    let asked = 0
    const chain = { ...realChain('alchemy.com'), head: async () => (asked++, 0) }
    await writeIncome(db, snap(), new Date(), resolve, new VaultSampleBlocks(143, [chain], async () => {}, realMorpho))
    expect(asked).toBe(0)
    expect(row().usd).toBeNull()
  })

  test('the alert names the sample, the block and every source', () => {
    const text = alertText({ chainId: 8453, accountKey: REAL.key, vault: REAL.vault, t: REAL.before.t }, { block: null, reason: 'no block in the read window holds the sample shares' }, { status: 'unverified', price: null, sources: [] })
    expect(text).toContain('vault:gtUSDCp of 5a7e0031 at 2026-12-06T03:57:17.000Z')
    expect(text).toContain('No block: no block in the read window holds the sample shares.')
  })
})
