import { afterEach, describe, expect, test, setDefaultTimeout } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RpcMetrics } from '../src/metrics.ts'
import { logRangeOf, logRangesFromEnv, startRpcProxy } from '../src/rpc-proxy.ts'

// A limit is here to catch a test that hangs: these take seconds of their own, and several times that on a loaded machine.
setDefaultTimeout(30_000)

const ALCHEMY = 'https://base-mainnet.g.alchemy.com/v2/test-key'
const PUBLICNODE = 'https://base-rpc.publicnode.com'
const DRPC = 'https://base.drpc.org'
const BASE_ORG = 'https://mainnet.base.org'
const FALLBACKS = [PUBLICNODE, DRPC, BASE_ORG]

type Log = { blockNumber: string; logIndex: string; data: string }
type Call = { method: string; from?: number; to?: number; block?: number }
type Provider = {
  limit: number
  /** Last block this provider has. Logs above it are silently missing from its answers, as on a node that is behind. */
  head: number
  /** Blocks from here on have another hash than on the canonical chain, and carry `forkLogs` instead. */
  forkFrom?: number
  forkLogs?: Log[]
  down?: boolean
  failAt?: (from: number, to: number) => boolean
  /** otto/mamoru#398: answers this request that it is over its rate (HTTP 429). */
  limited?: (from: number, to: number) => boolean
  /** The words of that answer (default: a per-second limit). */
  limitedMessage?: string
  calls: Call[]
}

const hex = (n: number) => `0x${n.toString(16)}`
const log = (block: number, index: number): Log => ({ blockNumber: hex(block), logIndex: hex(index), data: `0x${block.toString(16)}${index}` })
const hashOf = (n: number, fork = false) => `0x${(fork ? 'f' : 'a').repeat(8)}${n.toString(16).padStart(56, '0')}`

/** Four providers with the range limits of the real ones, over one list of logs. A range over the limit is refused. */
function world(logs: Log[]) {
  const providers: Record<string, Provider> = {
    [ALCHEMY]: { limit: 10, head: 10_000, calls: [] },
    [PUBLICNODE]: { limit: 2_000, head: 10_000, calls: [] },
    [DRPC]: { limit: 10_000, head: 10_000, calls: [] },
    [BASE_ORG]: { limit: 2_000, head: 10_000, calls: [] },
  }
  const fetch = async (url: string, init: RequestInit) => {
    const p = providers[url]!
    // One node answers one request: its fork point is read once.
    const forkFrom = p.forkFrom
    const body = JSON.parse(String(init.body))
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result })
    const refuse = (code: number, message: string, status = 200) => Response.json({ jsonrpc: '2.0', id: body.id, error: { code, message } }, { status })
    if (body.method === 'eth_blockNumber') {
      p.calls.push({ method: body.method })
      return p.down ? refuse(-32603, 'service unavailable', 503) : answer(hex(p.head))
    }
    if (body.method === 'eth_getBlockByNumber') {
      const n = Number(body.params[0])
      p.calls.push({ method: body.method, block: n })
      if (p.down) return refuse(-32603, 'service unavailable', 503)
      return answer(n > p.head ? null : { number: hex(n), hash: hashOf(n, forkFrom !== undefined && n >= forkFrom) })
    }
    const [from, to] = [Number(body.params[0].fromBlock), Number(body.params[0].toBlock)]
    p.calls.push({ method: body.method, from, to })
    if (p.down) return refuse(-32603, 'service unavailable', 503)
    if (to - from + 1 > p.limit) return refuse(-32602, `query exceeds max block range ${p.limit}`)
    if (p.limited?.(from, to)) return refuse(p.limitedMessage ? -32005 : 429, p.limitedMessage ?? 'Too many requests, please retry', p.limitedMessage ? 200 : 429)
    if (p.failAt?.(from, to)) return refuse(-32000, 'Archive requests require a personal token')
    const visible = forkFrom === undefined ? logs : [...logs.filter((l) => Number(l.blockNumber) < forkFrom), ...(p.forkLogs ?? [])]
    const last = Math.min(to, p.head)
    return answer(visible.filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= last))
  }
  const logsCalls = (url: string) => providers[url]!.calls.filter((c) => c.method === 'eth_getLogs')
  const blockCalls = (url: string) => providers[url]!.calls.filter((c) => c.method === 'eth_getBlockByNumber').map((c) => c.block)
  return { providers, fetch, logsCalls, blockCalls }
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

type Answer = { result?: Log[]; error?: { code: number; message: string } }

async function getLogs(w: ReturnType<typeof world>, from: number, to: number, metrics?: RpcMetrics): Promise<Answer> {
  const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: FALLBACKS, logRanges: {}, metrics })
  try {
    const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: '0x01', fromBlock: hex(from), toBlock: hex(to) }] }) })
    return (await res.json()) as Answer
  } finally {
    proxy.stop()
  }
}

