// otto/mamoru#461 (step 1): on the proxy's history lane (`?lane=history`), a wide finalized range HyperSync cannot serve
// now is refused as queued, never paged through the keyed providers; every other request, and a narrow history range,
// is served as before.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, http } from 'viem'
import { MinuteLimiter, type HyperSyncConfig } from '../src/hypersync.ts'
import { HISTORY_ABOVE_FINALIZED, HISTORY_ABOVE_FINALIZED_CODE, HISTORY_QUEUED, HISTORY_QUEUED_CODE, historyLaneUrl, historyQueued, startRpcProxy } from '../src/rpc-proxy.ts'

const TOKEN = 'test-token-not-real'
const HS = 'https://8453.hypersync.xyz'
const UPSTREAM = 'https://base.rpc-upstream.test/k'
const WITNESS = 'https://base-rpc.publicnode.com'
const ADDR = '0x00000000000000000000000000000000000000aa'
const TOPIC = `0x${'dd'.repeat(32)}`
const hex = (n: number) => `0x${n.toString(16)}`
const blockHash = (n: number) => `0x${'b'.repeat(8)}${n.toString(16).padStart(56, '0')}`
const rpcLog = (block: number) => ({ address: ADDR, topics: [TOPIC], data: '0x', blockNumber: hex(block), blockHash: blockHash(block), transactionHash: `0x${'c'.repeat(56)}${block.toString(16).padStart(8, '0')}`, transactionIndex: '0x0', logIndex: '0x0', removed: false })
const LOGS = [1_000, 3_000, 8_500, 9_400]

/** Providers with 1,000-block log pages (two pages: 2,000 blocks), finalized at 9,000, head 10,000; HyperSync refusing for rate or answering. */
function world(o: { hyperUp?: boolean; page?: number; maxPages?: number; stuckTopic?: string; delayMs?: number; finalized?: number } = {}) {
  const pages: { url: string; from: number; to: number }[] = []
  const hsBodies: any[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.startsWith(HS)) {
      hsBodies.push(body)
      if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs))
      if (!o.hyperUp || (o.stuckTopic && body.logs[0].topics[0]?.includes(o.stuckTopic))) return new Response('', { status: 429 })
      const rows = LOGS.filter((b) => b >= body.from_block && b < body.to_block).map((b) => ({ ...rpcLog(b), block_number: b, block_hash: blockHash(b), transaction_hash: rpcLog(b).transactionHash, transaction_index: 0, log_index: 0, topic0: TOPIC }))
      const next = Math.min(body.to_block, body.from_block + (o.page ?? 1_000_000))
      const rows2 = rows.filter((l) => l.block_number < next)
      return Response.json({ data: [{ logs: rows2 }], archive_height: o.finalized ?? 9_500, next_block: next })
    }
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result })
    if (body.method === 'eth_chainId') return answer('0x2105')
    if (body.method === 'eth_blockNumber') return answer(hex((o.finalized ?? 9_000) + 1_000))
    if (body.method === 'eth_getBlockByNumber' && body.params[0] === 'finalized') return answer({ number: hex(o.finalized ?? 9_000), hash: blockHash(o.finalized ?? 9_000) })
    if (body.method === 'eth_getBlockByNumber') return answer({ number: body.params[0], hash: blockHash(Number(body.params[0])) })
    const [from, to] = [Number(body.params[0].fromBlock), Number(body.params[0].toBlock)]
    pages.push({ url, from, to })
    return answer(LOGS.filter((b) => b >= from && b <= to).map(rpcLog))
  }
  const hypersync: HyperSyncConfig = { url: HS, token: TOKEN, limiter: new MinuteLimiter(100), fetch, ...(o.maxPages ? { maxPages: o.maxPages } : {}) }
  return { fetch, hypersync, pages, hsBodies }
}

