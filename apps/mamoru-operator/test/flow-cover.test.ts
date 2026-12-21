import { describe, expect, test } from 'bun:test'
import type { Address, Hex } from 'viem'
import { baseRegistry } from '@mamoru/registry'
import { secondsToBlocks } from '@mamoru/domain'
import type { AccountState, StoredOp } from '../src/state.ts'
import { DEPOSITS_KEPT, type DepositRow } from '../src/deposits.ts'
import { BACKFILL_HYPERSYNC_PAGES, BACKFILL_MARGIN_BLOCKS, BACKFILL_MARGIN_SECONDS, BACKFILL_MAX_PAGES, BACKFILL_MIN_PAGE_BLOCKS, backfillTick, catchUpIdle, hypersyncTransfers, transferOf, VERIFY_PER_TICK, verifyCovers, coverAfterLook, coverWire, mergeMints, mintsOf, planBackfill, SWEEP_OVER_BUDGET_PAGES, sweepThrough, withCover, type CoverSource, type FlowBackfillJob } from '../src/flow-cover.ts'
import type { Snapshot } from '../src/snapshot.ts'
import { MinuteLimiter } from '../src/hypersync.ts'
import { encodeAbiParameters, encodeEventTopics, parseAbiItem } from 'viem'
import type { AccountReceiptsWire } from '../src/yield-receipts.ts'

// otto/mamoru#438: what the operator vouches of an account's flows.
const SAFE = '0x00000000000000000000000000000000000000b1' as Address
const SAFE2 = '0x00000000000000000000000000000000000000b2' as Address
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as Address
const ZERO = '0x0000000000000000000000000000000000000000' as Address
const WALLET = '0x00000000000000000000000000000000000000aa' as Address

const acct = (key: string, safe: Address, o: Partial<AccountState> = {}): AccountState => ({ accountKey: key, ctx: { address: safe }, ops: [], historyFromBlock: '0', ...o }) as unknown as AccountState
const log = (from: Address, to: Address, value: bigint, block: bigint, tx = `0x${block.toString(16).padStart(4, '0')}`, logIndex = 0) => ({ args: { from, to, value }, transactionHash: tx as Hex, logIndex, blockNumber: block, blockTimestamp: 1_762_000_000n + block })
const dep = (block: string, i = 0): DepositRow => ({ txHash: `0xd${block}` as Hex, logIndex: i, block, amountUsdc: '1000000', from: WALLET as Hex, at: '2026-11-10T10:00:00.000Z' })

function source(accounts: AccountState[], logs: ReturnType<typeof log>[], o: { over?: boolean; fail?: boolean; balance?: (safe: Address, block: bigint) => bigint; code?: (safe: Address) => boolean } = {}) {
  const calls: { safes: Address[]; from: bigint; to: bigint }[] = []
  const state: { job?: FlowBackfillJob } = {}
  const src: CoverSource = {
    accounts: () => accounts.map((acc) => ({ acc, usdc: USDC })),
    registry: baseRegistry,
    readLogs: async (_u, safes, from, to) => {
      calls.push({ safes, from, to })
      if (o.fail) throw new Error('rpc down')
      const set = new Set(safes.map((s) => s.toLowerCase()))
      return logs.filter((l) => set.has(l.args.to.toLowerCase()) && l.blockNumber >= from && l.blockNumber <= to)
    },
    blockTime: async (b) => 1_762_000_000n + b,
    balanceAt: async (_u, safe, block) => {
      calls.push({ safes: [safe], from: block, to: block })
      return o.balance?.(safe, block) ?? 0n
    },
    deployedAt: async (safe) => o.code?.(safe) ?? false,
    job: () => state.job,
    setJob: (j) => (state.job = j),
    save: () => {},
    overBudget: () => !!o.over,
  }
  return { src, calls, state }
}

describe('coverAfterLook', () => {
  test('a first look covers from where it starts; a look that skipped a hole starts again and needs the backfill; a look going on changes nothing', () => {
    expect(coverAfterLook(undefined, SAFE, undefined, 100n)).toEqual({ safe: SAFE, fromBlock: '100' })
    const c = { safe: SAFE, fromBlock: '100' }
    expect(coverAfterLook(c, SAFE, 500n, 501n)).toBe(c)
    expect(coverAfterLook(c, SAFE, 500n, 9_000n)).toEqual({ safe: SAFE, fromBlock: '9000', backfill: true })
    // A look whose cursor predates the cover: none until the backfill.
    expect(coverAfterLook(undefined, SAFE, 500n, 501n)).toBeUndefined()
    // Another Safe's cover is not this one's.
    expect(coverAfterLook({ safe: SAFE2, fromBlock: '1' }, SAFE, 500n, 501n)).toBeUndefined()
  })
})

