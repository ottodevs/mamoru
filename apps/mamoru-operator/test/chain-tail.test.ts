// otto/mamoru#500: the chain tail. It learns the selections the proxy is asked for, reads them near the head from
// HyperRPC on its own loop, follows reorgs by the parent hash, is witnessed by a keyed provider, resumes from its saved
// cursor, and only ever answers ranges and selections it covers. In `on` mode the proxy answers covered eth_getLogs from
// it (each log checked against its receipt on a keyed provider); in `shadow` mode the providers answer and the tail is
// compared; a source that refuses (403, 429) leaves every read on the providers.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChainTail, TAIL_WINDOW_SECONDS, TailError, chainTailFromEnv, covers, fileTailStore, filtersOf, hyperRpcTransport, matches, receiptsAgree, tailWindowBlocks, tailWindowFromEnv, type Header, type SavedTail, type TailStore, type TailTransport } from '../src/chain-tail.ts'
import type { RpcLog, Selection } from '../src/hypersync.ts'
import { RpcMetrics } from '../src/metrics.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'

const hex = (n: bigint | number) => `0x${n.toString(16)}`
const word = (c: string, n: bigint | number) => `0x${c.repeat(8)}${n.toString(16).padStart(56, '0')}`
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const SAFE = '0x00000000000000000000000000000000000000aa'
const OTHER = '0x00000000000000000000000000000000000000bb'
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const pad = (a: string) => `0x${a.slice(2).padStart(64, '0')}`
const toSafe: Selection = { address: [USDC], topics: [[TRANSFER], [], [pad(SAFE)]] }

type Entry = { n: bigint; idx: number; address: string; topics: string[]; tx: string }

/** A chain the tail's source and the keyed providers both read: hashes by block (one branch letter), and its logs. */
function chain(head: bigint) {
  const c = {
    head,
    branch: new Map<bigint, string>(),
    entries: [] as Entry[],
    hash(n: bigint) {
      return word(c.branch.get(n) ?? 'a', n)
    },
    header(n: bigint): Header {
      return { number: n, hash: c.hash(n), parentHash: c.hash(n - 1n) }
    },
    log(e: Entry): RpcLog {
      return { address: e.address, topics: e.topics, data: '0x01', blockNumber: hex(e.n), blockHash: c.hash(e.n), transactionHash: e.tx, transactionIndex: '0x0', logIndex: hex(e.idx), removed: false }
    },
    /** A transfer of USDC to `to` at block n. */
    transfer(n: bigint, to = SAFE, idx = 0) {
      const e = { n, idx, address: USDC, topics: [TRANSFER, pad(OTHER), pad(to)], tx: word(`${c.branch.get(n) ?? 'a'}`.replace('a', 'c'), n * 10n + BigInt(idx)) }
      c.entries.push(e)
      return e
    },
    /** Blocks from `k` on are replaced by branch `b`, without their logs. */
    reorg(k: bigint, b: string) {
      for (let n = k; n <= c.head + 64n; n++) c.branch.set(n, b)
      c.entries = c.entries.filter((e) => e.n < k)
    },
  }
  return c
}
type Chain = ReturnType<typeof chain>

/** The tail's source over `c`; `fail` makes a round trip throw. `limit`: most logs one read may return. */
function source(c: Chain, o: { fail?: () => TailError | null; limit?: number; lag?: bigint } = {}) {
  const calls: { kind: string; from?: bigint; to?: bigint }[] = []
  const check = () => {
    const e = o.fail?.()
    if (e) throw e
  }
  const t: TailTransport = {
    label: 'hyperrpc',
    async head() {
      calls.push({ kind: 'head' })
      check()
      return c.header(c.head - (o.lag ?? 0n))
    },
    async header(n) {
      calls.push({ kind: 'header' })
      check()
      return n <= c.head ? c.header(n) : null
    },
    async read(filters, from, to, headers) {
      calls.push({ kind: 'read', from, to })
      check()
      const logs = c.entries.filter((e) => e.n >= from && e.n <= to).map((e) => c.log(e)).filter((l) => filters.some((f) => matches(f, l)))
      if (o.limit !== undefined && logs.length > o.limit) throw new TailError('limit', 'too many logs')
      return { logs, headers: new Map(headers.map((n) => [n, c.header(n)])) }
    },
  }
  return { t, calls }
}

function memStore(): TailStore & { saved: SavedTail | null } {
  const s = {
    saved: null as SavedTail | null,
    load: () => (s.saved ? structuredClone(s.saved) : null),
    save: (x: SavedTail) => {
      s.saved = structuredClone(x)
    },
  }
  return s
}

function tailOver(c: Chain, o: Partial<ConstructorParameters<typeof ChainTail>[0]> & { src?: ReturnType<typeof source>; safeLag?: bigint; keyedHash?: (n: bigint) => string | null } = {}) {
  let t = 1_000_000
  const src = o.src ?? source(c)
  const tail = new ChainTail({
    chainId: 8453,
    mode: 'shadow',
    transport: src.t,
    keyed: { hash: async (n) => (o.keyedHash ? o.keyedHash(n) : c.hash(n)), safe: async () => c.head - (o.safeLag ?? 0n) },
    now: () => t,
    ...o,
  })
  return { tail, src, advance: (ms: number) => (t += ms), now: () => t }
}