function proxyOf(w: ReturnType<typeof world>, o: { hypersync?: HyperSyncConfig | null; stuckAttempts?: number; pagesPerHour?: number; stateFile?: string } = {}) {
  return startRpcProxy(UPSTREAM, {
    chainId: 8453,
    ...(o.stateFile ? { historyStateFile: o.stateFile } : {}),
    ...(o.stuckAttempts !== undefined ? { historyStuckAttempts: o.stuckAttempts } : {}),
    ...(o.pagesPerHour !== undefined ? { historyKeyedPagesPerHour: o.pagesPerHour } : {}),
    fetch: w.fetch,
    fallbacks: [WITNESS],
    logRanges: { 'rpc-upstream.test': 1_000, 'publicnode.com': 1_000 },
    chunkLogs: false,
    hypersync: o.hypersync === undefined ? w.hypersync : o.hypersync,
    hypersyncMinBlocks: 100,
    hypersyncSpotBlocks: 10,
    finalizedWaitMs: 100,
  })
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const stateDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'mamoru-lane-'))
  dirs.push(d)
  return d
}

async function getLogs(url: string, from: number, to: number, topic = TOPIC) {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: ADDR, topics: [topic], fromBlock: hex(from), toBlock: hex(to) }] }) })
  return (await res.json()) as { result?: unknown[]; error?: { code: number; message: string; data?: { reason?: string; retryAfterMs?: number } } }
}