const LOGS = [log(1005, 2), log(1005, 0), log(1017, 1), log(1100, 0), log(1149, 3), log(3500, 0), log(5999, 1)]
const inOrder = (from: number, to: number) => LOGS.filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to).sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex))

describe('eth_getLogs routing by provider range', () => {
  test('a 150-block range is one request to the first provider that takes it whole, none to the 10-block upstream', async () => {
    const w = world(LOGS)
    const r = await getLogs(w, 1000, 1149)
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(w.logsCalls(PUBLICNODE)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1149 }])
    expect(w.logsCalls(ALCHEMY).length + w.logsCalls(DRPC).length + w.logsCalls(BASE_ORG).length).toBe(0)
  })

  test('a range the upstream takes in one request stays on the upstream', async () => {
    const w = world(LOGS)
    const r = await getLogs(w, 1000, 1009)
    expect(r.result).toEqual(inOrder(1000, 1009))
    expect(w.logsCalls(ALCHEMY)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1009 }])
    // The first fallback only witnesses the hash of the range's last block.
    expect(w.providers[PUBLICNODE]!.calls).toEqual([{ method: 'eth_getBlockByNumber', block: 1009 }])
  })

  test('a 5000-block range goes to the provider that needs one request, before the ones that need three', async () => {
    const w = world(LOGS)
    const r = await getLogs(w, 1000, 5999)
    expect(r.result).toEqual(inOrder(1000, 5999))
    expect(w.logsCalls(DRPC)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 5999 }])
    expect(w.logsCalls(PUBLICNODE).length).toBe(0)
  })

  test('a provider error falls through to the next provider, and the answer is the same', async () => {
    const w = world(LOGS)
    w.providers[PUBLICNODE]!.failAt = () => true
    const r = await getLogs(w, 1000, 1149)
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(w.logsCalls(PUBLICNODE).length).toBe(1)
    expect(w.logsCalls(DRPC)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1149 }])
  })

  test('an upstream chunk over its rate once is asked again of the upstream: the range stays there (otto/mamoru#398)', async () => {
    const w = world(LOGS)
    let once = true
    w.providers[ALCHEMY]!.limited = (from) => from === 1000 && once && !(once = false)
    const r = await getLogs(w, 1000, 1009)
    expect(r.result).toEqual(inOrder(1000, 1009))
    expect(w.logsCalls(ALCHEMY)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1009 }, { method: 'eth_getLogs', from: 1000, to: 1009 }])
    expect(w.logsCalls(PUBLICNODE).length + w.logsCalls(DRPC).length + w.logsCalls(BASE_ORG).length).toBe(0)
  })

  test('an upstream still over its rate after the retries, or a fallback over its rate, is passed over as before (otto/mamoru#398)', async () => {
    const w = world(LOGS)
    w.providers[ALCHEMY]!.limited = () => true
    const r = await getLogs(w, 1000, 1009)
    expect(r.result).toEqual(inOrder(1000, 1009))
    // Three asks per pass (the first and two retries); the range is then read from a fallback.
    expect(w.logsCalls(ALCHEMY).length).toBe(3)
    const v = world(LOGS)
    v.providers[PUBLICNODE]!.limited = () => true
    expect((await getLogs(v, 1000, 1149)).result).toEqual(inOrder(1000, 1149))
    expect(v.logsCalls(PUBLICNODE).length).toBe(1)
  })

  test('an upstream answer about the range itself (too many results) is not asked again (review of #398)', async () => {
    const w = world(LOGS)
    w.providers[ALCHEMY]!.limited = () => true
    w.providers[ALCHEMY]!.limitedMessage = 'query returned more than 10000 results, limit exceeded'
    const r = await getLogs(w, 1000, 1009)
    expect(r.result).toEqual(inOrder(1000, 1009))
    expect(w.logsCalls(ALCHEMY).length).toBe(1)
  })

  test('a request answers within its deadline even when every provider hangs (review of #398)', async () => {
    const w = world(LOGS)
    const hang = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
    const proxy = startRpcProxy(ALCHEMY, { fetch: hang as never, fallbacks: FALLBACKS, logRanges: {}, logsRequestMs: 400 })
    try {
      const t0 = Date.now()
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: '0x01', fromBlock: hex(1000), toBlock: hex(1009) }] }) })
      const r = (await res.json()) as Answer
      expect(r.error).toBeDefined()
      expect(Date.now() - t0).toBeLessThan(2_000)
    } finally {
      proxy.stop()
    }
    void w
  })

  test('a provider that answers but slowly stops being asked once the request is past its deadline (review of #398)', async () => {
    const w = world(LOGS)
    w.providers[DRPC]!.down = true
    w.providers[BASE_ORG]!.down = true
    w.providers[PUBLICNODE]!.down = true
    const slow = async (url: string, init: RequestInit) => (url === ALCHEMY ? await Bun.sleep(150) : undefined, w.fetch(url, init))
    const proxy = startRpcProxy(ALCHEMY, { fetch: slow as never, fallbacks: FALLBACKS, logRanges: {}, logsRequestMs: 250 })
    try {
      // Ten 10-block chunks of the upstream, in batches of four, 150 ms each: the third batch would start at 300 ms, past 250.
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: '0x01', fromBlock: hex(1000), toBlock: hex(1099) }] }) })
      void (await res.json())
      const asked = w.logsCalls(ALCHEMY).length
      expect(asked).toBeGreaterThan(0)
      expect(asked).toBeLessThan(10)
    } finally {
      proxy.stop()
    }
  })

  test('a rate-limited upstream chunk is not asked again when the wait would cross the request deadline (review of #398)', async () => {
    const w = world(LOGS)
    w.providers[ALCHEMY]!.limited = () => true
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: FALLBACKS, logRanges: {}, logsRequestMs: 200 })
    try {
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: '0x01', fromBlock: hex(1000), toBlock: hex(1009) }] }) })
      void (await res.json())
      expect(w.logsCalls(ALCHEMY).length).toBe(1)
    } finally {
      proxy.stop()
    }
  })

  test('a provider that fails midway through a chunked range is dropped whole: the next one reads the whole range, no gaps, no duplicates', async () => {
    const w = world(LOGS)
    w.providers[DRPC]!.down = true
    // publicnode serves [1000,2999] and [5000,5999] but refuses the middle chunk.
    w.providers[PUBLICNODE]!.failAt = (from) => from === 3000
    const r = await getLogs(w, 1000, 5999)
    expect(r.result).toEqual(inOrder(1000, 5999))
    expect(new Set(r.result!.map((l) => l.data)).size).toBe(r.result!.length)
    expect(w.logsCalls(PUBLICNODE).length).toBe(3)
    expect(w.logsCalls(BASE_ORG).map((c) => [c.from, c.to])).toEqual([[1000, 2999], [3000, 4999], [5000, 5999]])
    // One check for the whole range, on the provider that served it, at the range's last block.
    expect(w.blockCalls(BASE_ORG)).toEqual([5999])
    expect(w.blockCalls(PUBLICNODE)).toEqual([])
  })

  test('with every fallback refusing the range the upstream serves it in 10-block chunks, merged in block and log order', async () => {
    const w = world(LOGS)
    for (const url of FALLBACKS) w.providers[url]!.failAt = () => true
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-rpc-logs-'))
    dirs.push(dir)
    const metrics = new RpcMetrics(dir)
    const r = await getLogs(w, 1000, 1149, metrics)
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(r.result!.map((l) => [Number(l.blockNumber), Number(l.logIndex)])).toEqual([[1005, 0], [1005, 2], [1017, 1], [1100, 0], [1149, 3]])
    const calls = w.logsCalls(ALCHEMY)
    expect(calls.length).toBe(15)
    expect(calls.every((c) => c.to! - c.from! + 1 <= 10)).toBe(true)
    const snap = metrics.snapshot()
    const counted = snap.cumulative['alchemy.com']!.eth_getLogs!
    expect(counted.requests).toBe(15)
    expect(counted.getLogsChunks).toBe(15)
    // Each fallback was asked for the logs, failed, and was left behind; the first one then witnessed the upstream's range.
    const publicnode = snap.cumulative['publicnode.com']!
    expect(publicnode.eth_getLogs!.requests).toBe(1)
    expect(publicnode.eth_getLogs!.fallbacks).toBe(1)
    expect(snap.logRanges).toEqual({
      'publicnode.com': { accepted: 0, no_witness: 0, hash_mismatch: 0, provider_error: 1 },
      'drpc.org': { accepted: 0, no_witness: 0, hash_mismatch: 0, provider_error: 1 },
      'base.org': { accepted: 0, no_witness: 0, hash_mismatch: 0, provider_error: 1 },
      'alchemy.com': { accepted: 1, no_witness: 0, hash_mismatch: 0, provider_error: 0 },
    })
  })

  test('when no provider answers, the caller gets a JSON-RPC error, not an empty list', async () => {
    const w = world(LOGS)
    for (const p of Object.values(w.providers)) p.down = true
    const r = await getLogs(w, 1000, 1149)
    expect(r.result).toBeUndefined()
    expect(r.error!.code).toBe(-32603)
  })
})

