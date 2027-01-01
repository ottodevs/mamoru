// otto/mamoru#500: the chain tail over HyperSync's /query. Parity with the HyperRPC transport on a recorded range of
// Base (fixtures/chain-tail: one HyperSync answer and the JSON-RPC answers of a public node for the same blocks), the
// tail's safety rules on this source (reorgs, a short read, one view per answer), its own share of the token's minute,
// and the fallback to the RPC providers on 429, 403 and timeouts.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChainTail, TAIL_HYPERSYNC_RPM, TailError, chainTailFromEnv, fallbackTransport, hyperRpcTransport, hyperSyncTailTransport, matches, tailSourceFromEnv, type TailTransport } from '../src/chain-tail.ts'
import { MinuteLimiter, hypersyncAccessSnapshot, hypersyncDead, markHyperSyncDead, resetHyperSyncAccess, rpmFromEnv, setHyperSyncAlertSink, sameLogs, type RpcLog, type Selection } from '../src/hypersync.ts'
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
const HS = 'https://8453.hypersync.xyz'
const TOKEN = 'test-token-not-real'

// ---- a chain and a HyperSync over it -------------------------------------------------------------------------

type Entry = { n: bigint; idx: number; tx: string; to: string }
function chain(head: bigint) {
  const c = {
    head,
    branch: new Map<bigint, string>(),
    entries: [] as Entry[],
    hash: (n: bigint) => word(c.branch.get(n) ?? 'a', n),
    transfer(n: bigint, to = SAFE, idx = 0) {
      c.entries.push({ n, idx, to, tx: word(c.branch.get(n) === undefined ? 'c' : 'd', n * 10n + BigInt(idx)) })
    },
    rpcLog(e: Entry): RpcLog {
      return { address: USDC, topics: [TRANSFER, pad(OTHER), pad(e.to)], data: '0x01', blockNumber: hex(e.n), blockHash: c.hash(e.n), transactionHash: e.tx, transactionIndex: '0x0', logIndex: hex(e.idx), removed: false }
    },
    reorg(k: bigint, b: string) {
      for (let n = k; n <= c.head + 64n; n++) c.branch.set(n, b)
      c.entries = c.entries.filter((e) => e.n < k)
    },
  }
  return c
}
type Chain = ReturnType<typeof chain>

/**
 * HyperSync over `c`: GET /height and POST /query (to_block exclusive, include_all_blocks, logs ORed by selection).
 * `page`: most blocks one answer reads; `archiveLag`: the archive ends that many blocks under the head; `fail`: an HTTP
 * status (with headers) instead of an answer; `tamper`: changes an answer before it is sent.
 */