describe('coverWire', () => {
  test('nothing without a cover, for another Safe, while a hole waits for the backfill, or before its start is proven', () => {
    expect(coverWire(acct('k', SAFE, { flowCover: { safe: SAFE, fromBlock: '1' } }), SAFE, 10n)).toBeUndefined()
    expect(coverWire(acct('k', SAFE), SAFE, 10n)).toBeUndefined()
    expect(coverWire(acct('k', SAFE, { flowCover: { safe: SAFE2, fromBlock: '1' } }), SAFE, 10n)).toBeUndefined()
    expect(coverWire(acct('k', SAFE, { flowCover: { safe: SAFE, fromBlock: '1', backfill: true } }), SAFE, 10n)).toBeUndefined()
  })

  test('open: a deposit list at its cap and a withdrawal not dated yet; through and mints as kept', () => {
    const pending = { opId: 'own-1', kind: 'transfer', state: 'confirmed', txHash: '0xe1', amountUsdc: '5000000', updatedAt: '' } as unknown as StoredOp
    const dated = { ...pending, opId: 'own-2', txHash: '0xe2', facts: { txHash: '0xe2', at: '2026-11-10T10:00:00.000Z' } } as unknown as StoredOp
    const a = acct('k', SAFE, { flowCover: { safe: SAFE, fromBlock: '7', verified: true }, ops: [pending, dated], flowMints: [{ txHash: '0xm', logIndex: 0, block: '9', amountUsdc: '3000000', at: '2026-11-10T10:00:00.000Z' }] })
    expect(coverWire(a, SAFE, 10n)).toEqual({ from: 7, through: 10, open: ['out:own-1'], mints: [{ block: 9, t: Date.parse('2026-11-10T10:00:00.000Z') / 1000, usdc: '3000000' }] })
    // Its receipt facts arrive: the reason is gone on the next snapshot.
    pending.facts = { txHash: '0xe1', at: '2026-11-10T11:00:00.000Z' } as never
    expect(coverWire(a, SAFE, undefined)).toEqual({ from: 7, open: [], mints: expect.any(Array) })
    a.deposits = Array.from({ length: DEPOSITS_KEPT }, (_, i) => dep(String(i + 1)))
    expect(coverWire(a, SAFE, 10n)!.open).toEqual(['deposits-cap'])
  })
})

describe('mints', () => {
  test('only USDC minted to the Safe, not dust nor its own transactions; merged once in chain order', () => {
    const logs = [log(ZERO, SAFE, 5_000_000n, 20n), log(WALLET, SAFE, 5_000_000n, 21n), log(ZERO, SAFE, 10n, 22n), log(ZERO, SAFE, 9_000_000n, 23n, '0xown'), log(ZERO, SAFE2, 9_000_000n, 24n)]
    const m = mintsOf(logs, SAFE, 'x', new Set(['0xown']))
    expect(m.map((r) => r.block)).toEqual(['20'])
    expect(mergeMints(m, [...m, ...mintsOf([log(ZERO, SAFE, 2_000_000n, 3n)], SAFE, 'x')]).map((r) => r.block)).toEqual(['3', '20'])
  })
})

describe('log backfill', () => {
  test('plans one job for every Safe with a cursor and no cover, from the margin before its first known block to the latest cursor', () => {
    const own = { opId: 'own-1', block: '2000000', kind: 'activate', state: 'confirmed' } as unknown as StoredOp
    const legacy = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '3000000' }, ops: [own] })
    const covered = acct('b', SAFE2, { depositsSeen: { safe: SAFE2, block: '3100000' }, flowCover: { safe: SAFE2, fromBlock: '3000000' } })
    const fresh = acct('c', '0x00000000000000000000000000000000000000b3' as Address)
    expect(planBackfill([legacy, covered, fresh].map((acc) => ({ acc, usdc: USDC })))).toEqual({ from: (2_000_000n - BACKFILL_MARGIN_BLOCKS).toString(), to: '3000000', next: (2_000_000n - BACKFILL_MARGIN_BLOCKS).toString(), accounts: [{ accountKey: 'a', safe: SAFE }] })
    expect(planBackfill([covered, fresh].map((acc) => ({ acc, usdc: USDC })))).toBeUndefined()
    // A cover that starts after the account's activation (its first look came late) is read back too.
    const late = acct('d', SAFE2, { depositsSeen: { safe: SAFE2, block: '3100000' }, flowCover: { safe: SAFE2, fromBlock: '3000000' }, historyFromBlock: '2900000' })
    expect(planBackfill([{ acc: late, usdc: USDC }])).toMatchObject({ to: '2999999', accounts: [{ accountKey: 'd', safe: SAFE2 }] })
  })

  test('reads pages with one filter for every Safe, keeps deposits and mints, and covers each account from the start when done', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '5000' } })
    const b = acct('b', SAFE2, { depositsSeen: { safe: SAFE2, block: '4000' }, flowCover: { safe: SAFE2, fromBlock: '4500', backfill: true } })
    const { src, calls, state } = source([a, b], [log(WALLET, SAFE, 3_000_000n, 100n), log(ZERO, SAFE2, 4_000_000n, 3_000n), log(WALLET, SAFE2, 1_000n, 3_001n)])
    await backfillTick(src, 2)
    // The second page could be twice as long, but the tick reads 2 pages' worth of blocks at most.
    expect(state.job).toEqual({ from: '0', to: '5000', next: '4000', accounts: [{ accountKey: 'a', safe: SAFE }, { accountKey: 'b', safe: SAFE2 }], page: '4000' })
    expect(calls.map((c) => [c.safes.length, c.from, c.to])).toEqual([[2, 0n, 1999n], [2, 2000n, 3999n]])
    expect(a.deposits?.map((d) => d.block)).toEqual(['100'])
    expect(b.flowMints?.map((m) => m.block)).toEqual(['3000'])
    expect(b.deposits).toBeUndefined() // dust
    expect(a.flowCover).toBeUndefined()
    await backfillTick(src, 2)
    expect(state.job).toBeUndefined()
    expect(a.flowCover).toEqual({ safe: SAFE, fromBlock: '0' })
    expect(b.flowCover).toEqual({ safe: SAFE2, fromBlock: '0' })
  })

  test('backfillTick reaches 30 days of its own chain back (Base: 200 ms blocks, #445), not 30 days of 2 s blocks', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '20000000' } })
    const { src, state } = source([a], [])
    await backfillTick(src, 0)
    const margin = secondsToBlocks(baseRegistry.chainId, BACKFILL_MARGIN_SECONDS)
    expect(margin).toBe(12_960_000n)
    // 30 days of Base blocks are more than one job's page cap: the job starts at the cap (12,000,001), not at 18,704,000.
    expect(state.job).toMatchObject({ from: (20_000_000n - BACKFILL_MAX_PAGES * 2_000n + 1n).toString(), to: '20000000' })
    expect(planBackfill([{ acc: a, usdc: USDC }], margin)).toEqual(state.job)
  })

  test('a failed page is read again; over the RPC budget nothing is read; a hole opened after the job keeps its account waiting', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '1000' } })
    const over = source([a], [], { over: true })
    await backfillTick(over.src)
    expect(over.calls).toEqual([])
    const failing = source([a], [], { fail: true })
    await backfillTick(failing.src)
    expect(failing.state.job?.next).toBe('0')
    const { src, state } = source([a], [])
    state.job = failing.state.job
    a.flowCover = { safe: SAFE, fromBlock: '50000', backfill: true } // its look skipped past the job's end meanwhile
    await backfillTick(src)
    expect(state.job).toBeUndefined()
    expect(a.flowCover).toEqual({ safe: SAFE, fromBlock: '50000', backfill: true })
  })
})