describe('selections and filters', () => {
  test('covers and matches follow eth_getLogs semantics', () => {
    const anyToSafe: Selection = { address: [USDC], topics: [[TRANSFER]] }
    expect(covers(anyToSafe, toSafe)).toBe(true)
    expect(covers(toSafe, anyToSafe)).toBe(false)
    expect(covers({ address: [SAFE], topics: [] }, { address: [SAFE], topics: [[TRANSFER]] })).toBe(true)
    expect(covers({ address: [SAFE], topics: [] }, { address: [SAFE, OTHER], topics: [] })).toBe(false)
  })

  test('one filter per shape; a selection another covers is not read twice', () => {
    const a: Selection = { address: [USDC], topics: [[TRANSFER], [], [pad(SAFE)]] }
    const b: Selection = { address: [USDC], topics: [[TRANSFER], [], [pad(OTHER)]] }
    const acct: Selection = { address: [SAFE], topics: [] }
    const exec: Selection = { address: [SAFE], topics: [[word('e', 1)]] }
    const f = filtersOf([a, b, acct, exec])
    expect(f.length).toBe(2)
    expect(f.find((x) => x.address.includes(USDC))!.topics[2]!.sort()).toEqual([pad(SAFE), pad(OTHER)].sort())
  })
})

describe('the tail near the head', () => {
  test('a learned selection is read from the next tick on, and answered over the blocks it covers', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    await tail.tick()
    expect(tail.answer(toSafe, 1_001n, 1_001n)).toBe('ahead')
    tail.learn(toSafe, 1_001n)
    c.transfer(1_002n)
    c.transfer(1_003n, OTHER)
    c.head = 1_004n
    await tail.tick()
    expect(tail.stats().cursor).toBe('1004')
    const got = tail.answer(toSafe, 1_001n, 1_004n)
    expect(Array.isArray(got) && got.map((l) => l.blockNumber)).toEqual([hex(1_002n)])
    // Before the tail began, and a selection it was never asked for, are not covered.
    expect(tail.answer(toSafe, 990n, 1_004n)).toBe('before')
    expect(tail.answer({ address: [OTHER], topics: [] }, 1_001n, 1_004n)).toBe('filter')
  })

  test('a gap is read in one round trip: the header after the cursor and the logs of every block up to the head', async () => {
    const c = chain(1_000n)
    const { tail, src } = tailOver(c)
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_050n
    for (const n of [1_010n, 1_020n, 1_049n]) c.transfer(n)
    src.calls.length = 0
    await tail.tick()
    expect(src.calls.map((x) => x.kind)).toEqual(['head', 'read'])
    expect(src.calls[1]).toMatchObject({ from: 1_001n, to: 1_050n })
    const got = tail.answer(toSafe, 1_001n, 1_050n)
    expect(Array.isArray(got) && got.length).toBe(3)
  })

  test('over the source limit of logs, the first half is read now and the rest on the next tick', async () => {
    const c = chain(1_000n)
    const src = source(c, { limit: 2 })
    const { tail } = tailOver(c, { src })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_008n
    for (let n = 1_001n; n <= 1_008n; n++) c.transfer(n)
    await tail.tick()
    expect(BigInt(tail.stats().cursor!)).toBeLessThan(1_008n)
    for (let i = 0; i < 4 && tail.stats().cursor !== '1008'; i++) await tail.tick()
    expect(tail.stats().cursor).toBe('1008')
    const got = tail.answer(toSafe, 1_001n, 1_008n)
    expect(Array.isArray(got) && got.length).toBe(8)
  })

  test('a selection asked for earlier blocks is backfilled; a read cut short covers nothing until every block was read', async () => {
    const c = chain(1_000n)
    const src = source(c, { limit: 3 })
    const { tail } = tailOver(c, { src })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    for (let n = 1_005n; n <= 1_012n; n++) c.transfer(n, OTHER)
    c.head = 1_020n
    await tail.tick()
    const toOther: Selection = { address: [USDC], topics: [[TRANSFER], [], [pad(OTHER)]] }
    tail.learn(toOther, 1_001n)
    c.head = 1_022n
    // First read of it from 1_021; blocks 1_001 to 1_020 are backfilled over the next ticks, three logs at most per read.
    await tail.tick()
    await tail.tick()
    expect(tail.answer(toOther, 1_001n, 1_022n)).toBe('filter')
    expect(tail.answer(toOther, 1_015n, 1_022n)).toBe('filter')
    for (let i = 0; i < 6; i++) await tail.tick()
    const got = tail.answer(toOther, 1_001n, 1_022n)
    expect(Array.isArray(got) && got.map((l) => Number(l.blockNumber))).toEqual([1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012])
    expect(tail.stats().backfills).toBe(1)
  })

  test('a reorg: the block after the cursor names another parent; the tail steps back, drops the orphaned logs and reads the new branch', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.transfer(1_003n)
    c.head = 1_004n
    await tail.tick()
    c.head = 1_006n
    await tail.tick()
    expect(tail.stats().cursor).toBe('1006')
    // Blocks from 1_003 on are replaced; the new branch moves the transfer to 1_005.
    c.reorg(1_003n, 'b')
    c.transfer(1_005n)
    c.head = 1_007n
    await tail.tick()
    const s = tail.stats()
    expect(s.reorgs).toBe(1)
    expect(BigInt(s.cursor!)).toBeLessThan(1_003n)
    await tail.tick()
    expect(tail.stats().cursor).toBe('1007')
    const got = tail.answer(toSafe, 1_001n, 1_007n)
    expect(Array.isArray(got) && got.map((l) => [l.blockNumber, l.blockHash])).toEqual([[hex(1_005n), c.hash(1_005n)]])
  })

  test('a reorg under a backfill: the backfill read is dropped (its view lost the cursor), rollback steps back over header-read blocks only, and nothing of either selection is missed', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    for (const h of [1_004n, 1_010n]) {
      c.head = h
      await tail.tick()
    }
    const toOther: Selection = { address: [USDC], topics: [[TRANSFER], [], [pad(OTHER)]] }
    tail.learn(toOther, 1_001n)
    c.head = 1_011n
    await tail.tick()
    // Blocks from 1_005 are replaced; the new branch has a transfer to the Safe at 1_006 and one to OTHER at 1_008.
    c.reorg(1_005n, 'b')
    c.transfer(1_006n)
    c.transfer(1_008n, OTHER)
    c.head = 1_012n
    await tail.tick()
    expect(tail.stats().inconsistent).toBe(1)
    expect(tail.stats().reorgs).toBe(1)
    expect(tail.stats().cursor).toBe('1004')
    for (let i = 0; i < 4; i++) await tail.tick()
    expect(tail.stats().cursor).toBe('1012')
    const s1 = tail.answer(toSafe, 1_001n, 1_012n)
    const s2 = tail.answer(toOther, 1_001n, 1_012n)
    expect(Array.isArray(s1) && s1.map((l) => [Number(l.blockNumber), l.blockHash])).toEqual([[1006, c.hash(1_006n)]])
    expect(Array.isArray(s2) && s2.map((l) => Number(l.blockNumber))).toEqual([1008])
  })

  test('a tail that stops advancing (the source failing) answers nothing, even over ranges it holds', async () => {
    const c = chain(1_000n)
    let down = false
    const src = source(c, { fail: () => (down ? new TailError('http', 'down', 502) : null) })
    const { tail } = tailOver(c, { src })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_003n
    await tail.tick()
    expect(Array.isArray(tail.answer(toSafe, 1_001n, 1_003n))).toBe(true)
    down = true
    await tail.tick()
    expect(tail.answer(toSafe, 1_001n, 1_003n)).toBe('not_running')
  })

  test('the head itself replaced at the same height is a reorg too', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_002n
    await tail.tick()
    c.reorg(1_002n, 'b')
    await tail.tick()
    expect(tail.stats().reorgs).toBe(1)
    expect(tail.stats().cursor).toBe('1001')
  })

  test('a log whose block hash is not the one its read gave for that block is not kept', async () => {
    const c = chain(1_000n)
    const src = source(c)
    const read = src.t.read.bind(src.t)
    let bad = false
    src.t.read = async (f, from, to, h) => {
      const r = await read(f, from, to, h)
      if (bad) r.logs = r.logs.map((l) => (BigInt(l.blockNumber) === to ? { ...l, blockHash: word('d', to) } : l))
      return r
    }
    const { tail } = tailOver(c, { src })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_003n
    c.transfer(1_003n)
    bad = true
    await tail.tick()
    expect(tail.stats().inconsistent).toBe(1)
    expect(tail.stats().cursor).toBe('1000')
    bad = false
    await tail.tick()
    expect(tail.stats().cursor).toBe('1003')
  })
})