function hyperSync(c: Chain, o: { page?: bigint; archiveLag?: bigint; fail?: () => { status: number; headers?: Record<string, string> } | null; tamper?: (j: any) => void } = {}) {
  const queries: any[] = []
  let heights = 0
  const fetch = async (url: string, init: RequestInit) => {
    const f = o.fail?.()
    if (f) return new Response('no', { status: f.status, headers: f.headers ?? {} })
    if (url === `${HS}/height`) {
      heights++
      return Response.json({ height: Number(c.head) })
    }
    expect(url).toBe(`${HS}/query`)
    expect(new Headers(init.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
    const q = JSON.parse(String(init.body))
    queries.push(q)
    const archive = c.head - (o.archiveLag ?? 0n)
    const from = BigInt(q.from_block)
    let last = q.to_block === undefined ? archive : BigInt(q.to_block) - 1n
    if (last > archive) last = archive
    if (o.page !== undefined && last - from + 1n > o.page) last = from + o.page - 1n
    const blocks = []
    for (let n = from; n <= last; n++) blocks.push({ number: Number(n), hash: c.hash(n), parent_hash: c.hash(n - 1n), timestamp: hex(1_700_000_000n + n * 2n) })
    const sels: Selection[] = (q.logs ?? []).map((s: any) => ({ address: s.address, topics: s.topics }))
    const logs = c.entries
      .filter((e) => e.n >= from && e.n <= last)
      .map((e) => c.rpcLog(e))
      .filter((l) => sels.some((s) => matches(s, l)))
      .map((l) => ({ block_number: Number(BigInt(l.blockNumber)), block_hash: l.blockHash, transaction_hash: l.transactionHash, transaction_index: 0, log_index: Number(BigInt(l.logIndex)), address: l.address, data: l.data, topic0: l.topics[0], topic1: l.topics[1], topic2: l.topics[2], removed: false }))
    const j: any = {
      data: [{ blocks, logs }],
      archive_height: Number(archive),
      next_block: Number(last + 1n),
      total_execution_time: 1,
      rollback_guard: last >= from ? { block_number: Number(last), timestamp: 1, hash: c.hash(last), first_block_number: Number(from), first_parent_hash: c.hash(from - 1n) } : null,
    }
    o.tamper?.(j)
    return Response.json(j)
  }
  return { fetch, queries, heights: () => heights }
}

function transportOver(c: Chain, o: Parameters<typeof hyperSync>[1] & { rpm?: number; alsoPause?: MinuteLimiter; now?: () => number } = {}) {
  const hs = hyperSync(c, o)
  const limiter = new MinuteLimiter(o.rpm ?? 60)
  const counted: Record<string, number> = {}
  const t = hyperSyncTailTransport({ url: HS, token: TOKEN, limiter, alsoPause: o.alsoPause ?? null, fetch: hs.fetch, now: o.now, onRequest: (m, n) => (counted[m] = (counted[m] ?? 0) + n) })
  return { t, hs, limiter, counted }
}

function tailOver(c: Chain, t: TailTransport, o: Partial<ConstructorParameters<typeof ChainTail>[0]> = {}) {
  let now = 1_000_000
  const tail = new ChainTail({ chainId: 8453, mode: 'shadow', transport: t, keyed: { hash: async (n) => c.hash(n), safe: async () => c.head }, now: () => now, ...o })
  return { tail, advance: (ms: number) => (now += ms), now: () => now }
}

// ---- parity on a recorded range ------------------------------------------------------------------------------

const FIX = join(import.meta.dir, 'fixtures/chain-tail')

describe('parity with the HyperRPC transport (recorded Base blocks)', () => {
  test('the same logs, the same headers and the same block times for one range and selection', async () => {
    const hsAnswer = JSON.parse(readFileSync(join(FIX, 'hypersync-base.json'), 'utf8'))
    const rpc = JSON.parse(readFileSync(join(FIX, 'rpc-base.json'), 'utf8')) as any[]
    const from = BigInt(rpc[0].result.number)
    const to = BigInt(rpc[1].result.number)
    const sel: Selection = { address: [USDC], topics: [[TRANSFER]] }
    const sent: any[] = []
    const hsT = hyperSyncTailTransport({
      url: HS,
      token: TOKEN,
      limiter: new MinuteLimiter(60),
      fetch: async (_url, init) => {
        sent.push(JSON.parse(String(init.body)))
        return Response.json(hsAnswer)
      },
    })
    const rpcT = hyperRpcTransport({
      url: 'https://8453.rpc.hypersync.xyz',
      token: TOKEN,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body))
        const out = (Array.isArray(body) ? body : [body]).map((m: any) => {
          const r = m.method === 'eth_getLogs' ? rpc[2] : rpc.find((x) => x.result?.number && BigInt(x.result.number) === BigInt(m.params[0]))
          return { jsonrpc: '2.0', id: m.id, result: r.result }
        })
        return Response.json(Array.isArray(body) ? out : out[0])
      },
    })
    const a = await hsT.read([sel], from, to, [from, to])
    const b = await rpcT.read([sel], from, to, [from, to])
    expect(sent[0]).toMatchObject({ from_block: Number(from), to_block: Number(to + 1n), include_all_blocks: true, logs: [{ address: [USDC], topics: [[TRANSFER]] }] })
    expect(a.logs.length).toBeGreaterThan(10)
    expect(a.to).toBeUndefined()
    expect(sameLogs(a.logs, b.logs)).toBe(true)
    // Field by field, block time included (deposits date themselves by it), in chain order.
    expect(a.logs).toEqual(b.logs)
    expect([...a.headers]).toEqual([...b.headers])
  })
})

// ---- the tail on HyperSync -----------------------------------------------------------------------------------