/**
 * The source above with HyperSync: each request reaches `reach` blocks (or the archive's end), `pages` per read as the
 * backfill asks. `wideLogs` is what HyperSync serves (defaults to the chain's logs); `wideFail` makes it throw.
 */
function wideSource(accounts: AccountState[], logs: ReturnType<typeof log>[], o: { reach?: bigint; finalized?: bigint; wideLogs?: ReturnType<typeof log>[]; wideFail?: boolean; fail?: boolean } = {}) {
  const base = source(accounts, logs, { fail: o.fail })
  const wide: { from: bigint; to: bigint; pages: number; covered: bigint }[] = []
  const timed: bigint[] = []
  base.src.blockTime = async (b) => (timed.push(b), 1_762_000_000n + b)
  base.src.finalized = async () => o.finalized ?? 1_000_000_000n
  base.src.readWide = async (_u, safes, from, to, pages) => {
    if (o.wideFail) throw new Error('HyperSync refused for rate')
    const reach = from + (o.reach ?? 1_000_000_000n) * BigInt(pages) - 1n
    const covered = reach < to ? reach : to
    wide.push({ from, to, pages, covered })
    const set = new Set(safes.map((s) => s.toLowerCase()))
    // No block time on a HyperSync log: the row is dated by blockTime.
    const served = (o.wideLogs ?? logs).filter((l) => set.has(l.args.to.toLowerCase()) && l.blockNumber >= from && l.blockNumber <= covered).map(({ blockTimestamp: _t, ...l }) => l)
    return { logs: served, covered }
  }
  return { ...base, wide, timed }
}

