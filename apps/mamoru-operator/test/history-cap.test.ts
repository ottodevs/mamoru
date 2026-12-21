// otto/mamoru#608: history reads of the loops that can wait never drain a provider with a quota, the upstream included.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, encodeAbiParameters, encodeEventTopics, http, parseAbiItem, type Address } from 'viem'
import { baseRegistry } from '@mamoru/registry'
import { RpcMetrics } from '../src/metrics.ts'
import { BudgetBook } from '../src/rpc-budget.ts'
import { CLOCK_TOLERANT } from '../src/block-clock.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'
import { HISTORY_CAP_REQUESTS, HISTORY_CAPPED, HISTORY_CAPPED_CODE, HISTORY_PURPOSES, HistoryCap, historyCapFor, historyCapFromEnv, historyCapped, historyDeferred, historyPurpose, isHistory } from '../src/history-cap.ts'
import { backfillTick, coverWire, transfersTo, type CoverSource, type FlowBackfillJob } from '../src/flow-cover.ts'
import type { AccountState } from '../src/state.ts'

// Synthetic endpoints. UP: an upstream with a monthly budget (Base: infura.io in MAMORU_RPC_MONTHLY_BUDGET), 10 blocks a
// request here. BEFORE: a keyless node with no known range, ordered before UP for a wide range (one request). AFTER: a
// keyless node of 5 blocks a request, ordered after UP. KEYED: a keyed fallback; KEYED_IN_FALLBACKS: a keyed URL listed
// among the public fallbacks.
const UP = 'https://base-mainnet.infura.io/v3/test-key'
const BEFORE = 'https://base.nodies.app'
const AFTER = 'https://base-rpc.publicnode.com'
const KEYED = 'https://base-mainnet.g.alchemy.com/v2/test-key'
const KEYED_IN_FALLBACKS = 'https://base-mainnet.g.alchemy.com/v2/other-test-key'
const RANGES = { 'infura.io': 10, 'publicnode.com': 5 }
const HEAD = 10_000_000
/** A window no test run crosses (the cap's windows are clock-aligned: an hour could turn between two reads of a test). */
const ONE_WINDOW = 2 ** 52

const hex = (n: number) => `0x${n.toString(16)}`
const hashOf = (n: number) => `0x${'a'.repeat(8)}${n.toString(16).padStart(56, '0')}`
/** The budget counters' answer (#601): infura.io and alchemy.com have a monthly budget, a keyless node none. */
const budget = (label: string) => (/^(infura\.io|alchemy\.com)/.test(label) ? { left: 1e9, budget: 1e9, resetAt: Date.now() + 86_400_000 } : null)

type Log = { address: string; topics: string[]; data: string; blockNumber: string; logIndex: string; transactionHash: string; transactionIndex: string; blockHash: string; removed: boolean }

/** A chain behind every provider. `refuseLogs`: providers that refuse every eth_getLogs (a keyless node's archive); `down`: 503. */
function chain(o: { refuseLogs?: string[]; down?: string[]; logs?: Log[]; limits?: Record<string, number> } = {}) {
  const logsCalls: Record<string, number> = {}
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result })
    const refuse = (code: number, message: string, status = 200) => Response.json({ jsonrpc: '2.0', id: body.id, error: { code, message } }, { status })
    if (body.method === 'eth_blockNumber') return answer(hex(HEAD))
    if (body.method === 'eth_getBlockByNumber') return answer({ number: body.params[0], hash: hashOf(Number(body.params[0])) })
    if (body.method !== 'eth_getLogs') return refuse(-32601, 'the method does not exist')
    logsCalls[url] = (logsCalls[url] ?? 0) + 1
    if (o.down?.includes(url)) return refuse(-32603, 'service unavailable', 503)
    if (o.refuseLogs?.includes(url)) return refuse(-32000, 'Archive requests require a personal token')
    const [from, to] = [Number(body.params[0].fromBlock), Number(body.params[0].toBlock)]
    const limit = o.limits?.[url]
    if (limit !== undefined && to - from + 1 > limit) return refuse(-32602, `query exceeds max block range ${limit}`)
    return answer((o.logs ?? []).filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to))
  }
  return { fetch, logsCalls }
}