describe('the tail on HyperSync', () => {
  test('one /query a tick and no head header: the free /height gives the head, the read the headers', async () => {
    const c = chain(1_000n)
    const { t, hs, counted } = transportOver(c)
    const { tail } = tailOver(c, t)
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    const before = hs.queries.length
    c.head = 1_005n
    c.transfer(1_003n)
    await tail.tick()
    expect(hs.queries.length - before).toBe(1)
    expect(tail.stats().cursor).toBe('1005')
    expect(tail.answer(toSafe, 1_001n, 1_005n)).toEqual([{ ...c.rpcLog(c.entries[0]!), blockTimestamp: hex(1_700_000_000n + 1_003n * 2n) }])
    expect(counted.eth_getLogs).toBe(1)
    // No new block: /height only, nothing counted against the minute.
    const q = hs.queries.length
    await tail.tick()
    expect(hs.queries.length).toBe(q)
  })

  test('a reorg: the block after the cursor names another parent; the tail steps back with header queries and reads the new branch', async () => {
    const c = chain(1_000n)
    const { t } = transportOver(c)
    const { tail } = tailOver(c, t)
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_004n
    c.transfer(1_003n)
    await tail.tick()
    expect((tail.answer(toSafe, 1_001n, 1_004n) as RpcLog[]).length).toBe(1)
    c.reorg(1_003n, 'b')
    c.head = 1_006n
    c.transfer(1_005n)
    await tail.tick()
    expect(tail.stats().reorgs).toBe(1)
    await tail.tick()
    const got = tail.answer(toSafe, 1_001n, 1_006n) as RpcLog[]
    expect(got.map((l) => l.blockHash)).toEqual([c.hash(1_005n)])
    expect(tail.stats().cursor).toBe('1006')
  })

  test('a read cut short (archive behind, or a page) moves the cursor only to the last block read', async () => {
    const c = chain(1_000n)
    const { t } = transportOver(c, { page: 3n })
    const { tail } = tailOver(c, t)
    await tail.tick()
    // The head query was paged too: the tail started at the last block its answer held.
    const start = BigInt(tail.stats().cursor!)
    tail.learn(toSafe, start + 1n)
    c.head = 1_010n
    c.transfer(1_009n)
    await tail.tick()
    expect(tail.stats().cursor).toBe(String(start + 3n))
    expect(tail.answer(toSafe, start + 1n, start + 5n)).toBe('ahead')
    for (let i = 0; i < 5; i++) await tail.tick()
    expect(tail.stats().cursor).toBe('1010')
    expect((tail.answer(toSafe, start + 1n, 1_010n) as RpcLog[]).length).toBe(1)
  })

  test('the archive behind the cursor: no progress and no error', async () => {
    const c = chain(1_000n)
    const lag = { v: 0n }
    const hs = hyperSync(c, {})
    const t = hyperSyncTailTransport({
      url: HS,
      token: TOKEN,
      limiter: new MinuteLimiter(60),
      fetch: (u, i) => {
        // /height says a block more than the query servers have.
        if (u.endsWith('/height')) return Promise.resolve(Response.json({ height: Number(c.head + lag.v) }))
        return hs.fetch(u, i)
      },
    })
    const { tail } = tailOver(c, t)
    await tail.tick()
    lag.v = 2n
    await tail.tick()
    expect(tail.stats().cursor).toBe('1000')
    expect(tail.stats().state).toBe('running')
  })

  test('a backfill cut short covers a selection only up to the last block it read', async () => {
    const c = chain(1_000n)
    const { t } = transportOver(c)
    const { tail } = tailOver(c, t, { windowBlocks: 7_200n })
    await tail.tick()
    c.head = 1_020n
    await tail.tick()
    // Asked from 1,001 once the tail is at 1,020: a backfill of 1,001 to 1,020.
    c.transfer(1_002n)
    tail.learn(toSafe, 1_001n)
    c.head = 1_021n
    await tail.tick()
    // The next read gives the backfill only part of its range.
    const short = hyperSyncTailTransport({ url: HS, token: TOKEN, limiter: new MinuteLimiter(60), fetch: hyperSync(c, { page: 4n }).fetch })
    const real = (tail as any).o.transport
    ;(tail as any).o.transport = short
    await tail.tick()
    expect(tail.answer(toSafe, 1_001n, 1_021n)).toBe('filter')
    ;(tail as any).o.transport = real
    await tail.tick()
    expect((tail.answer(toSafe, 1_001n, 1_021n) as RpcLog[]).length).toBe(1)
  })

  test('one view per answer: a broken parent link, a log with another block hash, or a guard other than the blocks is no answer', async () => {
    const c = chain(1_000n)
    c.transfer(998n)
    const cases: ((j: any) => void)[] = [
      (j) => (j.data[0].blocks[1].parent_hash = word('f', 1)),
      (j) => (j.data[0].logs[0].block_hash = word('f', 2)),
      (j) => (j.rollback_guard.hash = word('f', 3)),
      // A block of the range left out: nothing is checked by its absence.
      (j) => j.data[0].blocks.splice(2, 1),
      (j) => (j.data = 'nothing'),
      (j) => delete j.next_block,
    ]
    for (const tamper of cases) {
      const { t } = transportOver(c, { tamper })
      await expect(t.read([toSafe], 996n, 1_000n, [996n, 1_000n])).rejects.toMatchObject({ kind: 'answer' })
    }
  })

  test('a rollback asks every probe in one answer', async () => {
    const c = chain(1_000n)
    const { t, hs } = transportOver(c)
    const { tail } = tailOver(c, t)
    await tail.tick()
    for (let h = 1_001n; h <= 1_006n; h++) {
      c.head = h
      await tail.tick()
    }
    c.reorg(1_005n, 'b')
    c.head = 1_008n
    const q = hs.queries.length
    await tail.tick()
    // The read that found it, and one header query for the probes.
    expect(hs.queries.length - q).toBe(2)
    expect(tail.stats().reorgs).toBe(1)
    await tail.tick()
    expect(tail.stats().cursor).toBe('1008')
  })

  test('a rollback cut short by the budget keeps the tail out of service until it ends', async () => {
    const c = chain(1_000n)
    let now = 5_000_000
    const { t } = transportOver(c, { now: () => now })
    const { tail, advance } = tailOver(c, t, { now: () => now })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_003n
    await tail.tick()
    c.head = 1_005n
    await tail.tick()
    c.reorg(1_004n, 'b')
    c.head = 1_006n
    // A share of one a minute: the read that finds the reorg takes it, the probes find none left.
    const spend = new MinuteLimiter(1)
    const tight = hyperSyncTailTransport({ url: HS, token: TOKEN, limiter: spend, now: () => now, fetch: hyperSync(c).fetch })
    ;(tail as any).o.transport = tight
    await tail.tick()
    expect(tail.stats().errors.budget).toBe(1)
    expect(tail.answer(toSafe, 1_001n, 1_003n)).toBe('not_running')
    // The next tick resumes the rollback first (one request); until it ends nothing is answered.
    now += 61_000
    advance(61_000)
    await tail.tick()
    expect(tail.stats().cursor).toBe('1003')
    expect(tail.stats().state).toBe('running')
    now += 61_000
    advance(61_000)
    await tail.tick()
    expect(tail.stats().cursor).toBe('1006')
    expect(tail.stats().state).toBe('running')
    expect(tail.stats().reorgs).toBe(1)
  })

  test('a selection asked from further back than one answer can tie to the cursor is covered from its first read on', async () => {
    const c = chain(100_000n)
    const { t } = transportOver(c)
    const { tail } = tailOver(c, t, { windowBlocks: 50_000n })
    await tail.tick()
    c.head = 109_500n
    // Advance in reads of at most MAX_READ_BLOCKS.
    for (let i = 0; i < 3; i++) await tail.tick()
    expect(tail.stats().cursor).toBe('109500')
    c.transfer(109_499n)
    // Asked from far back: beyond what one HyperSync answer ties to the cursor, so only from the first read on.
    tail.learn(toSafe, 100_100n)
    c.head = 109_501n
    await tail.tick()
    await tail.tick()
    expect(tail.answer(toSafe, 100_100n, 109_501n)).toBe('filter')
    expect((tail.answer(toSafe, 109_501n, 109_501n) as RpcLog[]).length).toBe(0)
  })

  test('a rollback whose one-answer header query is unusable asks the probes one by one', async () => {
    const c = chain(1_000n)
    let pageHeaders = false
    const hs = hyperSync(c, {})
    const t = hyperSyncTailTransport({
      url: HS,
      token: TOKEN,
      limiter: new MinuteLimiter(60),
      fetch: async (u, i) => {
        const q = u.endsWith('/query') ? JSON.parse(String(i.body)) : null
        // A headers-only query over more than one block answers a page of one block.
        if (pageHeaders && q && !q.logs && q.to_block - q.from_block > 1) return hyperSync(c, { page: 1n }).fetch(u, i)
        return hs.fetch(u, i)
      },
    })
    const { tail } = tailOver(c, t)
    await tail.tick()
    for (let h = 1_001n; h <= 1_006n; h++) {
      c.head = h
      await tail.tick()
    }
    pageHeaders = true
    c.reorg(1_005n, 'b')
    c.head = 1_008n
    await tail.tick()
    expect(tail.stats().state).toBe('running')
    await tail.tick()
    expect(tail.stats().cursor).toBe('1008')
  })

  test('a backfill cut short before the cursor every time is given up after a few reads', async () => {
    const c = chain(1_000n)
    const { t } = transportOver(c)
    const { tail } = tailOver(c, t)
    await tail.tick()
    c.head = 1_020n
    await tail.tick()
    c.transfer(1_002n)
    tail.learn(toSafe, 1_001n)
    c.head = 1_021n
    await tail.tick()
    const paged = hyperSync(c, { page: 4n })
    ;(tail as any).o.transport = hyperSyncTailTransport({ url: HS, token: TOKEN, limiter: new MinuteLimiter(60), fetch: paged.fetch })
    const before = tail.stats().inconsistent
    for (let i = 0; i < 6; i++) await tail.tick()
    // Two reads retried, the third gives up; no backfill read after it.
    expect(tail.stats().inconsistent - before).toBe(3)
    expect(paged.queries.filter((q) => q.from_block === 1_001).length).toBe(3)
    // Given up: covered only from the block the tail first read it at, never the backfilled blocks.
    expect(tail.answer(toSafe, 1_001n, 1_021n)).toBe('filter')
    expect(tail.answer(toSafe, 1_022n, 1_022n)).not.toBe('filter')
  })

  test('a header outside the read comes in the same answer while the span is small', async () => {
    const c = chain(10_000n)
    const { t, hs } = transportOver(c)
    const r = await t.read([toSafe], 9_000n, 9_100n, [10_000n])
    expect(hs.queries.length).toBe(1)
    expect(hs.queries[0]).toMatchObject({ from_block: 9_000, to_block: 10_001 })
    expect(r.headers.get(10_000n)?.hash).toBe(c.hash(10_000n))
    // The logs are only the read's own range.
    expect(r.to).toBeUndefined()
  })
})