describe('log backfill from HyperSync (#438 follow-up)', () => {
  test('a 30-day job (8M blocks) is read in one tick: one HyperSync read, one 10-block RPC spot check, rows dated by block time', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '64662264' } })
    const b = acct('b', SAFE2, { depositsSeen: { safe: SAFE2, block: '64000000' } })
    const logs = [log(WALLET, SAFE, 3_000_000n, 57_000_000n), log(ZERO, SAFE2, 4_000_000n, 60_000_000n), log(WALLET, SAFE2, 2_000_000n, 64_000_000n)]
    const { src, calls, state, wide, timed } = wideSource([a, b], logs)
    await backfillTick(src)
    expect(wide).toEqual([{ from: 56_662_265n, to: 64_662_264n, pages: BACKFILL_HYPERSYNC_PAGES, covered: 64_662_264n }])
    // The RPC read only the last 10 blocks of HyperSync's part, to compare.
    expect(calls.map((c) => [c.from, c.to])).toEqual([[64_662_255n, 64_662_264n]])
    expect(state.job).toBeUndefined()
    expect(a.deposits?.map((d) => [d.block, d.at])).toEqual([['57000000', new Date((1_762_000_000 + 57_000_000) * 1000).toISOString()]])
    expect(b.flowMints?.map((m) => m.block)).toEqual(['60000000'])
    expect(b.deposits?.map((d) => d.block)).toEqual(['64000000'])
    expect(timed.sort()).toEqual([57_000_000n, 60_000_000n, 64_000_000n])
    expect(a.flowCover).toEqual({ safe: SAFE, fromBlock: '56662265' })
    expect(b.flowCover).toEqual({ safe: SAFE2, fromBlock: '56662265' })
    // A second tick reads nothing again: no duplicate rows.
    await backfillTick(src)
    expect(a.deposits).toHaveLength(1)
  })

  test('HyperSync dead (token refused, otto/mamoru#606): the backfill reads from the RPC and never calls readWide or finalized', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '64662264' } })
    const { src, wide, calls } = wideSource([a], [log(WALLET, SAFE, 3_000_000n, 64_662_000n)])
    let finalizedCalls = 0
    const finalized = src.finalized!
    src.finalized = async () => (finalizedCalls++, finalized())
    src.wideDead = () => true
    await backfillTick(src)
    expect(wide).toEqual([])
    expect(finalizedCalls).toBe(0)
    expect(calls.length).toBeGreaterThan(0)
  })

  test('the live job state resumes from its next (no page field): nothing before it is read again', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '64662264' } })
    const { src, state, wide, calls } = wideSource([a], [log(WALLET, SAFE, 3_000_000n, 56_700_000n), log(WALLET, SAFE, 5_000_000n, 58_000_000n)])
    // As on the Base operator at c72202a: 80,000 blocks read in RPC pages, the deposit at 56,700,000 kept already.
    a.deposits = [{ txHash: `0x${(56_700_000n).toString(16).padStart(4, '0')}` as Hex, logIndex: 0, block: '56700000', amountUsdc: '3000000', from: WALLET as Hex, at: new Date((1_762_000_000 + 56_700_000) * 1000).toISOString() }]
    state.job = { from: '56662265', to: '64662264', next: '56742265', accounts: [{ accountKey: 'a', safe: SAFE }] }
    await backfillTick(src)
    expect(wide.map((w) => w.from)).toEqual([56_742_265n])
    expect(calls.every((c) => c.from >= 56_742_265n)).toBe(true)
    expect(a.deposits?.map((d) => d.block)).toEqual(['56700000', '58000000'])
    expect(state.job).toBeUndefined()
    expect(a.flowCover).toEqual({ safe: SAFE, fromBlock: '56662265' })
  })

  test('HyperSync reaching only part of the range: the job moves to where it got, the RPC reads none of it, the next tick goes on', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '8000000' } })
    const { src, state, wide, calls } = wideSource([a], [log(WALLET, SAFE, 3_000_000n, 2_500_000n)], { reach: 500_000n })
    await backfillTick(src, 10)
    const from = BigInt(state.job!.from)
    expect(wide).toEqual([{ from, to: 8_000_000n, pages: BACKFILL_HYPERSYNC_PAGES, covered: from + 2_000_000n - 1n }])
    expect(state.job?.next).toBe((from + 2_000_000n).toString())
    expect(calls).toHaveLength(1) // the spot check only
    // 8M blocks at 2M a tick: three more ticks.
    await backfillTick(src, 10)
    await backfillTick(src, 10)
    expect(state.job).toBeDefined()
    await backfillTick(src, 10)
    expect(state.job).toBeUndefined()
    expect(calls).toHaveLength(4)
    expect(a.deposits?.map((d) => d.block)).toEqual(['2500000'])
  })

  test('above the finalized block the RPC pages read the rest in the same tick', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '1000000' } })
    const { src, state, wide, calls } = wideSource([a], [log(WALLET, SAFE, 3_000_000n, 999_500n)], { finalized: 998_000n })
    await backfillTick(src)
    expect(wide[0]?.covered).toBe(998_000n)
    expect(calls.map((c) => [c.from, c.to])).toEqual([[997_991n, 998_000n], [998_001n, 1_000_000n]])
    expect(state.job).toBeUndefined()
    expect(a.deposits?.map((d) => d.block)).toEqual(['999500'])
  })

  test('HyperSync failing, or differing from the RPC on its last blocks, sends the tick to the RPC pages', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '1000000' } })
    const down = wideSource([a], [], { wideFail: true })
    await backfillTick(down.src, 2)
    expect(down.calls.map((c) => [c.from, c.to])).toEqual([[0n, 1_999n], [2_000n, 3_999n]])
    // HyperSync misses a transfer the RPC has in the spot blocks: none of its read is used.
    const b = acct('b', SAFE2, { depositsSeen: { safe: SAFE2, block: '1000000' } })
    const lying = wideSource([b], [log(WALLET, SAFE2, 3_000_000n, 1_000_000n)], { wideLogs: [] })
    await backfillTick(lying.src, 2)
    expect(lying.state.job?.next).toBe('4000')
    expect(lying.calls.map((c) => [c.from, c.to])).toEqual([[999_991n, 1_000_000n], [0n, 1_999n], [2_000n, 3_999n]])
  })

  test('rows HyperSync did not date are dated by RPC block reads only within the budget: over it, nothing is kept and the job stays', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '1000000' } })
    const logs = [log(WALLET, SAFE, 3_000_000n, 100_000n), log(WALLET, SAFE, 3_000_000n, 200_000n)]
    const w = wideSource([a], logs)
    let reads = 0
    w.src.blockTime = async (b) => (reads++, 1_762_000_000n + b)
    w.src.overBudget = () => reads >= 1
    await backfillTick(w.src)
    expect(reads).toBe(1)
    expect(a.deposits).toBeUndefined()
    expect(w.state.job?.next).toBe(w.state.job?.from)
    // Rows HyperSync dated cost no block read at all.
    const b = acct('b', SAFE2, { depositsSeen: { safe: SAFE2, block: '1000000' } })
    const dated = wideSource([b], [log(WALLET, SAFE2, 3_000_000n, 100_000n)])
    dated.src.readWide = async (_u, _s, from, to) => ({ logs: [log(WALLET, SAFE2, 3_000_000n, 100_000n)], covered: to })
    await backfillTick(dated.src)
    expect(dated.timed).toEqual([])
    expect(b.deposits?.map((d) => d.at)).toEqual([new Date((1_762_000_000 + 100_000) * 1000).toISOString()])
  })

  test('RPC pages adapt: a failed page halves the next one (kept on the job), answered pages grow back, never past the tick\'s blocks', async () => {
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '1000000' } })
    const failing = source([a], [], { fail: true })
    await backfillTick(failing.src, 10)
    expect(failing.state.job?.page).toBe('1000')
    await backfillTick(failing.src, 10)
    await backfillTick(failing.src, 10)
    await backfillTick(failing.src, 10)
    expect(failing.state.job?.page).toBe(BACKFILL_MIN_PAGE_BLOCKS.toString())
    const ok = source([a], [])
    ok.state.job = failing.state.job
    await backfillTick(ok.src, 10)
    expect(ok.calls.map((c) => c.to - c.from + 1n)).toEqual([250n, 500n, 1_000n, 2_000n, 4_000n, 8_000n, 4_250n])
    expect(ok.state.job?.next).toBe('20000')
    expect(ok.state.job?.page).toBe('20000')
    ok.calls.length = 0
    await backfillTick(ok.src, 10)
    expect(ok.calls.map((c) => c.to - c.from + 1n)).toEqual([20_000n])
  })
})