describe('a log range needs an independent witness', () => {
  test('logs from a fallback: the fallback and the upstream are asked directly for the last block, after the read, and agree', async () => {
    const w = world(LOGS)
    const r = await getLogs(w, 1000, 1149)
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(w.providers[PUBLICNODE]!.calls).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1149 }, { method: 'eth_getBlockByNumber', block: 1149 }])
    expect(w.providers[ALCHEMY]!.calls).toEqual([{ method: 'eth_getBlockByNumber', block: 1149 }])
    expect(w.providers[DRPC]!.calls.length + w.providers[BASE_ORG]!.calls.length).toBe(0)
  })

  test('a provider 3 blocks behind answers with an incomplete range: rejected, the next provider serves it', async () => {
    const w = world(LOGS)
    w.providers[PUBLICNODE]!.head = 1146
    const r = await getLogs(w, 1000, 1149)
    // publicnode answered successfully, without the log of block 1149.
    expect(w.logsCalls(PUBLICNODE).length).toBe(1)
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(r.result!.some((l) => Number(l.blockNumber) === 1149)).toBe(true)
    expect(w.logsCalls(DRPC).length).toBe(1)
  })

  test('nothing about a log provider is remembered between requests: it is checked again on every range', async () => {
    const w = world(LOGS)
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: FALLBACKS, logRanges: {} })
    const ask = async (to: number) =>
      ((await (await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: hex(1000), toBlock: hex(to) }] }) })).json()) as Answer).result
    try {
      expect(await ask(1149)).toEqual(inOrder(1000, 1149))
      // The same provider now answers from a node that is behind.
      w.providers[PUBLICNODE]!.head = 1090
      expect(await ask(1149)).toEqual(inOrder(1000, 1149))
      expect(await ask(1100)).toEqual(inOrder(1000, 1100))
    } finally {
      proxy.stop()
    }
    expect(w.blockCalls(PUBLICNODE)).toEqual([1149, 1149, 1100])
    // otto/mamoru#461: the witness's answer for a block is used again within WITNESS_TTL_MS, as the upstream's own block
    // answers are (`recent`); the provider whose logs are checked is asked after every range.
    expect(w.blockCalls(ALCHEMY)).toEqual([1149, 1100])
    expect(w.logsCalls(DRPC).length).toBe(2)
    expect(w.providers[PUBLICNODE]!.calls.some((c) => c.method === 'eth_blockNumber')).toBe(false)
  })

  test('ranges of one request that end at the same block share one witness answer; the next request past the witness time asks again', async () => {
    const w = world(LOGS)
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: FALLBACKS, logRanges: {}, witnessTtlMs: 1 })
    const range = (id: number, from: number) => ({ jsonrpc: '2.0', id, method: 'eth_getLogs', params: [{ fromBlock: hex(from), toBlock: hex(1149) }] })
    try {
      // A first range fills the memo of this request; the other two end at the same block.
      const batch = [range(1, 1000), range(2, 1020), range(3, 1100)]
      const first = (await (await fetch(proxy.url, { method: 'POST', body: JSON.stringify(batch) })).json()) as Answer[]
      expect(first.map((r) => r.result!.length)).toEqual([5, 2, 2])
      expect(w.blockCalls(PUBLICNODE)).toEqual([1149, 1149, 1149])
      expect(w.blockCalls(ALCHEMY).length).toBeLessThanOrEqual(3)
      const before = w.blockCalls(ALCHEMY).length
      await Bun.sleep(5)
      await fetch(proxy.url, { method: 'POST', body: JSON.stringify(range(4, 1000)) })
      expect(w.blockCalls(ALCHEMY).length).toBe(before + 1)
    } finally {
      proxy.stop()
    }
  })

  test('a provider on another fork has another hash at the end of the range: rejected, its logs never reach the caller', async () => {
    const w = world(LOGS)
    w.providers[PUBLICNODE]!.forkFrom = 1140
    w.providers[PUBLICNODE]!.forkLogs = [log(1145, 9)]
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-rpc-logs-'))
    dirs.push(dir)
    const metrics = new RpcMetrics(dir)
    const r = await getLogs(w, 1000, 1149, metrics)
    expect(w.logsCalls(PUBLICNODE).length).toBe(1)
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(r.result!.some((l) => Number(l.blockNumber) === 1145)).toBe(false)
    expect(metrics.snapshot().logRanges['publicnode.com']).toEqual({ accepted: 0, no_witness: 0, hash_mismatch: 1, provider_error: 0 })
    expect(metrics.snapshot().logRanges['drpc.org']!.accepted).toBe(1)
  })

  test('logs from an upstream node that is behind on a stale block: the witness disagrees, rejected; a fallback serves and the upstream witnesses', async () => {
    const w = world(LOGS)
    // The range fits the upstream in one request. A stale node of the upstream serves the logs and the block read
    // that follows; its healthy node answers afterwards.
    let stale = 2
    const upstream = w.providers[ALCHEMY]!
    Object.defineProperty(upstream, 'forkFrom', { get: () => (stale-- > 0 ? 1148 : undefined) })
    upstream.forkLogs = []
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: [PUBLICNODE, BASE_ORG], logRanges: {} })
    try {
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: hex(1145), toBlock: hex(1149) }] }) })
      // The stale node had no log at 1149; the answer has it.
      expect(((await res.json()) as Answer).result).toEqual(inOrder(1145, 1149))
    } finally {
      proxy.stop()
    }
    expect(w.providers[ALCHEMY]!.calls).toEqual([
      { method: 'eth_getLogs', from: 1145, to: 1149 },
      { method: 'eth_getBlockByNumber', block: 1149 },
      // As the witness of publicnode's range.
      { method: 'eth_getBlockByNumber', block: 1149 },
    ])
    expect(w.logsCalls(PUBLICNODE)).toEqual([{ method: 'eth_getLogs', from: 1145, to: 1149 }])
  })

  test('the upstream is never its own witness: with no other provider answering, its range is rejected', async () => {
    const w = world(LOGS)
    for (const url of FALLBACKS) w.providers[url]!.down = true
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-rpc-logs-'))
    dirs.push(dir)
    const metrics = new RpcMetrics(dir)
    // The upstream has the block and would agree with itself.
    const r = await getLogs(w, 1000, 1009, metrics)
    expect(r.result).toBeUndefined()
    expect(r.error!.message).toContain('witness')
    expect(w.logsCalls(ALCHEMY).length).toBe(2)
    expect(metrics.snapshot().logRanges['alchemy.com']).toEqual({ accepted: 0, no_witness: 2, hash_mismatch: 0, provider_error: 0 })
    expect(metrics.snapshot().logRanges['publicnode.com']!.provider_error).toBe(2)
  })

  test('a witness that does not have the block yet is skipped: the next one decides', async () => {
    const w = world(LOGS)
    w.providers[PUBLICNODE]!.head = 1005
    const r = await getLogs(w, 1000, 1009)
    expect(r.result).toEqual(inOrder(1000, 1009))
    expect(w.logsCalls(ALCHEMY).length).toBe(1)
    expect(w.blockCalls(PUBLICNODE)).toEqual([1009])
    expect(w.blockCalls(DRPC)).toEqual([1009])
    expect(w.blockCalls(BASE_ORG)).toEqual([])
  })

  test('the first witness that has the block decides: a disagreement is not put to a vote', async () => {
    const w = world(LOGS)
    w.providers[PUBLICNODE]!.forkFrom = 1005
    const r = await getLogs(w, 1000, 1009)
    // The upstream is rejected against publicnode; publicnode against the upstream; drpc agrees with the upstream.
    expect(r.result).toEqual(inOrder(1000, 1009))
    expect(w.logsCalls(DRPC).length).toBe(1)
    expect(w.blockCalls(BASE_ORG)).toEqual([])
  })

  test('every provider fails the check: an error, never a short list', async () => {
    const w = world(LOGS)
    for (const url of FALLBACKS) w.providers[url]!.head = 1146
    w.providers[ALCHEMY]!.head = 1146
    const r = await getLogs(w, 1000, 1149)
    expect(r.result).toBeUndefined()
    expect(r.error!.message).toContain('1149')
  })

  test('a loopback upstream (a fork) is one node and has no witness by construction: its own block is the check', async () => {
    const w = world(LOGS)
    w.providers['http://127.0.0.1:9/'] = { limit: 1_000_000, head: 1100, calls: [] }
    const proxy = startRpcProxy('http://127.0.0.1:9/', { fetch: w.fetch })
    const ask = async (to: number) => (await (await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: hex(1000), toBlock: hex(to) }] }) })).json()) as Answer
    try {
      expect((await ask(1100)).result).toEqual(inOrder(1000, 1100))
      expect((await ask(1149)).error).toBeDefined()
    } finally {
      proxy.stop()
    }
  })

  test('a remote upstream with no fallback cannot be witnessed: eth_getLogs is refused without reading anything', async () => {
    const w = world(LOGS)
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-rpc-logs-'))
    dirs.push(dir)
    const metrics = new RpcMetrics(dir)
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: [], logRanges: {}, metrics })
    try {
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: hex(1000), toBlock: hex(1009) }] }) })
      const r = (await res.json()) as Answer
      expect(r.result).toBeUndefined()
      expect(r.error!.message).toContain('MAMORU_RPC_FALLBACKS')
      // Every other call still works.
      const head = (await (await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_getBlockByNumber', params: [hex(1009), false] }) })).json()) as { result: { number: string } }
      expect(head.result.number).toBe(hex(1009))
    } finally {
      proxy.stop()
    }
    expect(w.logsCalls(ALCHEMY).length).toBe(0)
    expect(metrics.snapshot().logRanges['alchemy.com']).toEqual({ accepted: 0, no_witness: 1, hash_mismatch: 0, provider_error: 0 })
  })
})