describe('the keyed witness', () => {
  test('in on mode nothing is answered until a kept block at or below safe was witnessed', async () => {
    const c = chain(1_000n)
    const { tail, advance } = tailOver(c, { mode: 'on', safeLag: 3n })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_002n
    advance(60_000)
    await tail.tick()
    expect(tail.answer(toSafe, 1_001n, 1_002n)).toBe('unwitnessed')
    c.head = 1_010n
    advance(60_000)
    await tail.tick()
    expect(tail.stats().witness.ok).toBeGreaterThan(0)
    expect(Array.isArray(tail.answer(toSafe, 1_001n, 1_010n))).toBe(true)
  })

  test('in on mode a witness older than three minutes (keyed providers not answering) stops the answers until one succeeds', async () => {
    const c = chain(1_000n)
    let keyedDown = false
    const { tail, advance } = tailOver(c, { mode: 'on', safeLag: 2n, keyedHash: (n) => (keyedDown ? null : c.hash(n)) })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    for (let h = 1_005n; h <= 1_008n; h++) {
      c.head = h
      advance(60_000)
      await tail.tick()
    }
    expect(Array.isArray(tail.answer(toSafe, 1_001n, 1_008n))).toBe(true)
    keyedDown = true
    for (let h = 1_009n; h <= 1_013n; h++) {
      c.head = h
      advance(60_000)
      await tail.tick()
    }
    expect(tail.answer(toSafe, 1_001n, 1_013n)).toBe('unwitnessed')
    keyedDown = false
    c.head = 1_014n
    advance(60_000)
    await tail.tick()
    expect(Array.isArray(tail.answer(toSafe, 1_001n, 1_014n))).toBe(true)
  })

  test('a kept block with another hash on the keyed providers stops the tail for good', async () => {
    const c = chain(1_000n)
    const { tail, advance } = tailOver(c, { mode: 'on', keyedHash: (n) => (n === 1_000n ? word('e', n) : c.hash(n)) })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    const s = tail.stats()
    expect(s.state).toBe('stopped')
    expect(s.witness.mismatch).toBe(1)
    expect(tail.answer(toSafe, 1_001n, 1_001n)).toBe('not_running')
    c.head = 1_010n
    advance(60_000)
    await tail.tick()
    expect(tail.stats().cursor).toBe('1000')
  })
})