describe('hypersyncTransfers', () => {
  const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
  const hs = (block: number, to: string, value: bigint, address: string = USDC) => {
    const [t0, t1, t2] = encodeEventTopics({ abi: [TRANSFER], eventName: 'Transfer', args: { from: WALLET, to: to as Address } }) as string[]
    return { address, data: encodeAbiParameters([{ type: 'uint256' }], [value]), block_number: block, block_hash: `0x${'b'.repeat(64)}`, transaction_hash: `0x${block.toString(16).padStart(64, '0')}`, transaction_index: 0, log_index: 3, topic0: t0, topic1: t1, topic2: t2, topic3: null }
  }
  test('asks USDC Transfers to the Safes (topic-OR), decodes them as the RPC reader does, and stops at its page cap', async () => {
    const bodies: any[] = []
    const fetch = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      bodies.push(body)
      const next = Math.min(body.to_block, body.from_block + 1_000_000)
      const rows = [hs(1_500_000, SAFE, 7_000_000n), hs(2_500_000, SAFE2, 1n), hs(2_600_000, SAFE, 9n, '0x00000000000000000000000000000000000000ee')].filter((l) => l.block_number >= body.from_block && l.block_number < next)
      // HyperSync dates the blocks of its logs (one as a hex string): no RPC block read for those rows.
      const blocks = rows.map((l) => ({ number: l.block_number, timestamp: l.block_number === 1_500_000 ? '0x6900000a' : 1_762_000_000 + l.block_number }))
      return Response.json({ data: [{ logs: rows, blocks }], archive_height: 100_000_000, next_block: next })
    }
    const pages: number[] = []
    const read = hypersyncTransfers({ url: 'https://8453.hypersync.xyz', token: 'test-token-not-real', limiter: new MinuteLimiter(100), fetch }, (p) => pages.push(p))
    const r = await read(USDC, [SAFE, SAFE2], 1_000_000n, 9_000_000n, 2)
    expect(r.covered).toBe(2_999_999n)
    expect(pages).toEqual([0, 1])
    expect(bodies[0].logs[0].address).toEqual([USDC])
    expect(bodies[0].logs[0].topics[1]).toEqual([])
    expect(bodies[0].logs[0].topics[2]).toEqual([SAFE, SAFE2].map((s) => `0x${s.slice(2).padStart(64, '0')}`))
    // The log of another contract is left out.
    expect(r.logs.map((l) => [l.blockNumber, l.args?.to?.toLowerCase(), l.args?.value, l.logIndex, l.blockTimestamp])).toEqual([[1_500_000n, SAFE, 7_000_000n, 3, 0x6900000an], [2_500_000n, SAFE2, 1n, 3, 1_762_000_000n + 2_500_000n]])
    expect(bodies[0].field_selection.block).toEqual(['number', 'timestamp'])
    expect(transferOf({ address: USDC, topics: [`0x${'dd'.repeat(32)}`], data: '0x', blockNumber: '0x1', blockHash: '0x', transactionHash: '0x', transactionIndex: '0x0', logIndex: '0x0', removed: false })).toBeNull()
  })
})