describe('log range per provider', () => {
  test('the table: Alchemy free 10, publicnode and mainnet.base.org 2000, drpc 10000, Monad public 100, anything else unlimited', () => {
    expect(logRangeOf(ALCHEMY)).toBe(10)
    expect(logRangeOf(PUBLICNODE)).toBe(2_000)
    expect(logRangeOf(BASE_ORG)).toBe(2_000)
    expect(logRangeOf(DRPC)).toBe(10_000)
    expect(logRangeOf('https://x.base-mainnet.quiknode.pro/k/')).toBe(10_000)
    // Monad's public RPCs refuse an eth_getLogs over more than 100 blocks (1 Nov: the Monad engine's reviews all failed).
    for (const u of ['https://rpc.monad.xyz', 'https://rpc1.monad.xyz', 'https://rpc3.monad.xyz', 'https://rpc-mainnet.monadinfra.com']) expect(logRangeOf(u)).toBe(100)
    expect(logRangeOf('http://127.0.0.1:8545/')).toBe(Number.POSITIVE_INFINITY)
    expect(logRangeOf('https://notalchemy.com.example/rpc')).toBe(Number.POSITIVE_INFINITY)
  })

  test('MAMORU_LOG_RANGES, read when the proxy starts, overrides and extends the table', async () => {
    expect(logRangesFromEnv({ MAMORU_LOG_RANGES: 'publicnode.com=500, rpc.example=50,broken=x' })).toEqual({ 'publicnode.com': 500, 'rpc.example': 50 })
    expect(logRangeOf(PUBLICNODE, { 'publicnode.com': 500 })).toBe(500)
    const saved = process.env.MAMORU_LOG_RANGES
    process.env.MAMORU_LOG_RANGES = 'publicnode.com=100'
    const w = world(LOGS)
    w.providers[DRPC]!.down = true
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: FALLBACKS })
    try {
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: hex(1000), toBlock: hex(1149) }] }) })
      expect(((await res.json()) as Answer).result).toEqual(inOrder(1000, 1149))
    } finally {
      proxy.stop()
      if (saved === undefined) delete process.env.MAMORU_LOG_RANGES
      else process.env.MAMORU_LOG_RANGES = saved
    }
    // drpc and mainnet.base.org need one request, publicnode two at 100 blocks: drpc is down, so mainnet.base.org serves it.
    expect(w.logsCalls(BASE_ORG).length).toBe(1)
    expect(w.logsCalls(PUBLICNODE).length).toBe(0)
  })
})