// ---- the tail's share of the minute, 429, 403, timeouts --------------------------------------------------------

describe('rate limits and fallback', () => {
  test('its own share: past it nothing is sent (budget); what the tail holds still answers, and it reads again once a request frees up', async () => {
    const c = chain(1_000n)
    let now = 5_000_000
    const { t, hs, limiter } = transportOver(c, { rpm: 2, now: () => now })
    const { tail, advance } = tailOver(c, t, { now: () => now })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    c.head = 1_002n
    await tail.tick()
    expect(limiter.room(now)).toBe(0)
    expect(tail.near(1_003n, toSafe, 1_001n)).toBe(false)
    const q = hs.queries.length
    c.head = 1_004n
    await tail.tick()
    expect(hs.queries.length).toBe(q)
    expect(tail.stats().errors.budget).toBe(1)
    expect(tail.answer(toSafe, 1_001n, 1_002n)).toEqual([])
    expect(tail.answer(toSafe, 1_001n, 1_004n)).toBe('ahead')
    now += 60_001
    advance(60_001)
    await tail.tick()
    expect(tail.stats().state).toBe('running')
    expect(tail.stats().cursor).toBe('1004')
  })

  test('a catch-up is started only with a request to spare for the next tick', async () => {
    const c = chain(1_000n)
    const now = 5_000_000
    const { t } = transportOver(c, { rpm: 3, now: () => now })
    const { tail } = tailOver(c, t, { now: () => now })
    await tail.tick()
    c.head = 1_001n
    await tail.tick()
    expect(t.room!()).toBe(1)
    expect(tail.near(1_002n, toSafe, 1_001n)).toBe(false)
  })

  test('otto/mamoru#614: beside the loop at three ticks a minute of four, a request a period of blocks ahead still catches up', async () => {
    const c = chain(1_000n)
    let now = 5_000_000
    const { t, hs } = transportOver(c, { rpm: TAIL_HYPERSYNC_RPM, now: () => now })
    const { tail } = tailOver(c, t, { now: () => now, periodMs: 20_000 })
    tail.learn(toSafe, 1_001n)
    const at = async (ms: number, head: bigint) => {
      now = 5_000_000 + ms
      c.head = head
      await tail.tick()
    }
    await at(0, 1_000n)
    await at(20_000, 1_100n)
    await at(40_000, 1_200n)
    now = 5_000_000 + 55_000
    // One request free now; the loop's next tick, a period after this one, has its own.
    expect(t.room!()).toBe(1)
    expect(t.room!(20_000)).toBe(2)
    // Base makes a block every 0.2 s: 75 in the 15 s since the last tick, more than the 64 blocks it used to wait for.
    expect(tail.near(1_275n, toSafe, 1_001n)).toBe(true)
    // Two periods ahead at most.
    expect(tail.near(1_400n, toSafe, 1_001n)).toBe(true)
    expect(tail.near(1_401n, toSafe, 1_001n)).toBe(false)
    c.head = 1_275n
    const q = hs.queries.length
    await tail.catchUp(2_500)
    expect(hs.queries.length).toBe(q + 1)
    expect(tail.stats().cursor).toBe('1275')
    // The share is spent: the next request ahead goes to the providers, and the loop's tick still has its request.
    now += 3_000
    expect(tail.near(1_290n, toSafe, 1_001n)).toBe(false)
    await at(75_000, 1_375n)
    expect(tail.stats().errors.budget).toBe(0)
    expect(tail.stats().cursor).toBe('1375')
  })

  test('otto/mamoru#614: no catch-up for a request the tail would not answer with its cursor there', async () => {
    const c = chain(1_000n)
    let now = 5_000_000
    const { t } = transportOver(c, { rpm: TAIL_HYPERSYNC_RPM, now: () => now })
    const { tail } = tailOver(c, t, { now: () => now, periodMs: 20_000 })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    now += 20_000
    c.head = 1_100n
    await tail.tick()
    now += 5_000
    expect(tail.near(1_120n, toSafe, 1_001n)).toBe(true)
    // Below the window: the providers answer it whatever the cursor says.
    expect(tail.near(1_120n, toSafe, 10n)).toBe(false)
    // A selection the tail never read.
    expect(tail.near(1_120n, { ...toSafe, address: [`0x${'9'.repeat(40)}`] } as Selection, 1_001n)).toBe(false)
  })

  test('otto/mamoru#614: catch-ups right after a pause leave every later tick of the loop its request', async () => {
    const c = chain(1_000n)
    let now = 5_000_000
    const { t } = transportOver(c, { rpm: TAIL_HYPERSYNC_RPM, now: () => now })
    const { tail } = tailOver(c, t, { now: () => now, periodMs: 20_000 })
    tail.learn(toSafe, 1_001n)
    await tail.tick()
    now += 20_000
    c.head = 1_001n
    await tail.tick()
    // A minute and more with nothing sent (a 429), then the loop goes on with its whole share free.
    now += 70_000
    c.head = 1_002n
    await tail.tick()
    let next = now + 20_000
    let caught = 0
    // A request every 2 s for four minutes, the loop beside it as `catchUp` moves it.
    for (let i = 0; i < 120; i++) {
      now += 2_000
      c.head = 1_002n + BigInt(i + 1) * 10n
      if (now >= next) {
        await tail.tick()
        next = now + 20_000
      }
      if (tail.near(c.head, toSafe, 1_001n)) {
        await tail.catchUp(2_500)
        next = now + 20_000
        caught++
      }
    }
    expect(caught).toBeGreaterThan(2)
    expect(tail.stats().errors.budget).toBe(0)
  })

  test('otto/mamoru#614: a rollback cut short by the budget is tried again when a request frees up, and stop() drops it', async () => {
    const c = chain(1_000n)
    let now = 5_000_000
    const { t } = transportOver(c, { rpm: TAIL_HYPERSYNC_RPM, now: () => now })
    const { tail } = tailOver(c, t, { now: () => now, periodMs: 20_000 })
    const set = globalThis.setTimeout
    const clear = globalThis.clearTimeout
    const once = new Map<number, number>()
    let id = 0
    tail.run()
    await tail.tick()
    for (const h of [1_010n, 1_020n]) {
      now += 15_000
      c.head = h
      await tail.tick()
    }
    globalThis.setTimeout = ((_fn: () => void, ms: number) => (once.set(++id, ms), id)) as never
    globalThis.clearTimeout = ((k: number) => void once.delete(k)) as never
    try {
      now += 15_000
      c.reorg(1_015n, 'b')
      c.head = 1_030n
      // The last request of the minute finds the reorg; its headers have none left.
      await tail.tick()
      expect(tail.stats().state).toBe('error')
      // The first request was 45 s ago: a slot in 15 s.
      expect([...once.values()]).toEqual([15_000])
      tail.stop()
      expect(once.size).toBe(0)
    } finally {
      globalThis.setTimeout = set
      globalThis.clearTimeout = clear
      tail.stop()
    }
  })

  test('otto/mamoru#614: a catch-up stands for the loop\'s next tick, which starts a whole period later', async () => {
    const c = chain(1_000n)
    let now = 5_000_000
    const { t } = transportOver(c, { rpm: TAIL_HYPERSYNC_RPM, now: () => now })
    const { tail } = tailOver(c, t, { now: () => now, periodMs: 20_000 })
    const set = globalThis.setInterval
    const clear = globalThis.clearInterval
    const live = new Map<number, number>()
    let id = 0
    globalThis.setInterval = ((_fn: () => void, ms: number) => (live.set(++id, ms), id)) as never
    globalThis.clearInterval = ((k: number) => void live.delete(k)) as never
    try {
      // Not running: a catch-up starts no loop.
      await tail.catchUp(2_500)
      expect(live.size).toBe(0)
      tail.run()
      expect([...live]).toEqual([[1, 20_000]])
      await tail.tick()
      now += 10_000
      c.head = 1_050n
      await tail.catchUp(2_500)
      expect([...live]).toEqual([[2, 20_000]])
      // Too soon after the last: nothing is sent and the loop is left alone.
      now += 500
      await tail.catchUp(2_500)
      expect([...live]).toEqual([[2, 20_000]])
      tail.stop()
      expect(live.size).toBe(0)
    } finally {
      globalThis.setInterval = set
      globalThis.clearInterval = clear
    }
  })

  test('429: the tail pauses for x-ratelimit-reset, and the proxy and backfill share is paused with it', async () => {
    const c = chain(1_000n)
    let limited = false
    const other = new MinuteLimiter(6)
    let now = 5_000_000
    const { t } = transportOver(c, { fail: () => (limited ? { status: 429, headers: { 'x-ratelimit-reset': '24' } } : null), alsoPause: other, now: () => now })
    const { tail, advance } = tailOver(c, t, { now: () => now })
    await tail.tick()
    limited = true
    c.head = 1_002n
    await tail.tick()
    expect(tail.stats().state).toBe('rate')
    expect(other.paused(now + 23_000)).toBe(true)
    expect(other.paused(now + 25_000)).toBe(false)
    limited = false
    now += 24_001
    advance(24_001)
    await tail.tick()
    expect(tail.stats().cursor).toBe('1002')
  })

  test('403 and timeouts are classified; nothing about the token is in an error', async () => {
    const c = chain(1_000n)
    setHyperSyncAlertSink(() => {})
    const { t } = transportOver(c, { fail: () => ({ status: 403 }) })
    const e = await t.read([toSafe], 1n, 2n, []).catch((x) => x)
    expect(e).toBeInstanceOf(TailError)
    expect(e.kind).toBe('access')
    expect(String(e.message).includes(TOKEN)).toBe(false)
    // The refusal marks the token dead (otto/mamoru#606); a timeout is read against a live one.
    resetHyperSyncAccess()
    const slow = hyperSyncTailTransport({ url: HS, token: TOKEN, limiter: new MinuteLimiter(60), timeoutMs: 20, fetch: (_u, init) => new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(Object.assign(new Error('t'), { name: 'TimeoutError' })))) })
    await expect(slow.head()).rejects.toMatchObject({ kind: 'timeout' })
    expect(hypersyncDead(TOKEN)).toBe(false)
  })

  test('a refused token (otto/mamoru#606) marks HyperSync dead for the process, raises one alert, and sends nothing after', async () => {
    const alerts: string[] = []
    setHyperSyncAlertSink((l) => alerts.push(l))
    const c = chain(1_000n)
    const { t } = transportOver(c, { fail: () => ({ status: 401 }) })
    const first = await t.read([toSafe], 1n, 2n, []).catch((x) => x)
    expect(first.kind).toBe('access')
    expect(hypersyncDead(TOKEN)).toBe(true)
    let sent = 0
    const after = hyperSyncTailTransport({ url: HS, token: TOKEN, limiter: new MinuteLimiter(60), fetch: async () => (sent++, new Response('{}')) })
    for (const f of [() => after.head(), () => after.read([toSafe], 1n, 2n, [])]) expect(((await f().catch((x: TailError) => x)) as TailError).kind).toBe('access')
    markHyperSyncDead(TOKEN, 403)
    expect(sent).toBe(0)
    expect(alerts.length).toBe(1)
    expect(hypersyncAccessSnapshot().dead).toBe(true)
  })

  test('HyperRPC sends nothing for a dead token, and a bare HyperRPC 403 does not mark it dead (otto/mamoru#606)', async () => {
    let sent = 0
    const rpc = hyperRpcTransport({ url: 'https://8453.rpc.hypersync.xyz', token: TOKEN, fetch: async () => (sent++, new Response('no', { status: 403 })) })
    expect(((await rpc.head().catch((x: TailError) => x)) as TailError).kind).toBe('access')
    expect(sent).toBe(1)
    expect(hypersyncDead(TOKEN)).toBe(false)
    markHyperSyncDead(TOKEN, 401)
    expect(((await rpc.head().catch((x: TailError) => x)) as TailError).kind).toBe('access')
    expect(sent).toBe(1)
  })

  test('auto: HyperRPC refused (403) reads from HyperSync from then on', async () => {
    const c = chain(1_000n)
    const rpc = hyperRpcTransport({ url: 'https://8453.rpc.hypersync.xyz', token: TOKEN, fetch: async () => new Response('no', { status: 403 }) })
    const { t: hs } = transportOver(c)
    const t = fallbackTransport(rpc, hs)
    expect(t.label).toBe('hyperrpc')
    expect(t.height).toBeUndefined()
    expect((await t.head()).number).toBe(1_000n)
    expect(t.label).toBe('hypersync')
    expect(typeof t.height).toBe('function')
  })
})