describe('the source refusing', () => {
  test('403 (no access to HyperRPC): no progress, asked again ten minutes later, and answers again once enabled', async () => {
    const c = chain(1_000n)
    let refuse = true
    const src = source(c, { fail: () => (refuse ? new TailError('access', 'refused', 403) : null) })
    const { tail, advance } = tailOver(c, { src })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    expect(tail.stats().state).toBe('no_access')
    expect(tail.answer(toSafe, 1_001n, 1_001n)).toBe('not_running')
    const n = src.calls.length
    advance(60_000)
    await tail.tick()
    expect(src.calls.length).toBe(n)
    refuse = false
    advance(10 * 60_000)
    await tail.tick()
    expect(tail.stats().state).toBe('running')
  })

  test('429 pauses the tail for the time it was told (or a minute)', async () => {
    const c = chain(1_000n)
    let limited = false
    const src = source(c, { fail: () => (limited ? new TailError('rate', 'rate', 429, 5_000) : null) })
    const { tail, advance } = tailOver(c, { src })
    await tail.tick()
    limited = true
    await tail.tick()
    expect(tail.stats().state).toBe('rate')
    limited = false
    const n = src.calls.length
    advance(1_000)
    await tail.tick()
    expect(src.calls.length).toBe(n)
    advance(5_000)
    c.head = 1_001n
    await tail.tick()
    expect(tail.stats().state).toBe('running')
    expect(tail.stats().cursor).toBe('1001')
  })
})