describe('through', () => {
  test('the snapshot block when (cursor, block] holds no deposit or mint; not with an arrival there, nor a cursor too far behind', async () => {
    const quiet = acct('q', SAFE, { depositsSeen: { safe: SAFE, block: '99900' }, flowCover: { safe: SAFE, fromBlock: '1', verified: true } })
    const busy = acct('b', SAFE2, { depositsSeen: { safe: SAFE2, block: '99950' }, flowCover: { safe: SAFE2, fromBlock: '1', verified: true } })
    const far = acct('f', '0x00000000000000000000000000000000000000b3' as Address, { depositsSeen: { safe: '0x00000000000000000000000000000000000000b3', block: '1' }, flowCover: { safe: '0x00000000000000000000000000000000000000b3', fromBlock: '1', verified: true } })
    const { src, calls } = source([quiet, busy, far], [log(WALLET, SAFE, 5_000_000n, 99_800n), log(WALLET, SAFE2, 5_000_000n, 99_990n)])
    const t = await sweepThrough(src, 100_000n)
    expect([...t]).toEqual([['q', 100_000n]])
    expect(calls.map((c) => [c.safes.length, c.from, c.to])).toEqual([[2, 99_901n, 100_000n]])
    // An active account's cursor 12,000 blocks behind (Base: its 30-minute look plus 10 minutes of confirmation) is reached.
    const lagging = acct('l', SAFE, { active: true, depositsSeen: { safe: SAFE, block: '88000' }, flowCover: { safe: SAFE, fromBlock: '1', verified: true } })
    const lag = source([lagging], [log(WALLET, SAFE, 5_000_000n, 88_000n)])
    expect([...(await sweepThrough(lag.src, 100_000n))]).toEqual([['l', 100_000n]])
    // otto/mamoru#456: in two requests of 10,000 blocks, not six pages of 2,000.
    expect(lag.calls.map((c) => [c.from, c.to])).toEqual([[88_001n, 98_000n], [98_001n, 100_000n]])
    // An arrival on the second request's blocks still keeps the account from being vouched.
    const late = acct('l', SAFE, { active: true, depositsSeen: { safe: SAFE, block: '88000' }, flowCover: { safe: SAFE, fromBlock: '1', verified: true } })
    expect([...(await sweepThrough(source([late], [log(WALLET, SAFE, 5_000_000n, 99_000n)]).src, 100_000n))]).toEqual([])
  })

  test('withCover puts the cover on the receipts entry, adding one for an account with none, with the flows as the state holds them now', async () => {
    // A deposit recorded after the receipts were built: the cover vouches its cursor, so the flows carry it.
    const a = acct('a', SAFE, { depositsSeen: { safe: SAFE, block: '1000' }, flowCover: { safe: SAFE, fromBlock: '5', verified: true }, deposits: [dep('900')] })
    const b = acct('b', SAFE2, { depositsSeen: { safe: SAFE2, block: '1000' }, flowCover: { safe: SAFE2, fromBlock: '6', verified: true } })
    const { src } = source([a, b], [])
    const snap = { chainId: 8453, block: 1_000n, readAt: '', pools: {}, safes: [], calls: 0, receipts: [{ safe: SAFE, days: [] }] } as Snapshot & { receipts: AccountReceiptsWire[] }
    const out = await withCover(snap, src)
    expect(out.receipts).toEqual([
      { safe: SAFE, days: [], flows: [{ id: 'in:0xd900:0', t: Date.parse('2026-11-10T10:00:00.000Z') / 1000, kind: 'in', usdc: '1000000' }], cover: { from: 5, through: 1000, open: [], mints: [] } },
      { safe: SAFE2, days: [], cover: { from: 6, through: 1000, open: [], mints: [] } },
    ])
  })
})