// ---- through the proxy: the providers answer when HyperSync does not ----------------------------------------

const UPSTREAM = 'https://base.quiknode.pro/test-key/'
const WITNESS = 'https://base-rpc.publicnode.com'
const stops: (() => void)[] = []
const dirs: string[] = []
beforeEach(() => {
  resetHyperSyncAccess()
  setHyperSyncAlertSink(() => {})
})
afterEach(() => {
  resetHyperSyncAccess()
  setHyperSyncAlertSink(null)
  for (const s of stops.splice(0)) s()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function providers(c: Chain) {
  const asked: string[] = []
  const fetch = async (url: string, init: RequestInit) => {
    if (url.startsWith(HS)) throw new Error('the proxy itself never reads HyperSync in these tests')
    const m = JSON.parse(String(init.body))
    asked.push(m.method)
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: m.id, result })
    if (m.method === 'eth_chainId') return answer('0x2105')
    if (m.method === 'eth_blockNumber') return answer(hex(c.head))
    if (m.method === 'eth_getBlockByNumber') {
      const tag = m.params[0]
      const n = tag === 'latest' || tag === 'safe' || tag === 'finalized' ? c.head - (tag === 'latest' ? 0n : 5n) : BigInt(tag)
      return answer(n > c.head ? null : { number: hex(n), hash: c.hash(n), parentHash: c.hash(n - 1n) })
    }
    if (m.method === 'eth_getTransactionReceipt') {
      const e = c.entries.find((x) => x.tx === m.params[0])
      return answer(e ? { blockHash: c.hash(e.n), logs: [c.rpcLog(e)] } : null)
    }
    if (m.method === 'eth_getLogs') {
      const f = m.params[0]
      const [from, to] = [BigInt(f.fromBlock), BigInt(f.toBlock)]
      return answer(c.entries.filter((e) => e.n >= from && e.n <= to && e.to === SAFE).map((e) => c.rpcLog(e)))
    }
    return answer(null)
  }
  return { fetch, count: (method: string) => asked.filter((a) => a === method).length }
}