describe('a witness must be another operator, not another URL', () => {
  test('sameOperator ignores scheme, port, path, key and subdomain', async () => {
    const { sameOperator } = await import('../src/rpc-proxy.ts')
    expect(sameOperator('https://base-mainnet.g.alchemy.com/v2/keyA', 'https://base-mainnet.g.alchemy.com/v2/keyB')).toBe(true)
    expect(sameOperator('https://base-mainnet.g.alchemy.com/v2/keyA', 'http://eth-mainnet.g.alchemy.com:8443/v2/keyA/')).toBe(true)
    expect(sameOperator('https://base-mainnet.g.alchemy.com/v2/keyA', 'https://BASE-MAINNET.G.ALCHEMY.COM/v2/keyA')).toBe(true)
    expect(sameOperator('https://base-mainnet.g.alchemy.com/v2/keyA', 'https://base-rpc.publicnode.com')).toBe(false)
    expect(sameOperator('http://127.0.0.1:8545', 'http://127.0.0.1:9545/')).toBe(true)
    expect(sameOperator('https://cloudflare-eth.com', 'https://cloudflare-eth.com.')).toBe(true)
    expect(sameOperator('https://base-rpc.publicnode.com.', 'https://Base-RPC.PublicNode.com')).toBe(true)
    expect(sameOperator('https://a.example.co.uk', 'https://b.example.co.uk.')).toBe(true)
    expect(sameOperator('https://a.example.co.uk', 'https://a.other.co.uk')).toBe(false)
  })

  test('a second key of the upstream provider is not a witness: eth_getLogs is refused and nothing is read', async () => {
    const w = world(LOGS)
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-rpc-logs-'))
    dirs.push(dir)
    const metrics = new RpcMetrics(dir)
    const otherKey = `${new URL(ALCHEMY).origin}/v2/another-key`
    const respelled = `${ALCHEMY.replace(/\/$/, '')}/`
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: [otherKey, respelled], logRanges: {}, metrics })
    try {
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: hex(1000), toBlock: hex(1009) }] }) })
      const r = (await res.json()) as Answer
      expect(r.result).toBeUndefined()
      expect(r.error!.message).toContain('another operator')
    } finally {
      proxy.stop()
    }
    expect(w.logsCalls(ALCHEMY).length).toBe(0)
    expect(metrics.snapshot().logRanges['alchemy.com#1']).toEqual({ accepted: 0, no_witness: 1, hash_mismatch: 0, provider_error: 0 })
  })
})