describe('restart from the saved cursor', () => {
  test('a second tail resumes at the saved block with its selections, reading the blocks made while it was down', async () => {
    const c = chain(1_000n)
    const store = memStore()
    const first = tailOver(c, { store })
    first.tail.learn(toSafe, 1_001n)
    await first.tail.tick()
    c.head = 1_004n
    await first.tail.tick()
    first.tail.stop()
    expect(store.saved?.number).toBe('1004')
    c.transfer(1_006n)
    c.head = 1_009n
    const second = tailOver(c, { store })
    await second.tail.tick()
    const s = second.tail.stats()
    expect(s.resumed).toBe(1)
    expect(s.cursor).toBe('1009')
    expect(s.windowStart).toBe('1005')
    const got = second.tail.answer(toSafe, 1_005n, 1_009n)
    expect(Array.isArray(got) && got.map((l) => l.blockNumber)).toEqual([hex(1_006n)])
  })

  test('a saved block that a reorg replaced while down is not resumed: the tail starts at the head', async () => {
    const c = chain(1_000n)
    const store = memStore()
    const first = tailOver(c, { store })
    first.tail.learn(toSafe, 1_001n)
    await first.tail.tick()
    first.tail.stop()
    c.reorg(1_000n, 'b')
    c.head = 1_003n
    const second = tailOver(c, { store })
    await second.tail.tick()
    expect(second.tail.stats().resumed).toBe(0)
    expect(second.tail.stats().cursor).toBe('1003')
    expect(second.tail.stats().selections).toBe(1)
  })

  test('the file store writes atomically and refuses a damaged file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tail-'))
    try {
      const s = fileTailStore(join(dir, 'chain-tail-8453.json'))
      expect(s.load()).toBeNull()
      const saved: SavedTail = { v: 1, chainId: 8453, number: '5', hash: word('a', 5), savedAt: 1, selections: [{ address: [USDC], topics: [[TRANSFER]], lastAsked: 1 }] }
      s.save(saved)
      expect(s.load()).toEqual(saved)
      writeFileSync(join(dir, 'chain-tail-8453.json'), '{"v":1,"chainId":8453,"number":"x"}')
      expect(s.load()).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('receipts', () => {
  test('every log must be in its receipt on a keyed provider, in the same block and position, with the same fields', async () => {
    const c = chain(1_000n)
    const l = c.log(c.transfer(1_000n))
    const receipt = { blockHash: l.blockHash, blockNumber: l.blockNumber, transactionIndex: l.transactionIndex, logs: [l] }
    const ok = (r: { result: string }) => r.result
    const checked = new Set<string>()
    expect(ok(await receiptsAgree([l], async () => receipt, checked))).toBe('ok')
    expect(checked.size).toBe(1)
    expect(ok(await receiptsAgree([l], async () => null, new Set()))).toBe('missing')
    expect(ok(await receiptsAgree([l], async () => ({ ...receipt, blockHash: word('b', 1_000n), logs: [{ ...l, blockHash: word('b', 1_000n) }] }), new Set()))).toBe('mismatch')
    expect(ok(await receiptsAgree([l], async () => ({ ...receipt, logs: [{ ...l, data: '0x02' }] }), new Set()))).toBe('mismatch')
    // Placed in another block, or at another transaction index, than the receipt says.
    expect(ok(await receiptsAgree([{ ...l, blockNumber: hex(999n) }], async () => receipt, new Set()))).toBe('mismatch')
    expect(ok(await receiptsAgree([{ ...l, transactionIndex: '0x7' }], async () => receipt, new Set()))).toBe('mismatch')
    // A log the receipt does not hold, in a transaction already checked for another log, is checked on its own.
    const forged = { ...l, logIndex: '0x5', topics: [TRANSFER, pad(OTHER), pad(SAFE)] }
    expect(ok(await receiptsAgree([l, forged], async () => receipt, checked))).toBe('mismatch')
    expect(ok(await receiptsAgree([l], async () => null, checked))).toBe('ok')
  })

  test('a block time must be the receipt\'s; one the receipt does not give is left out of the answer', async () => {
    const c = chain(1_000n)
    const l = { ...c.log(c.transfer(1_000n)), blockTimestamp: '0x6900' }
    const receipt = { blockHash: l.blockHash, blockNumber: l.blockNumber, transactionIndex: l.transactionIndex, logs: [{ ...l }] }
    const timed = await receiptsAgree([l], async () => receipt, new Set())
    expect(timed.result).toBe('ok')
    expect(timed.logs[0]!.blockTimestamp).toBe('0x6900')
    expect((await receiptsAgree([{ ...l, blockTimestamp: '0x7000' }], async () => receipt, new Set())).result).toBe('mismatch')
    const { blockTimestamp: _, ...untimed } = l
    const bare = await receiptsAgree([l], async () => ({ ...receipt, logs: [untimed] }), new Set())
    expect(bare.result).toBe('ok')
    expect(bare.logs[0]!.blockTimestamp).toBeUndefined()
  })
})

describe('HyperRPC transport', () => {
  const URL = 'https://8453.rpc.hypersync.xyz'
  const TOKEN = 'test-token-not-real'
  test('the token goes as a Bearer header; header and logs share one batch; errors are classified', async () => {
    const c = chain(1_000n)
    c.transfer(1_000n)
    const seen: { url: string; auth: string | null; body: any }[] = []
    let status = 200
    let error: any = null
    const fetch = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      seen.push({ url, auth: new Headers(init.headers).get('authorization'), body })
      if (status !== 200) return new Response('no', { status, headers: status === 429 ? { 'retry-after': '7' } : {} })
      const list = Array.isArray(body) ? body : [body]
      const out = list.map((m: any) => {
        if (error) return { jsonrpc: '2.0', id: m.id, error }
        if (m.method === 'eth_getBlockByNumber') {
          const n = m.params[0] === 'latest' ? c.head : BigInt(m.params[0])
          return { jsonrpc: '2.0', id: m.id, result: { number: hex(n), hash: c.hash(n), parentHash: c.hash(n - 1n) } }
        }
        return { jsonrpc: '2.0', id: m.id, result: c.entries.map((e) => c.log(e)) }
      })
      return Response.json(Array.isArray(body) ? out : out[0])
    }
    const counted: Record<string, number> = {}
    const t = hyperRpcTransport({ url: URL, token: TOKEN, fetch, onRequest: (m, n) => (counted[m] = (counted[m] ?? 0) + n) })
    expect((await t.head()).number).toBe(1_000n)
    const r = await t.read([toSafe], 999n, 1_000n, [999n])
    expect(seen[1]!.url).toBe(URL)
    expect(seen[1]!.url.includes(TOKEN)).toBe(false)
    expect(seen[1]!.auth).toBe(`Bearer ${TOKEN}`)
    expect(seen[1]!.body.length).toBe(2)
    expect(seen[1]!.body[1].params[0]).toMatchObject({ fromBlock: '0x3e7', toBlock: '0x3e8', address: [USDC], topics: [[TRANSFER], null, [pad(SAFE)]] })
    expect(r.logs.length).toBe(1)
    expect(r.headers.get(999n)!.hash).toBe(c.hash(999n))
    expect(counted).toEqual({ eth_getBlockByNumber: 2, eth_getLogs: 1 })
    status = 403
    await expect(t.head()).rejects.toMatchObject({ kind: 'access', status: 403 })
    status = 429
    await expect(t.head()).rejects.toMatchObject({ kind: 'rate', waitMs: 7_000 })
    status = 200
    error = { code: -32000, message: 'Limit exceeded: More than 50000 logs returned; this block range should work: [0x1, 0x2]' }
    await expect(t.read([toSafe], 1n, 1_000n, [])).rejects.toMatchObject({ kind: 'limit' })
    error = { code: -32602, message: 'Invalid params: requested block 2000 is greater than latest block 1000' }
    expect(await t.header(2_000n)).toBeNull()
  })

  test('configuration: off by default; a HyperRPC token reads HyperRPC, the HyperSync one HyperSync; a chain without either has none', () => {
    expect(chainTailFromEnv(8453, null, {}, {})).toBeNull()
    expect(chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'shadow' })).toBeNull()
    const cfg = chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'shadow', ENVIO_API_TOKEN: 'x', MAMORU_HYPERSYNC_RPM: '2' })
    expect(cfg?.mode).toBe('shadow')
    expect(cfg?.transport.label).toBe('hypersync')
    expect(cfg?.periodMs).toBe(20_000)
    expect(chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'shadow', ENVIO_HYPERRPC_TOKEN: 'y' })?.periodMs).toBe(12_000)
    expect(chainTailFromEnv(143, null, {}, { MAMORU_CHAIN_TAIL: 'on', ENVIO_HYPERRPC_TOKEN: 'y' })?.periodMs).toBe(6_000)
    expect(chainTailFromEnv(1, null, {}, { MAMORU_CHAIN_TAIL: 'on', ENVIO_HYPERRPC_TOKEN: 'y' })).toBeNull()
    expect(chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'bogus', ENVIO_HYPERRPC_TOKEN: 'y' })).toBeNull()
  })

  test('otto/mamoru#461: the window is four hours of the chain (Base 200 ms, Monad 300 ms); the env override stays in blocks', () => {
    expect(TAIL_WINDOW_SECONDS).toBe(14_400)
    expect(tailWindowBlocks(8453)).toBe(72_000n)
    expect(tailWindowBlocks(143)).toBe(48_000n)
    expect(tailWindowBlocks(31_337)).toBe(7_200n)
    const env = { MAMORU_CHAIN_TAIL: 'shadow', ENVIO_HYPERRPC_TOKEN: 'y' }
    expect(chainTailFromEnv(8453, null, {}, env)?.windowBlocks).toBe(72_000n)
    expect(chainTailFromEnv(143, null, {}, env)?.windowBlocks).toBe(48_000n)
    expect(chainTailFromEnv(8453, null, {}, { ...env, MAMORU_CHAIN_TAIL_WINDOW_BLOCKS: '7200' })?.windowBlocks).toBe(7_200n)
    expect(chainTailFromEnv(8453, null, {}, { ...env, MAMORU_CHAIN_TAIL_WINDOW_BLOCKS: '10' })?.windowBlocks).toBe(72_000n)
  })

  test('otto/mamoru#461: MAMORU_CHAIN_TAIL_WINDOW_SECONDS in blocks of the chain; the BLOCKS one wins and both are logged; under an hour warns', () => {
    const run = (chainId: number, env: Record<string, string>) => {
      const logs: string[] = []
      const warns: string[] = []
      const blocks = tailWindowFromEnv(chainId, env, (l) => logs.push(l), (l) => warns.push(l))
      return { blocks, logs, warns }
    }
    let r = run(8453, {})
    expect(r.blocks).toBe(72_000n)
    expect(r.logs).toEqual(['[tail] chain 8453: window 72000 blocks (4.00 h of chain time) from default'])
    expect(r.warns).toEqual([])
    r = run(143, { MAMORU_CHAIN_TAIL_WINDOW_SECONDS: '7200' })
    expect(r.blocks).toBe(24_000n)
    expect(r.logs[0]).toContain('from MAMORU_CHAIN_TAIL_WINDOW_SECONDS')
    r = run(8453, { MAMORU_CHAIN_TAIL_WINDOW_BLOCKS: '72000', MAMORU_CHAIN_TAIL_WINDOW_SECONDS: '600' })
    expect(r.blocks).toBe(72_000n)
    expect(r.logs[0]).toBe('[tail] chain 8453: window 72000 blocks (4.00 h of chain time) from MAMORU_CHAIN_TAIL_WINDOW_BLOCKS; MAMORU_CHAIN_TAIL_WINDOW_SECONDS=600 ignored')
    r = run(8453, { MAMORU_CHAIN_TAIL_WINDOW_BLOCKS: '7200' }) // the old default: 24 min at 200 ms
    expect(r.warns).toEqual(['[tail] chain 8453: window of 7200 blocks keeps 1440 s of chain time, under 3600 s: older reads go back to the providers'])
    r = run(8453, { MAMORU_CHAIN_TAIL_WINDOW_SECONDS: '59' }) // out of range: the default
    expect(r.blocks).toBe(72_000n)
    r = run(31_337, { MAMORU_CHAIN_TAIL_WINDOW_SECONDS: '7200' })
    expect(r.blocks).toBe(7_200n)
    expect(r.logs).toEqual(['[tail] chain 31337: window 7200 blocks (block time unknown) from default; MAMORU_CHAIN_TAIL_WINDOW_SECONDS=7200 ignored: no block time for this chain'])
    // Clamped to the BLOCKS bounds: 7 days of Base is 3,024,000 blocks; 60 s, the least accepted, is in range on both chains.
    r = run(8453, { MAMORU_CHAIN_TAIL_WINDOW_SECONDS: String(7 * 86_400) })
    expect(r.blocks).toBe(1_000_000n)
    expect(r.logs[0]).toContain('604800 s is 3024000 blocks, clamped to 64..1000000')
    r = run(143, { MAMORU_CHAIN_TAIL_WINDOW_SECONDS: '60' })
    expect(r.blocks).toBe(200n)
    expect(r.logs[0]).not.toContain('clamped')
  })

  test('otto/mamoru#461: the saved tail holds the cursor and the selections, never blocks: its size and save time do not grow with the window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tail-store-'))
    const store = fileTailStore(join(dir, 'tail.json'))
    const addr = (i: number) => `0x${i.toString(16).padStart(40, '0')}`
    const topic = (i: number) => `0x${i.toString(16).padStart(64, '0')}`
    // MAX_SELECTIONS (256) selections of 8 addresses and 3 topic slots of 4 each: well past what the operator asks.
    const selections = Array.from({ length: 256 }, (_, i) => ({ address: Array.from({ length: 8 }, (_, j) => addr(i * 8 + j)), topics: [[topic(i)], [topic(i + 1), topic(i + 2), topic(i + 3), topic(i + 4)], [topic(i + 5)]], lastAsked: 1 }))
    const saved = { v: 1 as const, chainId: 8453, number: '40000000', hash: topic(9), savedAt: 1, selections }
    store.save(saved)
    const t0 = performance.now()
    for (let i = 0; i < 20; i++) store.save(saved)
    const ms = (performance.now() - t0) / 20
    const bytes = statSync(join(dir, 'tail.json')).size
    console.log(`[test] tail store: ${bytes} bytes, ${ms.toFixed(2)} ms a save`)
    expect(bytes).toBeLessThan(1_000_000)
    expect(ms).toBeLessThan(50)
    expect(store.load()?.selections.length).toBe(256)
    rmSync(dir, { recursive: true, force: true })
  })
})