function proxyOver(c: Chain, t: TailTransport) {
  const p = providers(c)
  const dir = mkdtempSync(join(tmpdir(), 'tail-hs-proxy-'))
  dirs.push(dir)
  const proxy = startRpcProxy(UPSTREAM, {
    readCache: true,
    chainId: 8453,
    fallbacks: [WITNESS],
    trusted: [],
    logRanges: {},
    headLag: 0n,
    hypersync: null,
    metrics: new RpcMetrics(dir),
    fetch: p.fetch,
    chainTail: { mode: 'on', transport: t, periodMs: 3_600_000, windowBlocks: 7_200n, spot: 0, store: null },
    tailCatchUpMs: 1_000,
  })
  stops.push(proxy.stop)
  const getLogs = async (from: bigint, to: bigint) =>
    (await (await globalThis.fetch(`${proxy.url}c/deposits`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: USDC, topics: [TRANSFER, null, pad(SAFE)], fromBlock: hex(from), toBlock: hex(to) }] }) })).json()) as { result?: any[] }
  return { proxy, p, getLogs }
}

describe('through the proxy', () => {
  for (const [what, fail] of [
    ['429', { status: 429, headers: { 'retry-after': '30' } }],
    ['403', { status: 403 }],
    ['a 5xx', { status: 502 }],
  ] as const) {
    test(`on: HyperSync answering ${what} leaves every request to the providers, with the right logs`, async () => {
      const c = chain(1_000n)
      c.transfer(998n)
      let failing = false
      const { t } = transportOver(c, { fail: () => (failing ? fail : null) })
      const { proxy, p, getLogs } = proxyOver(c, t)
      const r1 = await getLogs(990n, 1_000n)
      expect(r1.result?.length).toBe(1)
      failing = true
      c.head = 1_003n
      c.transfer(1_002n)
      await (proxy as any).tail?.()
      const before = p.count('eth_getLogs')
      const r = await getLogs(995n, 1_003n)
      expect(r.result?.map((l: any) => l.blockNumber)).toEqual([hex(998n), hex(1_002n)])
      expect(p.count('eth_getLogs')).toBeGreaterThan(before)
    })
  }
})