// A block the upstream answered moments ago witnesses a log range served by another operator: no second read of it.
describe('recent trusted block hashes as witnesses', () => {
  /** One proxy kept for several requests, as the engine uses it within a review. */
  function session(w: ReturnType<typeof world>, witnessTtlMs?: number) {
    const proxy = startRpcProxy(ALCHEMY, { fetch: w.fetch, fallbacks: FALLBACKS, logRanges: {}, witnessTtlMs })
    const post = async (method: string, params: unknown[]) => (await (await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as Answer
    return { block: (n: number) => post('eth_getBlockByNumber', [hex(n), false]), logs: (from: number, to: number) => post('eth_getLogs', [{ address: '0x01', fromBlock: hex(from), toBlock: hex(to) }]), stop: () => proxy.stop() }
  }

  test('the upstream just answered the last block of the range: it is the witness, and is not asked again', async () => {
    const w = world(LOGS)
    const s = session(w)
    try {
      await s.block(1149)
      expect((await s.logs(1000, 1149)).result).toEqual(inOrder(1000, 1149))
    } finally {
      s.stop()
    }
    expect(w.logsCalls(PUBLICNODE)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1149 }])
    expect(w.blockCalls(ALCHEMY)).toEqual([1149])
  })

  test('a hash older than the time limit is not used: the witness is asked', async () => {
    const w = world(LOGS)
    const s = session(w, 1)
    try {
      await s.block(1149)
      await Bun.sleep(5)
      expect((await s.logs(1000, 1149)).result).toEqual(inOrder(1000, 1149))
    } finally {
      s.stop()
    }
    expect(w.blockCalls(ALCHEMY)).toEqual([1149, 1149])
  })

  test('a hash answered by the same operator that serves the logs is no witness of them', async () => {
    const w = world(LOGS)
    const s = session(w)
    try {
      await s.block(1009)
      // Ten blocks: the upstream serves the range itself, so another operator must witness it.
      expect((await s.logs(1000, 1009)).result).toEqual(inOrder(1000, 1009))
    } finally {
      s.stop()
    }
    expect(w.logsCalls(ALCHEMY)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1009 }])
    expect(w.blockCalls(PUBLICNODE)).toEqual([1009])
  })

  test('the log provider is on another fork than the block the upstream answered: its range is rejected', async () => {
    const w = world(LOGS)
    w.providers[PUBLICNODE]!.forkFrom = 1100
    w.providers[PUBLICNODE]!.forkLogs = [log(1120, 0)]
    const s = session(w)
    let r: Answer
    try {
      await s.block(1149)
      r = await s.logs(1000, 1149)
    } finally {
      s.stop()
    }
    // The forked rows never reach the caller: another provider on the canonical chain serves the range.
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(w.logsCalls(PUBLICNODE).length).toBeGreaterThan(0)
    expect(w.logsCalls(DRPC).length + w.logsCalls(BASE_ORG).length).toBeGreaterThan(0)
  })

  test('otto/mamoru#461: two ranges of two requests ending at one block: its witness is asked once', async () => {
    const w = world(LOGS)
    const s = session(w)
    try {
      // Ten blocks each: the upstream serves both ranges, another operator witnesses their last block.
      expect((await s.logs(1000, 1009)).result).toEqual(inOrder(1000, 1009))
      expect((await s.logs(1005, 1009)).result).toEqual(inOrder(1005, 1009))
    } finally {
      s.stop()
    }
    expect(w.logsCalls(ALCHEMY)).toEqual([{ method: 'eth_getLogs', from: 1000, to: 1009 }, { method: 'eth_getLogs', from: 1005, to: 1009 }])
    // The upstream's own block is read after each range; the witness once.
    expect(w.blockCalls(ALCHEMY)).toEqual([1009, 1009])
    expect(w.blockCalls(PUBLICNODE)).toEqual([1009])
  })

  test('otto/mamoru#461: a witness answer older than the time limit is not used again', async () => {
    const w = world(LOGS)
    const s = session(w, 1)
    try {
      await s.logs(1000, 1009)
      await Bun.sleep(5)
      await s.logs(1005, 1009)
    } finally {
      s.stop()
    }
    expect(w.blockCalls(PUBLICNODE)).toEqual([1009, 1009])
  })

  test('otto/mamoru#461: a witness answer is no witness of logs its own operator served', async () => {
    const w = world(LOGS)
    const s = session(w)
    try {
      // Ten blocks from the upstream (witnessed by publicnode), then publicnode's own range ending at the same block.
      await s.logs(1000, 1009)
      w.providers[ALCHEMY]!.down = true
      expect((await s.logs(900, 1009)).result).toEqual(inOrder(900, 1009))
    } finally {
      s.stop()
    }
    // publicnode served the second range: its earlier answer for 1009 does not witness it; another operator is asked.
    expect(w.logsCalls(PUBLICNODE)).toEqual([{ method: 'eth_getLogs', from: 900, to: 1009 }])
    expect(w.blockCalls(DRPC).length + w.blockCalls(BASE_ORG).length).toBeGreaterThan(0)
  })

  test('the upstream reorged after its block was remembered and the log provider is still on the old fork: the proxy accepts within the time limit', async () => {
    // What the cache gives up, stated as a test: this view is rejected by the observation's own final hash check, not here.
    const w = world(LOGS)
    const s = session(w)
    let r: Answer
    try {
      await s.block(1149)
      w.providers[ALCHEMY]!.forkFrom = 1100
      r = await s.logs(1000, 1149)
    } finally {
      s.stop()
    }
    expect(r.result).toEqual(inOrder(1000, 1149))
    expect(w.blockCalls(ALCHEMY)).toEqual([1149])
  })
})