// ---- through the proxy ------------------------------------------------------------------------------------------

const UPSTREAM = 'https://base.quiknode.pro/test-key/'
const WITNESS = 'https://base-rpc.publicnode.com'

/** Keyed upstream and a public witness over `c`, counting each method they are asked. */
function providers(c: Chain) {
  const asked: { url: string; method: string }[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const m = JSON.parse(String(init.body))
    asked.push({ url, method: m.method })
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: m.id, result })
    if (m.method === 'eth_chainId') return answer('0x2105')
    if (m.method === 'eth_blockNumber') return answer(hex(c.head))
    if (m.method === 'eth_getBlockByNumber') {
      const t = m.params[0]
      const n = t === 'latest' || t === 'safe' || t === 'finalized' ? c.head - (t === 'latest' ? 0n : 5n) : BigInt(t)
      return answer(n > c.head ? null : { number: hex(n), hash: c.hash(n), parentHash: c.hash(n - 1n) })
    }
    if (m.method === 'eth_getTransactionReceipt') {
      const e = c.entries.find((x) => x.tx === m.params[0])
      return answer(e ? { blockHash: c.hash(e.n), logs: c.entries.filter((x) => x.tx === e.tx).map((x) => c.log(x)) } : null)
    }
    if (m.method === 'eth_getLogs') {
      const f = m.params[0]
      const sel: Selection = { address: [].concat(f.address ?? []).map((a: string) => a.toLowerCase()), topics: (f.topics ?? []).map((t: any) => (t === null ? [] : [].concat(t))) }
      const [from, to] = [BigInt(f.fromBlock), BigInt(f.toBlock)]
      return answer(c.entries.filter((e) => e.n >= from && e.n <= to).map((e) => c.log(e)).filter((l) => matches(sel, l)))
    }
    return answer(null)
  }
  return { asked, fetch, count: (method: string) => asked.filter((a) => a.method === method).length }
}