describe('the history lane (otto/mamoru#461 step 1)', () => {
  test('a wide finalized history range HyperSync cannot serve now: queued, not one keyed page asked', async () => {
    const w = world()
    const proxy = proxyOf(w)
    try {
      const r = await getLogs(historyLaneUrl(`${proxy.url}c/engine`), 1_000, 8_999)
      expect(r.result).toBeUndefined()
      expect(r.error?.code).toBe(HISTORY_QUEUED_CODE)
      expect(r.error?.data?.reason).toBe(HISTORY_QUEUED)
      expect(r.error?.data?.retryAfterMs).toBeGreaterThan(0)
      expect(historyQueued(r.error)).toBe(true)
      expect(w.hsBodies.length).toBe(1)
      // Before: 8 pages of 1,000 blocks from the keyed upstream, plus their checks.
      expect(w.pages).toEqual([])
    } finally {
      proxy.stop()
    }
  })

  test('the same range on the engine path without the lane (a decision read): the providers serve it, as before', async () => {
    const w = world()
    const proxy = proxyOf(w)
    try {
      const r = await getLogs(`${proxy.url}c/engine`, 1_000, 8_999)
      expect((r.result ?? []).length).toBe(3)
      expect(w.pages.length).toBe(8)
    } finally {
      proxy.stop()
    }
  })

  test('a narrow history range (two pages or less below finalized) is served by the providers', async () => {
    const w = world()
    const proxy = proxyOf(w)
    try {
      // 2,000 blocks, all at or below finalized.
      const r = await getLogs(historyLaneUrl(`${proxy.url}c/engine`), 7_001, 9_000)
      expect((r.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([8_500])
      expect(w.pages.length).toBe(2)
    } finally {
      proxy.stop()
    }
  })

  test('HyperSync up: the wide history range is its, with one spot page from the providers', async () => {
    const w = world({ hyperUp: true })
    const proxy = proxyOf(w)
    try {
      const r = await getLogs(historyLaneUrl(`${proxy.url}c/engine`), 1_000, 8_999)
      expect((r.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
      expect(w.hsBodies.length).toBe(1)
      expect(w.pages).toEqual([{ url: UPSTREAM, from: 8_990, to: 8_999 }])
    } finally {
      proxy.stop()
    }
  })

  test('no HyperSync on this proxy: the history lane is served by the providers, as before', async () => {
    const w = world()
    const proxy = proxyOf(w, { hypersync: null })
    try {
      const r = await getLogs(historyLaneUrl(`${proxy.url}c/engine`), 1_000, 8_999)
      expect((r.result ?? []).length).toBe(3)
      expect(w.pages.length).toBe(8)
    } finally {
      proxy.stop()
    }
  })

  test('a viem client gets the queued error once: no retry spends HyperSync again', async () => {
    const w = world()
    const proxy = proxyOf(w)
    try {
      const client = createPublicClient({ transport: http(historyLaneUrl(`${proxy.url}c/engine`)) })
      const e = await client.getLogs({ address: ADDR, fromBlock: 1_000n, toBlock: 8_999n }).catch((x) => x)
      expect(e).toBeInstanceOf(Error)
      expect(String((e as { details?: string }).details)).toContain('queued')
      expect(w.hsBodies.length).toBe(1)
      expect(w.pages).toEqual([])
    } finally {
      proxy.stop()
    }
  })

  // otto/mamoru#486: a range HyperSync needs more pages for than one request's budget completes across requests.
  test('a 2-page scan with a 1-page budget per request completes across requests, resuming where it stopped', async () => {
    const w = world({ hyperUp: true, page: 4_500, maxPages: 1 })
    const proxy = proxyOf(w)
    try {
      const url = historyLaneUrl(`${proxy.url}c/engine`)
      const first = await getLogs(url, 0, 8_999)
      expect(historyQueued(first.error)).toBe(true)
      expect((first.error?.data as { covered?: string }).covered).toBe(hex(4_499))
      const second = await getLogs(url, 0, 8_999)
      expect((second.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
      // Two HyperSync pages in all (the second from block 4,500, not from 0 again), the spot page from the providers.
      expect(w.hsBodies.map((b) => b.from_block)).toEqual([0, 4_500])
      expect(w.pages).toEqual([{ url: UPSTREAM, from: 8_990, to: 8_999 }])
    } finally {
      proxy.stop()
    }
  })

  test('a stuck range (HyperSync refusing) is read on from the keyed providers, throttled per hour, and ends', async () => {
    const w = world()
    const proxy = proxyOf(w, { stuckAttempts: 2, pagesPerHour: 6 })
    try {
      const url = historyLaneUrl(`${proxy.url}c/engine`)
      // 1st: no progress, no keyed page. 2nd: stuck, 4 keyed pages. 3rd: the 2 left this hour. 4th: none left.
      for (let i = 0; i < 4; i++) expect(historyQueued((await getLogs(url, 1_000, 8_999)).error)).toBe(true)
      expect(w.pages.map((x) => [x.from, x.to])).toEqual([
        [1_000, 1_999],
        [2_000, 2_999],
        [3_000, 3_999],
        [4_000, 4_999],
        [5_000, 5_999],
        [6_000, 6_999],
      ])
    } finally {
      proxy.stop()
    }
    const w2 = world()
    const proxy2 = proxyOf(w2, { stuckAttempts: 2, pagesPerHour: 20 })
    try {
      const url = historyLaneUrl(`${proxy2.url}c/engine`)
      let r = await getLogs(url, 1_000, 8_999)
      for (let i = 0; i < 5 && r.error; i++) r = await getLogs(url, 1_000, 8_999)
      expect((r.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
      // 8 keyed pages for the range, then the spot page; never more than 4 in one request.
      expect(w2.pages.length).toBe(9)
    } finally {
      proxy2.stop()
    }
  })

  // otto/mamoru#486 review r2 #1: steps of one range run one at a time, and each log is counted once.
  test('two concurrent requests on one range: each log exactly once, the range read once', async () => {
    const w = world({ hyperUp: true, page: 4_500, maxPages: 1, delayMs: 30 })
    const proxy = proxyOf(w)
    try {
      const url = historyLaneUrl(`${proxy.url}c/engine`)
      // Two requests of the same range from 0 (other ends: not one shared request), at once.
      const [a, b] = await Promise.all([getLogs(url, 0, 8_999), getLogs(url, 0, 8_998)])
      expect(historyQueued(a.error)).toBe(true)
      expect((b.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
      // The second step went on from where the first stopped: never the same page twice.
      expect(w.hsBodies.map((x) => x.from_block)).toEqual([0, 4_500])
      // The same request twice at once: one step, one answer for both.
      const [c, d] = await Promise.all([getLogs(url, 0, 8_999), getLogs(url, 0, 8_999)])
      expect(c).toEqual(d)
      const blocks = (x: typeof c) => (x.result ?? []).map((l: any) => Number(l.blockNumber))
      if (c.result) expect(blocks(c)).toEqual([1_000, 3_000, 8_500])
    } finally {
      proxy.stop()
    }
  })

  // otto/mamoru#486 review r2 #2: completion and spot pages are keyed pages too, within both limits.
  test('the hour cap holds exactly, completion and spot pages included', async () => {
    for (const [cap, done] of [
      [5, false],
      [8, false],
      [9, true],
    ] as const) {
      const w = world()
      const proxy = proxyOf(w, { stuckAttempts: 1, pagesPerHour: cap })
      try {
        const url = historyLaneUrl(`${proxy.url}c/engine`)
        let r = await getLogs(url, 1_000, 8_999)
        for (let i = 0; i < 6 && r.error; i++) r = await getLogs(url, 1_000, 8_999)
        // 8 pages for the range and 1 for its check: never more than the cap, never more than 4 in one request.
        expect(w.pages.length).toBe(Math.min(cap, 9))
        expect(r.result !== undefined).toBe(done)
        if (done) expect((r.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
      } finally {
        proxy.stop()
      }
    }
  })

  // otto/mamoru#486 review r2 #3: no range in progress is evicted for room; stall counts last.
  test('70 ranges asked in turn all complete with HyperSync up, and a stuck one among them still escapes', async () => {
    const STUCK = `0x${'ee'.repeat(32)}`
    const w = world({ hyperUp: true, page: 4_500, maxPages: 1, stuckTopic: STUCK })
    const proxy = proxyOf(w, { stuckAttempts: 3, pagesPerHour: 1_000 })
    try {
      const url = historyLaneUrl(`${proxy.url}c/engine`)
      const ranges = Array.from({ length: 70 }, (_, i) => ({ from: 1_000 + i, topic: TOPIC }))
      ranges.push({ from: 1_000, topic: STUCK })
      const done = new Map<number, number[]>()
      for (let round = 0; round < 8 && done.size < ranges.length; round++) {
        for (const [i, x] of ranges.entries()) {
          if (done.has(i)) continue
          const r = await getLogs(url, x.from, 8_999, x.topic)
          if (r.result) done.set(i, r.result.map((l: any) => Number(l.blockNumber)))
          else expect(historyQueued(r.error)).toBe(true)
        }
      }
      expect(done.size).toBe(ranges.length)
      for (const [i, blocks] of done) expect(blocks).toEqual([1_000, 3_000, 8_500].filter((b) => b >= ranges[i]!.from))
    } finally {
      proxy.stop()
    }
  }, 30_000)

  // otto/mamoru#486 r3: the lane serves only ranges at or below the finalized block.
  test('a lane range past the finalized block (finalized 9,000, to 13,000) is refused for good, no provider asked', async () => {
    const w = world()
    const proxy = proxyOf(w)
    try {
      const r = await getLogs(historyLaneUrl(`${proxy.url}c/engine`), 1_000, 13_000)
      expect(r.error?.code).toBe(HISTORY_ABOVE_FINALIZED_CODE)
      expect(r.error?.data?.reason).toBe(HISTORY_ABOVE_FINALIZED)
      expect(historyQueued(r.error)).toBe(false)
      expect(w.pages).toEqual([])
      expect(w.hsBodies).toEqual([])
      // The same range off the lane is served as before.
      const plain = await getLogs(`${proxy.url}c/engine`, 8_000, 13_000)
      expect((plain.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([8_500, 9_400])
    } finally {
      proxy.stop()
    }
  })

  test('a finalized range whose escape needs 10 keyed pages completes across 3 requests within the budgets', async () => {
    const w = world({ finalized: 20_000 })
    const proxy = proxyOf(w, { stuckAttempts: 1, pagesPerHour: 20 })
    try {
      const url = historyLaneUrl(`${proxy.url}c/engine`)
      const answers = [await getLogs(url, 1_000, 10_999), await getLogs(url, 1_000, 10_999), await getLogs(url, 1_000, 10_999)]
      expect(answers.slice(0, 2).every((a) => historyQueued(a.error))).toBe(true)
      expect((answers[2]!.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500, 9_400])
      // 4 + 4 + (2 and the one-page check): 11 keyed pages, never more than 4 in one request.
      expect(w.pages.length).toBe(11)
      expect(w.pages.slice(8).map((x) => [x.from, x.to])).toEqual([
        [9_000, 9_999],
        [10_000, 10_999],
        [10_990, 10_999],
      ])
    } finally {
      proxy.stop()
    }
  })

  test('64 slots never deadlock: 70 stuck ranges each finish within a bounded number of requests', async () => {
    const w = world()
    const proxy = proxyOf(w, { stuckAttempts: 1, pagesPerHour: 100_000 })
    try {
      const url = historyLaneUrl(`${proxy.url}c/engine`)
      const done = new Set<number>()
      for (let round = 0; round < 4 && done.size < 70; round++)
        for (let i = 0; i < 70; i++) if (!done.has(i) && (await getLogs(url, 1_000 + i, 6_999)).result) done.add(i)
      expect(done.size).toBe(70)
    } finally {
      proxy.stop()
    }
  }, 30_000)

  // otto/mamoru#486 final pass: a range in progress survives a restart of the proxy.
  test('progress survives a proxy restart and the range completes from where it stood', async () => {
    const file = join(stateDir(), 'history-lane.json')
    const w = world({ hyperUp: true, page: 4_500, maxPages: 1 })
    const first = proxyOf(w, { stateFile: file })
    try {
      expect(historyQueued((await getLogs(historyLaneUrl(`${first.url}c/engine`), 0, 8_999)).error)).toBe(true)
    } finally {
      first.stop()
    }
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.entries.map((e: any) => e.next)).toEqual([hex(4_500)])
    const again = proxyOf(w, { stateFile: file })
    try {
      const r = await getLogs(historyLaneUrl(`${again.url}c/engine`), 0, 8_999)
      expect((r.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
      // Resumed at 4,500: block 0 was not read again.
      expect(w.hsBodies.map((b) => b.from_block)).toEqual([0, 4_500])
    } finally {
      again.stop()
    }
    // Done: nothing left to resume.
    expect(JSON.parse(readFileSync(file, 'utf8')).entries).toEqual([])
  })

  test('a corrupt, foreign or stale progress file is dropped and the range is read from its start', async () => {
    const make = (mutate: (j: any) => unknown) => {
      const file = join(stateDir(), 'history-lane.json')
      const j = { version: 1, chainId: 8453, keyedPagesAt: [], entries: [{ key: `${JSON.stringify({ address: [ADDR], topics: [[TOPIC]] })}|0`, from: '0x0', next: hex(4_500), nextHash: blockHash(4_499), logs: [rpcLog(1_000), rpcLog(3_000)], stalls: 0, movedAt: 0, hyperOff: false, stuck: false }] }
      const out = mutate(j)
      writeFileSync(file, typeof out === 'string' ? out : JSON.stringify(j))
      return file
    }
    const cases: [string, (j: any) => unknown][] = [
      ['corrupt', () => '{ not json'],
      ['another chain', (j) => (j.chainId = 1)],
      ['a log outside its range', (j) => j.entries[0].logs.push(rpcLog(8_500))],
      // The block it was read up to has another hash now: stale.
      ['stale', (j) => (j.entries[0].nextHash = `0x${'99'.repeat(32)}`)],
    ]
    for (const [, mutate] of cases) {
      const w = world({ hyperUp: true })
      const proxy = proxyOf(w, { stateFile: make(mutate) })
      try {
        const r = await getLogs(historyLaneUrl(`${proxy.url}c/engine`), 0, 8_999)
        expect((r.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
        expect(w.hsBodies.map((b) => b.from_block)).toEqual([0])
      } finally {
        proxy.stop()
      }
    }
    // A sound file is resumed from: the same entry unchanged.
    const w = world({ hyperUp: true })
    const proxy = proxyOf(w, { stateFile: make(() => undefined) })
    try {
      const r = await getLogs(historyLaneUrl(`${proxy.url}c/engine`), 0, 8_999)
      expect((r.result ?? []).map((l: any) => Number(l.blockNumber))).toEqual([1_000, 3_000, 8_500])
      expect(w.hsBodies.map((b) => b.from_block)).toEqual([4_500])
    } finally {
      proxy.stop()
    }
  })

  test('historyLaneUrl keeps the component path', () => {
    expect(historyLaneUrl('http://127.0.0.1:4000/c/engine')).toBe('http://127.0.0.1:4000/c/engine?lane=history')
  })
})