// otto/mamoru#367: the Monad operator's providers. drpc's table range (10000) is not its free plan's (100), and sentio
// has no known range: a ranking of every provider by requests left only those two and failed every observation (live,
// 4 Nov 18:50). Only the keyed fallback is capped.
describe('Monad log providers with keyedLogMaxRequests (otto/mamoru#367)', () => {
  const UP = 'https://rpc.monad.xyz'
  const KEYED = 'https://monad-mainnet.g.alchemy.com/v2/test-key'
  const RPC3 = 'https://rpc3.monad.xyz'
  const DRPC_M = 'https://monad-mainnet.drpc.org'
  const SENTIO = 'https://monad-mainnet.rpc.sentio.xyz'
  const limits: Record<string, number> = { [UP]: 100, [KEYED]: 10, [RPC3]: 100, [DRPC_M]: 100, [SENTIO]: 100 }
  function monad(down: string[] = []) {
    const calls: Record<string, number> = {}
    const fetch = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result })
      if (body.method === 'eth_chainId') return answer('0x8f')
      if (body.method === 'eth_blockNumber') return answer(hex(1_000_000))
      if (body.method === 'eth_getBlockByNumber') return answer({ number: body.params[0], hash: hashOf(Number(body.params[0])) })
      calls[url] = (calls[url] ?? 0) + 1
      const [from, to] = [Number(body.params[0].fromBlock), Number(body.params[0].toBlock)]
      if (down.includes(url)) return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: 429, message: 'request limit reached' } }, { status: 429 })
      if (to - from + 1 > limits[url]!) return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: 35, message: 'ranges over 10000 blocks are not supported on free plan' } })
      return answer([])
    }
    return { fetch, calls }
  }
  async function read(m: ReturnType<typeof monad>, from: number, to: number): Promise<Answer> {
    const proxy = startRpcProxy(UP, { fetch: m.fetch, trusted: [KEYED], fallbacks: [RPC3, DRPC_M, SENTIO], logRanges: {}, keyedLogMaxRequests: 4n })
    try {
      const res = await fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: '0x01', fromBlock: hex(from), toBlock: hex(to) }] }) })
      return (await res.json()) as Answer
    } finally {
      proxy.stop()
    }
  }

  test('an observation range is served by the 100-block providers even though drpc and sentio claim more', async () => {
    const m = monad()
    const r = await read(m, 900_000, 902_999)
    expect(r.result).toEqual([])
    expect(m.calls[KEYED] ?? 0).toBe(0)
  })

  test('a 1000-block slice never reaches the keyed fallback, even with every public one refusing', async () => {
    const m = monad([UP, RPC3, DRPC_M, SENTIO])
    const r = await read(m, 900_000, 900_999)
    expect(r.error).toBeDefined()
    expect(m.calls[KEYED] ?? 0).toBe(0)
  })

  test('a 40-block range may still use the keyed fallback', async () => {
    const m = monad([UP, RPC3, DRPC_M, SENTIO])
    await read(m, 900_000, 900_039)
    expect(m.calls[KEYED] ?? 0).toBeGreaterThan(0)
  })
})