// ---- configuration and the deploy notes' lines ----------------------------------------------------------------

/** The env file as the operator reads it (main.ts): KEY=value lines, quotes trimmed. */
function envOf(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(line)
    if (m && env[m[1]!] === undefined) env[m[1]!] = m[2]!.replace(/^["']|["']$/g, '')
  }
  return env
}

describe('configuration', () => {
  test('source per chain: the chain line wins over the general one; anything else is auto', () => {
    expect(tailSourceFromEnv(8453, {})).toBe('auto')
    expect(tailSourceFromEnv(8453, { MAMORU_CHAIN_TAIL_SOURCE: 'hyperrpc', MAMORU_CHAIN_TAIL_SOURCE_8453: 'hypersync' })).toBe('hypersync')
    expect(tailSourceFromEnv(143, { MAMORU_CHAIN_TAIL_SOURCE: 'hyperrpc', MAMORU_CHAIN_TAIL_SOURCE_8453: 'hypersync' })).toBe('hyperrpc')
    expect(tailSourceFromEnv(8453, { MAMORU_CHAIN_TAIL_SOURCE: 'bogus' })).toBe('auto')
    expect(chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'shadow', MAMORU_CHAIN_TAIL_SOURCE: 'hyperrpc', ENVIO_API_TOKEN: 'x' })?.transport.label).toBe('hyperrpc')
    expect(chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'shadow', MAMORU_CHAIN_TAIL_SOURCE: 'hypersync', ENVIO_HYPERRPC_TOKEN: 'y' })).toBeNull()
    // auto with both tokens: HyperRPC first, the tick sized for HyperSync (where a refusal sends it).
    const both = chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'shadow', ENVIO_HYPERRPC_TOKEN: 'y', ENVIO_API_TOKEN: 'x', MAMORU_HYPERSYNC_RPM: '2' })
    expect(both?.transport.label).toBe('hyperrpc')
    expect(both?.periodMs).toBe(20_000)
    // ...and its budget checked as HyperSync's: with the proxy's default share it does not start.
    expect(chainTailFromEnv(8453, null, {}, { MAMORU_CHAIN_TAIL: 'shadow', ENVIO_HYPERRPC_TOKEN: 'y', ENVIO_API_TOKEN: 'x' })).toBeNull()
    expect(chainTailFromEnv(1, null, {}, { MAMORU_CHAIN_TAIL: 'shadow', ENVIO_API_TOKEN: 'x' })).toBeNull()
  })

  test('the deploy notes: shadow on Base over HyperSync, its own share of 4, the proxy and backfill at 2', () => {
    const lines = ['MAMORU_CHAIN_TAIL=shadow', 'MAMORU_CHAIN_TAIL_SOURCE=hypersync', 'MAMORU_CHAIN_TAIL_HYPERSYNC_RPM=4', 'MAMORU_HYPERSYNC_RPM=2'].join('\n')
    const env = { ...envOf(lines), ENVIO_API_TOKEN: 'x' }
    const errors: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => errors.push(a.join(' '))
    try {
      const cfg = chainTailFromEnv(8453, null, {}, env)
      expect(cfg?.mode).toBe('shadow')
      expect(cfg?.transport.label).toBe('hypersync')
      expect(cfg?.periodMs).toBe(20_000)
      expect(cfg?.transport.room?.()).toBe(4)
      expect(rpmFromEnv(env)).toBe(2)
      // Sized right: no warning about the budget.
      expect(errors).toEqual([])
      // The default proxy share with the tail's does not fit the token: the tail does not start.
      expect(chainTailFromEnv(8453, null, {}, { ...env, MAMORU_HYPERSYNC_RPM: '' })).toBeNull()
      expect(errors.some((e) => e.includes('lower MAMORU_HYPERSYNC_RPM'))).toBe(true)
      // Nor does a tick that leaves nothing to spare.
      expect(chainTailFromEnv(8453, null, {}, { ...env, MAMORU_CHAIN_TAIL_MS: '15000' })).toBeNull()
    } finally {
      console.error = err
    }
  })
})