describe('idle catch-up (left sleeves)', () => {
  const S3 = '0x00000000000000000000000000000000000000b3' as Address
  const S4 = '0x00000000000000000000000000000000000000b4' as Address
  const covered = (safe: Address, cursor: string, o: Partial<AccountState> = {}) => acct(safe.slice(-2), safe, { depositsSeen: { safe, block: cursor }, flowCover: { safe, fromBlock: '1', verified: true }, ...o })

  test('an idle Safe is read on to the confirmation line in RPC pages, its rows kept, then vouched through the snapshot block; active, armed and unproven ones are not read', async () => {
    const left = covered(SAFE, '10000')
    const live = covered(SAFE2, '10000', { active: true })
    const armed = covered(S3, '10000', { armed: {} as AccountState['armed'] })
    const unproven = acct('u', S4, { depositsSeen: { safe: S4, block: '10000' }, flowCover: { safe: S4, fromBlock: '1' } })
    const { src, calls } = source([left, live, armed, unproven], [log(WALLET, SAFE, 5_000_000n, 20_000n), log(ZERO, SAFE, 7_000_000n, 30_000n), log(WALLET, SAFE, 9_000_000n, 48_000n)])
    // Base: 3,000 blocks of confirmation (600 s at 200 ms), so the line is 47,000; 10 pages of 2,000 blocks a tick.
    await catchUpIdle(src, 50_000n)
    expect(calls.every((c) => c.safes.length === 1 && c.safes[0] === SAFE)).toBe(true)
    expect(left.depositsSeen).toEqual({ safe: SAFE, block: '30000' })
    expect(left.deposits?.map((d) => d.block)).toEqual(['20000'])
    expect(left.flowMints?.map((m) => m.block)).toEqual(['30000'])
    await catchUpIdle(src, 50_000n)
    expect(left.depositsSeen).toEqual({ safe: SAFE, block: '47000' })
    expect(left.deposits).toHaveLength(1) // 48,000 is above the line: the sweep sees it
    for (const a of [live, armed, unproven]) expect(a.depositsSeen?.block).toBe('10000')
    // The deposit above the line keeps it from being vouched; without it, the snapshot block is.
    expect([...(await sweepThrough(src, 50_000n))]).toEqual([])
    const quiet = covered(SAFE, '10000')
    const q = source([quiet], [log(WALLET, SAFE, 5_000_000n, 20_000n)])
    await catchUpIdle(q.src, 50_000n)
    await catchUpIdle(q.src, 50_000n)
    expect([...(await sweepThrough(q.src, 50_000n))]).toEqual([['b1', 50_000n]])
  })

  test('from HyperSync in one tick up to finalized; nothing while a backfill job runs or over the budget; a cursor a look moved meanwhile is kept', async () => {
    const left = covered(SAFE, '1000000')
    const w = wideSource([left], [log(WALLET, SAFE, 5_000_000n, 2_000_000n)], { finalized: 60_000_000n })
    w.state.job = { from: '0', to: '1', next: '0', accounts: [] }
    await catchUpIdle(w.src, 64_000_000n)
    expect(left.depositsSeen?.block).toBe('1000000')
    w.state.job = undefined
    await catchUpIdle(source([left], [], { over: true }).src, 64_000_000n)
    expect(left.depositsSeen?.block).toBe('1000000')
    await catchUpIdle(w.src, 64_000_000n)
    expect(w.wide[0]).toMatchObject({ from: 1_000_001n, to: 60_000_000n })
    expect(left.deposits?.map((d) => d.block)).toEqual(['2000000'])
    // Finalized reached; the RPC pages read on toward the line (63,997,000) from there.
    expect(BigInt(left.depositsSeen!.block)).toBeGreaterThan(60_000_000n)
    const raced = covered(SAFE2, '5000')
    const r = source([raced], [])
    const read = r.src.readLogs
    r.src.readLogs = async (...args) => {
      raced.depositsSeen = { safe: SAFE2, block: '7000' } // a deposit look moved it
      return read(...args)
    }
    await catchUpIdle(r.src, 50_000n)
    expect(raced.depositsSeen).toEqual({ safe: SAFE2, block: '7000' })
  })
})

describe('incremental sweep, over the budget too (#438 follow-up)', () => {
  const vouched = (key: string, safe: Address, cursor: string) => acct(key, safe, { active: true, depositsSeen: { safe, block: cursor }, flowCover: { safe, fromBlock: '1', verified: true } })

  test('a range found clean is not read again but for its last minute; an arrival in the new part un-vouches; a cursor moved back reads it all', async () => {
    const a = vouched('a', SAFE, '88000')
    const logs: ReturnType<typeof log>[] = []
    const { src, calls } = source([a], logs)
    expect([...(await sweepThrough(src, 100_000n))]).toEqual([['a', 100_000n]])
    expect(calls.map((c) => [c.from, c.to])).toEqual([[88_001n, 98_000n], [98_001n, 100_000n]])
    calls.length = 0
    // Five minutes later on Base (1,500 blocks): from 3,000 blocks (the 10-minute finality depth) under the last head.
    expect([...(await sweepThrough(src, 101_500n))]).toEqual([['a', 101_500n]])
    expect(calls.map((c) => [c.from, c.to])).toEqual([[97_001n, 101_500n]])
    // A deposit a reorg put inside that depth is read.
    logs.push(log(WALLET, SAFE, 5_000_000n, 99_500n))
    expect([...(await sweepThrough(src, 101_600n))]).toEqual([])
    logs.length = 0
    // A deposit in the new part: not vouched, and the next sweep reads from the cursor again.
    logs.push(log(WALLET, SAFE, 5_000_000n, 102_000n))
    expect([...(await sweepThrough(src, 103_000n))]).toEqual([])
    logs.length = 0
    calls.length = 0
    await sweepThrough(src, 103_100n)
    expect(calls[0]?.from).toBe(88_001n)
    // A cursor moved back (a look restarted from an older one) does not reuse the clean range.
    a.depositsSeen = { safe: SAFE, block: '87500' }
    calls.length = 0
    await sweepThrough(src, 103_200n)
    expect(calls[0]?.from).toBe(87_501n)
  })

  test('over the RPC budget withCover runs only the incremental sweep (no catch-up, no start check): vouched once a clean range is known, not before', async () => {
    const a = vouched('a', SAFE, '88000')
    const fresh = acct('f', SAFE2, { flowCover: { safe: SAFE2, fromBlock: '500' } }) // a start to check: not read over budget
    const over = { on: false }
    const { src, calls } = source([a, fresh], [])
    src.overBudget = () => over.on
    const snap = (block: bigint) => ({ chainId: 8453, block, readAt: '', pools: {}, safes: [], calls: 0, receipts: [] }) as unknown as Snapshot & { receipts: AccountReceiptsWire[] }
    over.on = true
    // No clean range known yet (after a restart): 12,000 blocks is past the over-budget pages, so nothing is read.
    let out = await withCover(snap(100_000n), src)
    expect(out.receipts.find((r) => r.safe === SAFE)?.cover?.through).toBeUndefined()
    expect(calls).toEqual([])
    expect(fresh.flowCover?.verified).toBeUndefined()
    over.on = false
    out = await withCover(snap(100_000n), src)
    expect(out.receipts.find((r) => r.safe === SAFE)?.cover?.through).toBe(100_000)
    over.on = true
    calls.length = 0
    out = await withCover(snap(101_500n), src)
    expect(out.receipts.find((r) => r.safe === SAFE)?.cover?.through).toBe(101_500)
    expect(calls.map((c) => [c.from, c.to])).toEqual([[97_001n, 101_500n]])
    // A tick far later than the pages allow: not vouched (partial), never a read past them.
    calls.length = 0
    out = await withCover(snap(101_500n + SWEEP_OVER_BUDGET_PAGES * 2_000n + 1_000n), src)
    expect(out.receipts.find((r) => r.safe === SAFE)?.cover?.through).toBeUndefined()
    expect(calls).toEqual([])
  })
})