describe('MAMORU_RPC_LOG_RANGES', () => {
  test('logs each eth_getLogs with its range, span, the upstream requests it took and nothing that names a provider or a filter', async () => {
    const w = world(LOGS)
    const lines: string[] = []
    const log = console.log
    const was = process.env.MAMORU_RPC_LOG_RANGES
    process.env.MAMORU_RPC_LOG_RANGES = '1'
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      const r = await getLogs(w, 1000, 5999)
      expect(r.result).toEqual(inOrder(1000, 5999))
    } finally {
      console.log = log
      if (was === undefined) delete process.env.MAMORU_RPC_LOG_RANGES
      else process.env.MAMORU_RPC_LOG_RANGES = was
    }
    const ranges = lines.filter((l) => l.startsWith('[rpc-range]'))
    expect(ranges).toHaveLength(1)
    expect(ranges[0]).toMatch(/^\[rpc-range\] unlabelled 1000\.\.5999 span=5000 behind=0 asked=[1-9]\d* ok$/)
    expect(ranges[0]).not.toContain('0x01')
    expect(ranges[0]).not.toContain('drpc')
  })

  test('off by default: no range lines', async () => {
    const w = world(LOGS)
    const lines: string[] = []
    const log = console.log
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      await getLogs(w, 1000, 1149)
    } finally {
      console.log = log
    }
    expect(lines.some((l) => l.startsWith('[rpc-range]'))).toBe(false)
  })
})