type Answer = { result?: unknown[]; error?: { code: number; message: string } }
async function getLogs(proxy: ReturnType<typeof startRpcProxy>, component: string, from: number, to: number): Promise<Answer> {
  const res = await proxy.handle(new Request(`${proxy.url}c/${component}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ address: '0x01', fromBlock: hex(from), toBlock: hex(to) }] }) }))
  return (await res.json()) as Answer
}

const dirs: string[] = []
const metricsDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'history-cap-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('the history cap (unit)', () => {
  test('history is a range that takes a provider more than 4 requests: the line #367 drew for the keyed fallback', () => {
    expect(isHistory(1n)).toBe(false)
    expect(isHistory(4n)).toBe(false)
    expect(isHistory(5n)).toBe(true)
  })

  test('each purpose spends its own window on each provider; spent and wider-than-the-window are told apart; only a later window starts over', () => {
    const cap = new HistoryCap({ requests: 10 })
    const t = Date.UTC(2026, 11, 21, 10, 15)
    expect(cap.take('snapshot', 'infura.io', 6n, t)).toBe('ok')
    expect(cap.take('snapshot', 'infura.io', 5n, t)).toBe('spent')
    expect(cap.spent('snapshot', 'infura.io', t)).toBe(6)
    expect(cap.take('snapshot', 'alchemy.com', 10n, t)).toBe('ok')
    expect(cap.take('deposits', 'infura.io', 10n, t)).toBe('ok')
    // Wider than the whole window: no window ever takes it.
    expect(cap.take('usage', 'infura.io', 11n, t)).toBe('too_wide')
    expect(cap.take('usage', 'infura.io', 11n, Date.UTC(2026, 11, 22))).toBe('too_wide')
    expect(cap.until(t)).toBe(Date.UTC(2026, 11, 21, 11))
    expect(cap.take('snapshot', 'infura.io', 10n, Date.UTC(2026, 11, 21, 11))).toBe('ok')
    // A clock stepped back an hour does not hand the old window back.
    expect(cap.take('snapshot', 'infura.io', 1n, t)).toBe('spent')
    expect(cap.firstCapped('snapshot', 'infura.io', Date.UTC(2026, 11, 21, 11))).toBe(true)
    expect(cap.firstCapped('snapshot', 'infura.io', Date.UTC(2026, 11, 21, 11))).toBe(false)
    expect(() => new HistoryCap({ requests: 2.5 })).toThrow()
    expect(() => new HistoryCap({ requests: -1 })).toThrow()
  })

  test('MAMORU_HISTORY_CAP: a whole number, 0 allowed, unset is the default; anything else refuses the boot', () => {
    expect(historyCapFromEnv({})).toEqual({ requests: HISTORY_CAP_REQUESTS })
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: '' })).toEqual({ requests: HISTORY_CAP_REQUESTS })
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: '0' })).toEqual({ requests: 0 })
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: ' 12 ' })).toEqual({ requests: 12 })
    for (const v of ['-1', '2.5', '4O', 'many', '1e3']) expect(() => historyCapFromEnv({ MAMORU_HISTORY_CAP: v })).toThrow('MAMORU_HISTORY_CAP')
  })

  test('review round 1 (P1): Base\'s main proxy only; the Monad unit and any other chain get no cap and do not read the knob', () => {
    expect(historyCapFor(8453, {})).toEqual({ requests: HISTORY_CAP_REQUESTS })
    expect(historyCapFor(143, {})).toBeNull()
    expect(historyCapFor(1, {})).toBeNull()
    expect(historyCapFor(143, { MAMORU_HISTORY_CAP: 'typo' })).toBeNull()
    expect(() => historyCapFor(8453, { MAMORU_HISTORY_CAP: 'typo' })).toThrow()
  })

  test('review round 1 (P1): only the purposes that can wait are capped; engine reviews and every decision or action loop never are', () => {
    for (const c of CLOCK_TOLERANT) expect(historyPurpose(c)).toBe(true)
    expect(historyPurpose('principal')).toBe(true)
    for (const c of ['engine', 'watcher', 'operator', 'relayer', 'armed', 'returns', 'oneauth', 'releases', 'bridge', 'http', 'review', 'reconcile', 'relayers', 'remotes', 'held', 'tail', 'fleet', 'recovery', 'unlabelled']) expect(historyPurpose(c)).toBe(false)
    expect([...HISTORY_PURPOSES].sort()).toEqual(['deposits', 'principal', 'snapshot', 'usage'])
  })

  test('a capped refusal is recognised by its code and words however deep a client wrapped it; the words alone, or a provider failure, are not one', () => {
    const spent = { shortMessage: 'Requested resource not available.', code: HISTORY_CAPPED_CODE, cause: { details: `eth_getLogs: ${HISTORY_CAPPED} for snapshot on infura.io until x` } }
    expect(historyCapped(spent)).toBe(true)
    expect(historyDeferred(spent)).toBe(true)
    const wide = { code: HISTORY_CAPPED_CODE, message: `eth_getLogs: ${HISTORY_CAPPED} for snapshot on infura.io: 50 requests, more than the whole window of 40` }
    expect(historyCapped(wide)).toBe(true)
    expect(historyDeferred(wide)).toBe(false)
    expect(historyCapped({ code: -32000, message: HISTORY_CAPPED })).toBe(false)
    expect(historyCapped(new Error('Archive requests require a personal token'))).toBe(false)
    expect(historyCapped(undefined)).toBe(false)
  })
})

describe('the proxy caps history on every provider with a quota (otto/mamoru#608)', () => {
  test('a display loop is capped on the upstream, refused without an empty list and without asking the keyless node after it; engine reviews and decision loops never are', async () => {
    const c = chain()
    const metrics = new RpcMetrics(metricsDir())
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget, metrics, historyCap: { requests: 25, windowMs: ONE_WINDOW } })
    try {
      // 100 blocks at 10 a request: 10 requests, history. Two fit in 25.
      expect((await getLogs(proxy, 'snapshot', 1_000, 1_099)).result).toEqual([])
      expect((await getLogs(proxy, 'snapshot', 1_100, 1_199)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(20)
      const capped = await getLogs(proxy, 'snapshot', 1_200, 1_299)
      expect(capped.result).toBeUndefined()
      expect(capped.error?.code).toBe(HISTORY_CAPPED_CODE)
      expect(historyDeferred(capped.error)).toBe(true)
      expect(capped.error?.message).toContain('infura.io until ')
      expect(capped.error?.message).not.toContain('test-key')
      expect(c.logsCalls[UP]).toBe(20)
      // The keyless node after the upstream is asked only when the upstream fails: never in its place.
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
      // A tail read (3 blocks, one request) and a 40-block read (4 requests) are no history.
      expect((await getLogs(proxy, 'snapshot', 1_300, 1_302)).result).toEqual([])
      expect((await getLogs(proxy, 'snapshot', 1_400, 1_439)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(25)
      // Engine reviews: a 50-block read is 5 requests (as an engine's closing read after a catch-up is on Infura), ten
      // of them past the display loop's cap, all served. So are the other decision loops, and an unlabelled request.
      for (let i = 0; i < 10; i++) expect((await getLogs(proxy, 'engine', 2_000 + 50 * i, 2_049 + 50 * i)).result).toEqual([])
      for (const loop of ['reconcile', 'operator', 'unlabelled-path']) expect((await getLogs(proxy, loop, 1_200, 1_299)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(25 + 50 + 30)
      expect(metrics.snapshot().historyCapped).toEqual({ snapshot: { 'infura.io': 1 } })
    } finally {
      proxy.stop()
    }
  })

  test('review round 1 (P1): a range wider than the whole window is refused as such, never told to ask again later', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget, historyCap: { requests: 5, windowMs: ONE_WINDOW } })
    try {
      const r = await getLogs(proxy, 'usage', 1_000, 1_099)
      expect(r.result).toBeUndefined()
      expect(historyCapped(r.error)).toBe(true)
      expect(historyDeferred(r.error)).toBe(false)
      expect(r.error?.message).toContain('10 requests, more than the whole window of 5')
      expect(r.error?.message).not.toContain('until')
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
    } finally {
      proxy.stop()
    }
  })

  test('review round 1 (P1): keyless trust is unchanged: a node ordered before the capped upstream is asked as always, one after it never; its own failure is returned, not masked', async () => {
    const c = chain({ refuseLogs: [BEFORE] })
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [BEFORE, AFTER], logRanges: RANGES, hypersync: null, budget, historyCap: { requests: 15, windowMs: ONE_WINDOW } })
    try {
      // Uncapped order for 100 blocks: BEFORE (one request), UP (10), AFTER (20). BEFORE refuses, UP serves.
      expect((await getLogs(proxy, 'snapshot', 1_000, 1_099)).result).toEqual([])
      expect(c.logsCalls[BEFORE]).toBe(1)
      expect(c.logsCalls[UP]).toBe(10)
      // UP's window is spent: the walk ends there. AFTER, which would serve, is not asked; BEFORE's refusal is the answer.
      const r = await getLogs(proxy, 'snapshot', 1_100, 1_199)
      expect(r.result).toBeUndefined()
      expect(r.error?.code).toBe(-32000)
      expect(r.error?.message).toContain('Archive requests')
      expect(c.logsCalls[BEFORE]).toBe(2)
      expect(c.logsCalls[UP]).toBe(10)
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
    } finally {
      proxy.stop()
    }
  })

  test('review round 1 (Neon P1): a real failure on the first pass is not masked by the cap on the second', async () => {
    const c = chain({ down: [UP], refuseLogs: [AFTER] })
    const metrics = new RpcMetrics(metricsDir())
    // 10 requests fit once in 15, not twice.
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget, metrics, historyCap: { requests: 15, windowMs: ONE_WINDOW } })
    try {
      const r = await getLogs(proxy, 'snapshot', 1_000, 1_099)
      expect(r.result).toBeUndefined()
      expect(r.error?.code).not.toBe(HISTORY_CAPPED_CODE)
      expect(historyCapped(r.error)).toBe(false)
      // UP asked once (its first chunks failed), AFTER asked on the first pass; the second pass stopped at UP's window.
      expect(c.logsCalls[UP]).toBeGreaterThan(0)
      expect(c.logsCalls[UP]).toBeLessThanOrEqual(10)
      expect(c.logsCalls[AFTER]).toBeGreaterThan(0)
      expect(metrics.snapshot().historyCapped).toEqual({ snapshot: { 'infura.io': 1 } })
    } finally {
      proxy.stop()
    }
  })

  test('a keyed fallback and a keyed URL among the public fallbacks are capped too; an upstream failure before them is returned; a keyless node that serves still does', async () => {
    const refusing = chain({ refuseLogs: [UP, BEFORE] })
    const metrics = new RpcMetrics(metricsDir())
    // No keyedLogMaxRequests: the cap alone keeps both keyed endpoints off the range. No range known for UP: one request.
    const opts = { trusted: [KEYED], fallbacks: [KEYED_IN_FALLBACKS, BEFORE], logRanges: {}, hypersync: null, budget, metrics, historyCap: { requests: 5, windowMs: ONE_WINDOW } }
    let proxy = startRpcProxy(UP, { ...opts, fetch: refusing.fetch })
    try {
      const r = await getLogs(proxy, 'deposits', 1_000, 1_099)
      expect(r.result).toBeUndefined()
      expect(r.error?.message).toContain('Archive requests')
      expect(refusing.logsCalls[UP]).toBeGreaterThan(0)
      expect(refusing.logsCalls[BEFORE]).toBeGreaterThan(0)
      expect(refusing.logsCalls[KEYED] ?? 0).toBe(0)
      expect(refusing.logsCalls[KEYED_IN_FALLBACKS] ?? 0).toBe(0)
      expect(metrics.snapshot().historyCapped).toEqual({ deposits: { 'alchemy.com#1': 1 } })
    } finally {
      proxy.stop()
    }
    const serving = chain({ refuseLogs: [UP] })
    proxy = startRpcProxy(UP, { ...opts, fetch: serving.fetch })
    try {
      expect((await getLogs(proxy, 'deposits', 1_000, 1_099)).result).toEqual([])
      expect(serving.logsCalls[KEYED] ?? 0).toBe(0)
      expect(serving.logsCalls[KEYED_IN_FALLBACKS] ?? 0).toBe(0)
    } finally {
      proxy.stop()
    }
  })

  test('review round 1 (P2): the real budget counters bind the upstream; an upstream with no budget is said at start and left uncapped', async () => {
    const lines: string[] = []
    const [log, warn] = [console.log, console.warn]
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      const c = chain()
      const metrics = new RpcMetrics(metricsDir(), new BudgetBook({ 'infura.io': 900_000 }, {}))
      let proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, metrics, historyCap: { requests: 15, windowMs: ONE_WINDOW } })
      try {
        expect(lines.some((l) => l.includes('history cap 15 requests an hour per purpose that can wait, on infura.io'))).toBe(true)
        expect((await getLogs(proxy, 'snapshot', 1_000, 1_099)).result).toEqual([])
        expect(historyDeferred((await getLogs(proxy, 'snapshot', 1_100, 1_199)).error)).toBe(true)
      } finally {
        proxy.stop()
      }
      const unbudgeted = new RpcMetrics(metricsDir(), new BudgetBook({}, {}))
      proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, metrics: unbudgeted, historyCap: { requests: 15, windowMs: ONE_WINDOW } })
      try {
        expect(lines.some((l) => l.includes('the upstream infura.io has no budget'))).toBe(true)
      } finally {
        proxy.stop()
      }
    } finally {
      console.log = log
      console.warn = warn
    }
  })

  test('without the option (the side proxies, every other test) nothing is capped', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget })
    try {
      for (let i = 0; i < 4; i++) expect((await getLogs(proxy, 'snapshot', 1_000 + 100 * i, 1_099 + 100 * i)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(40)
    } finally {
      proxy.stop()
    }
  })
})

// The flow-cover backfill (#438) through a real proxy: when HyperSync stops, its RPC pages are history for the upstream.
const SAFE = '0x5a7e0000000000000000000000000000000000b1' as Address
const WALLET = '0x5a7e0000000000000000000000000000000000aa' as Address
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' as Address
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
const transferLog = (block: number, value: bigint): Log => ({
  address: USDC.toLowerCase(),
  topics: encodeEventTopics({ abi: [TRANSFER], eventName: 'Transfer', args: { from: WALLET, to: SAFE } }) as string[],
  data: encodeAbiParameters([{ type: 'uint256' }], [value]),
  blockNumber: hex(block),
  logIndex: '0x0',
  transactionHash: `0x${block.toString(16).padStart(64, '0')}`,
  transactionIndex: '0x0',
  blockHash: hashOf(block),
  removed: false,
})

/** A Safe whose backfill job is blocks 0..5000, read through `proxy` as `/c/snapshot`, with HyperSync refusing. */
function backfill(proxy: ReturnType<typeof startRpcProxy>) {
  let proxyRequests = 0
  const client = createPublicClient({ transport: http(`${proxy.url}c/snapshot`, { fetchFn: (input, init) => (proxyRequests++, proxy.handle(new Request(input as string, init))) }) })
  const acc = { accountKey: 'k1', ctx: { address: SAFE }, ops: [], historyFromBlock: '0', depositsSeen: { safe: SAFE.toLowerCase(), block: '5000' } } as unknown as AccountState
  const state: { job?: FlowBackfillJob } = {}
  const src: CoverSource = {
    accounts: () => [{ acc, usdc: USDC }],
    registry: baseRegistry,
    readLogs: transfersTo(client as never),
    readWide: async () => {
      throw new Error('HyperSync refused for rate')
    },
    finalized: async () => BigInt(HEAD),
    blockTime: async (b) => 1_762_000_000n + b,
    balanceAt: async () => 0n,
    deployedAt: async () => false,
    job: () => state.job,
    setJob: (j) => (state.job = j),
    save: () => {},
    overBudget: () => false,
  }
  return { src, acc, state, client, requests: () => proxyRequests }
}

describe('flow-cover under the history cap', () => {
  // AFTER at 1 block a request: ordered after the upstream for any backfill page.
  const ranges = { 'infura.io': 10, 'publicnode.com': 1 }

  test('a HyperSync stop does not turn into uncapped RPC paging: pages past the cap are deferred, the job waits where it was, nothing is read as empty', async () => {
    // A deposit in the part the cap defers: were the refusal read as "no logs", the job would finish without it.
    const c = chain({ logs: [transferLog(100, 3_000_000n), transferLog(3_000, 5_000_000n)], limits: { [UP]: 10 } })
    const metrics = new RpcMetrics(metricsDir())
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: ranges, hypersync: null, budget, metrics, historyCap: { requests: 400, windowMs: ONE_WINDOW } })
    const { src, acc, state } = backfill(proxy)
    try {
      await backfillTick(src)
      // The first page (2,000 blocks: 200 upstream requests) fits in 400; the next (3,001 blocks: 301) does not.
      expect(c.logsCalls[UP]).toBe(200)
      expect(acc.deposits?.map((d) => d.block)).toEqual(['100'])
      expect(state.job).toMatchObject({ from: '0', to: '5000', next: '2000', page: '4000' })
      // More ticks in the same hour: refused before any provider is asked; the job and its page stay.
      await backfillTick(src)
      await backfillTick(src)
      expect(c.logsCalls[UP]).toBe(200)
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
      expect(state.job).toMatchObject({ next: '2000', page: '4000' })
      expect(acc.deposits?.map((d) => d.block)).toEqual(['100'])
      // Not covered: no cover until the deferred part is read.
      expect(acc.flowCover).toBeUndefined()
      expect(coverWire(acc, SAFE, 5_000n)).toBeUndefined()
      expect(metrics.snapshot().historyCapped).toEqual({ snapshot: { 'infura.io': 3 } })
    } finally {
      proxy.stop()
    }
  })

  test('review round 1 (P1): a page wider than the whole window is halved until it fits, so the backfill never stalls for good', async () => {
    const c = chain({ limits: { [UP]: 10 } })
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: ranges, hypersync: null, budget, historyCap: { requests: 150, windowMs: ONE_WINDOW } })
    const { src, state } = backfill(proxy)
    try {
      // 2,000 blocks are 200 requests, more than 150: refused as too wide, halved.
      await backfillTick(src)
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(state.job).toMatchObject({ next: '0', page: '1000' })
      // 1,000 blocks (100 requests) fit; the doubled next page is too wide again and halved.
      await backfillTick(src)
      expect(c.logsCalls[UP]).toBe(100)
      expect(state.job).toMatchObject({ next: '1000', page: '1000' })
    } finally {
      proxy.stop()
    }
  })

  test('through a client, a capped read rejects with the refusal in one request: it never resolves to an empty list', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: ranges, hypersync: null, budget, historyCap: { requests: 0, windowMs: ONE_WINDOW } })
    const { src, requests } = backfill(proxy)
    try {
      const e = await src.readLogs(USDC, [SAFE], 1_000n, 1_099n).then(
        () => null,
        (err: unknown) => err,
      )
      expect(e).not.toBeNull()
      expect(historyCapped(e)).toBe(true)
      expect(historyDeferred(e)).toBe(false)
      // -32002 is not one viem asks again.
      expect(requests()).toBe(1)
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
    } finally {
      proxy.stop()
    }
  })
})