const stops: (() => void)[] = []
const dirs: string[] = []
afterEach(() => {
  for (const s of stops.splice(0)) s()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function proxyWithTail(c: Chain, mode: 'shadow' | 'on', src = source(c), periodMs = 3_600_000) {
  const p = providers(c)
  const dir = mkdtempSync(join(tmpdir(), 'tail-proxy-'))
  dirs.push(dir)
  const metrics = new RpcMetrics(dir)
  const proxy = startRpcProxy(UPSTREAM, {
    readCache: true,
    chainId: 8453,
    fallbacks: [WITNESS],
    trusted: [],
    logRanges: {},
    headLag: 0n,
    hypersync: null,
    metrics,
    fetch: p.fetch,
    chainTail: { mode, transport: src.t, periodMs, windowBlocks: 7_200n, spot: 0, store: null },
    tailCatchUpMs: 1_000,
  })
  stops.push(proxy.stop)
  const getLogs = async (component: string, from: bigint, to: bigint) =>
    (await (await globalThis.fetch(`${proxy.url}c/${component}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: USDC, topics: [TRANSFER, null, pad(SAFE)], fromBlock: hex(from), toBlock: hex(to) }] }) })).json()) as { result?: any[]; error?: any }
  return { proxy, p, metrics, src, getLogs }
}

describe('through the proxy', () => {
  test('on: a covered eth_getLogs is answered by the tail, its log checked against the receipt, no provider asked for logs', async () => {
    const c = chain(1_000n)
    const { proxy, p, metrics, getLogs } = proxyWithTail(c, 'on')
    // A request catches the tail up only when its last tick began over a second ago.
    await Bun.sleep(1_100)
    // The first request teaches the tail the selection; the providers answer it.
    expect((await getLogs('deposits', 1_000n, 1_000n)).result).toEqual([])
    expect(p.count('eth_getLogs')).toBeGreaterThan(0)
    c.transfer(1_003n)
    c.head = 1_010n
    const before = p.count('eth_getLogs')
    // A few blocks ahead of the tail: it catches up (and is witnessed under safe) before answering.
    const r = await getLogs('deposits', 1_001n, 1_010n)
    expect(r.result?.map((l: any) => l.blockNumber)).toEqual([hex(1_003n)])
    expect(p.count('eth_getLogs')).toBe(before)
    expect(p.count('eth_getTransactionReceipt')).toBe(1)
    // The same range again: no eth_getLogs, and the receipt asked again (its block is above finalized, never cached).
    await getLogs('deposits', 1_001n, 1_010n)
    expect(p.count('eth_getLogs')).toBe(before)
    expect(p.count('eth_getTransactionReceipt')).toBe(2)
    const s = proxy.tail()!
    expect(s.served.requests).toBe(2)
    expect(s.receipts.ok).toBe(2)
    // A covered range without logs asks no provider at all, counted as saved.
    expect((await getLogs('deposits', 1_004n, 1_010n)).result).toEqual([])
    expect(p.count('eth_getLogs')).toBe(before)
    expect(metrics.snapshot().saved.cumulative.deposits?.eth_getLogs?.requests).toBe(1)
  })

  test('shadow: the providers answer every request and the tail is compared with them', async () => {
    const c = chain(1_000n)
    const { proxy, p, getLogs } = proxyWithTail(c, 'shadow', source(c), 30)
    await Bun.sleep(20)
    await getLogs('engine', 1_000n, 1_000n)
    c.transfer(1_002n)
    c.head = 1_004n
    await Bun.sleep(150)
    expect(proxy.tail()!.cursor).toBe('1004')
    const n = p.count('eth_getLogs')
    const r = await getLogs('engine', 1_001n, 1_004n)
    expect(r.result?.length).toBe(1)
    expect(p.count('eth_getLogs')).toBeGreaterThan(n)
    expect(proxy.tail()!.shadow).toEqual({ match: 1, mismatch: 0 })
    expect(proxy.tail()!.served.requests).toBe(0)
    // Ahead of the tail: not compared, counted as such.
    c.head = 1_100n
    await getLogs('engine', 1_090n, 1_100n)
    expect(proxy.tail()!.uncovered.ahead).toBeGreaterThan(0)
  })

  test('on, with the source refusing the token (403): every request goes to the providers', async () => {
    const c = chain(1_000n)
    const src = source(c, { fail: () => new TailError('access', 'refused', 403) })
    const { proxy, p, getLogs } = proxyWithTail(c, 'on', src)
    await Bun.sleep(20)
    c.transfer(1_000n)
    const r = await getLogs('review', 1_000n, 1_000n)
    expect(r.result?.length).toBe(1)
    const r2 = await getLogs('review', 1_000n, 1_000n)
    expect(r2.result?.length).toBe(1)
    expect(p.count('eth_getLogs')).toBeGreaterThanOrEqual(2)
    expect(proxy.tail()!.state).toBe('no_access')
    expect(proxy.tail()!.served.requests).toBe(0)
  })
})

// otto/mamoru#501: funding's watch of a Safe. The tail tells a listener the logs it reads (advance and backfill) and
// every reorg; `watching` says whether everything a selection selects after a block reaches the listener.
describe('listeners and watching', () => {
  test('the logs a tick reads are told once, only those some selection asks for', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    const told: string[] = []
    tail.onLogs((e) => {
      if (!e.reorg) for (const l of e.logs) told.push(`${Number(l.blockNumber)}:${l.topics[2]}`)
    })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.transfer(1_002n)
    c.transfer(1_003n, OTHER)
    c.head = 1_004n
    await tail.tick()
    expect(told).toEqual([`1002:${pad(SAFE)}`])
    // Nothing new: nothing told again.
    await tail.tick()
    expect(told.length).toBe(1)
  })

  test('a backfill tells the logs it reads', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    tail.learn({ address: [OTHER], topics: [] }, 1_001n)
    await tail.tick()
    c.transfer(1_003n)
    c.head = 1_006n
    await tail.tick()
    const told: number[] = []
    tail.onLogs((e) => {
      if (!e.reorg) for (const l of e.logs) told.push(Number(l.blockNumber))
    })
    // Asked from 1_002 after the tail passed it: the next ticks read the new blocks, then backfill 1_002..1_006.
    tail.learn(toSafe, 1_002n)
    c.head = 1_007n
    for (let i = 0; i < 3; i++) await tail.tick()
    expect(told).toContain(1003)
    expect(tail.watching(toSafe, 1_002n)).toBe(true)
  })

  test('a reorg is told; a listener that throws changes nothing of the tail', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    let reorgs = 0
    tail.onLogs(() => {
      throw new Error('listener down')
    })
    tail.onLogs((e) => {
      if (e.reorg) reorgs++
    })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.transfer(1_003n)
    c.head = 1_004n
    await tail.tick()
    const before = reorgs
    c.reorg(1_003n, 'b')
    c.head = 1_005n
    await tail.tick()
    expect(reorgs).toBeGreaterThan(before)
    await tail.tick()
    expect(tail.stats().cursor).toBe('1005')
  })

  test('watching: from the block the selection was first read at up to the cursor; not ahead of it, when stalled, unwitnessed or stopped', async () => {
    const c = chain(1_000n)
    const { tail, advance } = tailOver(c, { periodMs: 10_000 })
    expect(tail.watching(toSafe, 1_001n)).toBe(false)
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_002n
    await tail.tick()
    expect(tail.watching(toSafe, 1_001n)).toBe(true)
    expect(tail.reached()).toBe(1_002n)
    // A block the tail has not reached yet: not until it does.
    expect(tail.watching(toSafe, 1_003n)).toBe(false)
    // Before the selection was read, and a selection never asked for, are not.
    expect(tail.watching(toSafe, 999n)).toBe(false)
    expect(tail.watching({ address: [OTHER], topics: [] }, 1_001n)).toBe(false)
    // No progress for longer than three periods (60 s at least).
    advance(61_000)
    expect(tail.watching(toSafe, 1_001n)).toBe(false)
    c.head = 1_003n
    await tail.tick()
    expect(tail.watching(toSafe, 1_001n)).toBe(true)
    tail.halt('test')
    expect(tail.watching(toSafe, 1_001n)).toBe(false)
  })
})

describe('listeners and watching (2)', () => {
  test('without a witness within WITNESS_STALE_MS, not watching', async () => {
    const c = chain(1_000n)
    let keyed = true
    const { tail, advance } = tailOver(c, { periodMs: 10_000, keyedHash: (n) => (keyed ? c.hash(n) : null) })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_002n
    await tail.tick()
    expect(tail.watching(toSafe, 1_001n)).toBe(true)
    keyed = false
    for (let i = 0; i < 5; i++) {
      advance(50_000)
      c.head += 1n
      await tail.tick()
    }
    expect(tail.watching(toSafe, 1_001n)).toBe(false)
  })

  test('learn with evict false never pushes out a selection; asked again it keeps its coverage', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c, { maxSelections: 1 })
    expect(tail.learn(toSafe, 1_001n)).toBe(true)
    expect(tail.learn({ address: [OTHER], topics: [] }, 1_001n, { evict: false })).toBe(false)
    await tail.tick()
    c.head = 1_002n
    await tail.tick()
    expect(tail.watching(toSafe, 1_001n)).toBe(true)
    // Asked again from an older block: nothing is read again, its coverage stands.
    expect(tail.learn(toSafe, 900n, { evict: false })).toBe(true)
    expect(tail.watching(toSafe, 1_001n)).toBe(true)
    expect(tail.stats().selections).toBe(1)
  })

  test('a restart at the head is told as a reorg and nothing is watched until read again', async () => {
    const c = chain(1_000n)
    const { tail } = tailOver(c)
    let reorgs = 0
    tail.onLogs((e) => {
      if (e.reorg) reorgs++
    })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_002n
    await tail.tick()
    const before = reorgs
    ;(tail as unknown as { restart(): void }).restart()
    expect(reorgs).toBe(before + 1)
    expect(tail.watching(toSafe, 1_001n)).toBe(false)
  })
})