describe('verifyCovers', () => {
  test('a start with no op before it and only dust at the block before is proven; a balance there sends it back to the backfill; a start after an op waits for planBackfill', async () => {
    const own = { opId: 'own-1', block: '600', kind: 'activate', state: 'confirmed' } as unknown as StoredOp
    const clean = acct('a', SAFE, { flowCover: { safe: SAFE, fromBlock: '500' }, ops: [own] })
    const funded = acct('b', SAFE2, { flowCover: { safe: SAFE2, fromBlock: '500' } })
    const late = acct('c', '0x00000000000000000000000000000000000000b3' as Address, { flowCover: { safe: '0x00000000000000000000000000000000000000b3', fromBlock: '700' }, ops: [own] })
    const { src, calls } = source([clean, funded, late], [], { balance: (safe) => (safe === SAFE2 ? 50_000_000n : 9_999n) })
    await verifyCovers(src)
    expect(clean.flowCover).toEqual({ safe: SAFE, fromBlock: '500', verified: true })
    expect(funded.flowCover).toEqual({ safe: SAFE2, fromBlock: '500', backfill: true })
    expect(late.flowCover).toEqual({ safe: '0x00000000000000000000000000000000000000b3', fromBlock: '700' })
    expect(calls.map((c) => c.from)).toEqual([499n, 499n])
    // The funded one is read back from 30 days before its start.
    const job = planBackfill([{ acc: funded, usdc: USDC }, { acc: { ...funded, depositsSeen: { safe: SAFE2, block: '900' } } as AccountState, usdc: USDC }])
    expect(job).toMatchObject({ from: '0', to: '499' })
  })
})

describe('verifyCovers: code and read limits', () => {
  test('a Safe that already had code at the block before the start is read back (it may have held a position); a failed read waits an hour', async () => {
    const a = acct('a', SAFE, { flowCover: { safe: SAFE, fromBlock: '500' } })
    await verifyCovers(source([a], [], { code: () => true }).src)
    expect(a.flowCover).toEqual({ safe: SAFE, fromBlock: '500', backfill: true })
    const b = acct('b', SAFE2, { flowCover: { safe: SAFE2, fromBlock: '500' } })
    const failing = source([b], [], { fail: true })
    failing.src.balanceAt = async () => {
      throw new Error('no history')
    }
    await verifyCovers(failing.src, 1_000)
    const again = source([b], [])
    await verifyCovers(again.src, 1_000 + 60_000)
    expect(b.flowCover).toEqual({ safe: SAFE2, fromBlock: '500' })
    await verifyCovers(again.src, 1_000 + 3_600_000)
    expect(b.flowCover).toEqual({ safe: SAFE2, fromBlock: '500', verified: true })
  })

  test('at most VERIFY_PER_TICK starts per tick, none over the budget', async () => {
    const many = Array.from({ length: VERIFY_PER_TICK + 2 }, (_, i) => acct(`k${i}`, `0x0000000000000000000000000000000000000${(0x100 + i).toString(16)}` as Address, { flowCover: { safe: `0x0000000000000000000000000000000000000${(0x100 + i).toString(16)}`, fromBlock: '500' } }))
    await verifyCovers(source(many, [], { over: true }).src)
    expect(many.filter((a) => a.flowCover?.verified).length).toBe(0)
    await verifyCovers(source(many, []).src)
    expect(many.filter((a) => a.flowCover?.verified).length).toBe(VERIFY_PER_TICK)
  })
})
