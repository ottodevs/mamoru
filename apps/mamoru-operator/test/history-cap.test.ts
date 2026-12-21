// otto/mamoru#608: history reads never drain a provider with a quota, the upstream included.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, encodeAbiParameters, encodeEventTopics, http, parseAbiItem, type Address } from 'viem'
import { baseRegistry } from '@mamoru/registry'
import { RpcMetrics } from '../src/metrics.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'
import { HISTORY_CAP_REQUESTS, HISTORY_CAPPED, HISTORY_CAPPED_CODE, HistoryCap, historyCapFromEnv, historyCapped, isHistory } from '../src/history-cap.ts'
import { backfillTick, coverWire, transfersTo, type CoverSource, type FlowBackfillJob } from '../src/flow-cover.ts'
import type { AccountState } from '../src/state.ts'

// Synthetic endpoints: an upstream with a monthly budget (Base: infura.io in MAMORU_RPC_MONTHLY_BUDGET), a keyed
// fallback, a keyed URL listed among the public fallbacks, and a public node with no quota.
const UP = 'https://base-mainnet.infura.io/v3/test-key'
const KEYED = 'https://base-mainnet.g.alchemy.com/v2/test-key'
const KEYED_IN_FALLBACKS = 'https://base-mainnet.g.alchemy.com/v2/other-test-key'
const PUBLIC = 'https://base-rpc.publicnode.com'
const HEAD = 10_000_000
/** A window no test run crosses (the cap's windows are clock-aligned: an hour could turn between two reads of a test). */
const ONE_WINDOW = 2 ** 52

const hex = (n: number) => `0x${n.toString(16)}`
const hashOf = (n: number) => `0x${'a'.repeat(8)}${n.toString(16).padStart(56, '0')}`
/** The budget counters' answer (#601): infura.io and alchemy.com have a monthly budget, a public node none. */
const budget = (label: string) => (/^(infura\.io|alchemy\.com)/.test(label) ? { left: 1e9, budget: 1e9, resetAt: Date.now() + 86_400_000 } : null)

type Log = { address: string; topics: string[]; data: string; blockNumber: string; logIndex: string; transactionHash: string; transactionIndex: string; blockHash: string; removed: boolean }

/** A chain behind every provider. `refuseLogs`: providers that answer every eth_getLogs with a refusal (a public node's archive). */
function chain(o: { refuseLogs?: string[]; logs?: Log[]; limits?: Record<string, number> } = {}) {
  const logsCalls: Record<string, number> = {}
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result })
    const refuse = (code: number, message: string, status = 200) => Response.json({ jsonrpc: '2.0', id: body.id, error: { code, message } }, { status })
    if (body.method === 'eth_blockNumber') return answer(hex(HEAD))
    if (body.method === 'eth_getBlockByNumber') return answer({ number: body.params[0], hash: hashOf(Number(body.params[0])) })
    if (body.method !== 'eth_getLogs') return refuse(-32601, 'the method does not exist')
    logsCalls[url] = (logsCalls[url] ?? 0) + 1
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

  test('each component spends its own window on each provider; a window that cannot take a read spends nothing; it turns on the clock hour', () => {
    const cap = new HistoryCap({ requests: 10 })
    const t = Date.UTC(2026, 11, 21, 10, 15)
    expect(cap.take('snapshot', 'infura.io', 6n, t)).toBe(true)
    expect(cap.fits('snapshot', 'infura.io', 5n, t)).toBe(false)
    expect(cap.take('snapshot', 'infura.io', 5n, t)).toBe(false)
    expect(cap.spent('snapshot', 'infura.io', t)).toBe(6)
    // Another provider, another component: windows of their own.
    expect(cap.take('snapshot', 'alchemy.com', 10n, t)).toBe(true)
    expect(cap.take('engine', 'infura.io', 10n, t)).toBe(true)
    // One range wider than the whole window never fits.
    expect(cap.fits('deposits', 'infura.io', 11n, t)).toBe(false)
    expect(cap.until(t)).toBe(Date.UTC(2026, 11, 21, 11))
    expect(cap.take('snapshot', 'infura.io', 10n, Date.UTC(2026, 11, 21, 11))).toBe(true)
    // Said once per window.
    expect(cap.firstCapped('snapshot', 'infura.io', t)).toBe(true)
    expect(cap.firstCapped('snapshot', 'infura.io', t)).toBe(false)
  })

  test('MAMORU_HISTORY_CAP: a whole number, 0 allowed; unset or anything else is the default', () => {
    expect(historyCapFromEnv({})).toEqual({ requests: HISTORY_CAP_REQUESTS })
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: '0' })).toEqual({ requests: 0 })
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: ' 12 ' })).toEqual({ requests: 12 })
    for (const v of ['', '-1', '2.5', 'many']) expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: v })).toEqual({ requests: HISTORY_CAP_REQUESTS })
  })

  test('a capped refusal is recognised however deep a client wrapped it; a provider failure is not one', () => {
    expect(historyCapped({ shortMessage: 'Requested resource not available.', cause: { details: `eth_getLogs: ${HISTORY_CAPPED} for snapshot` } })).toBe(true)
    expect(historyCapped(new Error('Archive requests require a personal token'))).toBe(false)
    expect(historyCapped(undefined)).toBe(false)
  })
})

describe('the proxy caps history on every provider with a quota (otto/mamoru#608)', () => {
  test('the upstream is capped like a keyed fallback: a history range spends the component\'s window, past it the read is refused, never empty', async () => {
    const c = chain({ refuseLogs: [PUBLIC] })
    const metrics = new RpcMetrics(metricsDir())
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [PUBLIC], logRanges: { 'infura.io': 10 }, hypersync: null, budget, metrics, historyCap: { requests: 25, windowMs: ONE_WINDOW } })
    try {
      // 100 blocks at 10 a request: 10 requests, history. Two fit in 25.
      expect((await getLogs(proxy, 'snapshot', 1_000, 1_099)).result).toEqual([])
      expect((await getLogs(proxy, 'snapshot', 1_100, 1_199)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(20)
      // The third would be 30: the upstream is not asked; the public node (no quota) is, and refuses the archive.
      const capped = await getLogs(proxy, 'snapshot', 1_200, 1_299)
      expect(capped.result).toBeUndefined()
      expect(capped.error?.code).toBe(HISTORY_CAPPED_CODE)
      expect(capped.error?.message).toContain(HISTORY_CAPPED)
      expect(capped.error?.message).toContain('infura.io')
      expect(capped.error?.message).not.toContain('test-key')
      expect(c.logsCalls[UP]).toBe(20)
      // A tail read (3 blocks, one request) is no history: never capped.
      expect((await getLogs(proxy, 'snapshot', 1_300, 1_302)).result).toEqual([])
      // Neither is a 40-block read: 4 requests, the existing line.
      expect((await getLogs(proxy, 'snapshot', 1_400, 1_439)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(25)
      // Another component has a window of its own.
      expect((await getLogs(proxy, 'engine', 1_200, 1_299)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(35)
      expect(metrics.snapshot().historyCapped).toEqual({ snapshot: { 'infura.io': 1 } })
    } finally {
      proxy.stop()
    }
  })

  test('a keyed fallback and a keyed URL among the public fallbacks are capped too; a public node without a quota still serves the range', async () => {
    const refusing = chain({ refuseLogs: [UP, PUBLIC] })
    const metrics = new RpcMetrics(metricsDir())
    // No keyedLogMaxRequests: the cap alone keeps both keyed endpoints off the range.
    const opts = { trusted: [KEYED], fallbacks: [KEYED_IN_FALLBACKS, PUBLIC], logRanges: {}, hypersync: null, budget, metrics, historyCap: { requests: 5, windowMs: ONE_WINDOW } }
    let proxy = startRpcProxy(UP, { ...opts, fetch: refusing.fetch })
    try {
      const r = await getLogs(proxy, 'deposits', 1_000, 1_099)
      expect(r.result).toBeUndefined()
      expect(r.error?.message).toContain(HISTORY_CAPPED)
      expect(refusing.logsCalls[KEYED] ?? 0).toBe(0)
      expect(refusing.logsCalls[KEYED_IN_FALLBACKS] ?? 0).toBe(0)
      // The upstream takes the range in one request here (no range known for it): no history, asked and refusing.
      expect(refusing.logsCalls[UP]).toBeGreaterThan(0)
      expect(refusing.logsCalls[PUBLIC]).toBeGreaterThan(0)
      expect(metrics.snapshot().historyCapped).toEqual({ deposits: { 'alchemy.com#1': 1, 'alchemy.com#2': 1 } })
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

  test('cap 0: a provider with a quota is never asked for history, and a provider without one is not capped at all', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [PUBLIC], logRanges: { 'infura.io': 10, 'publicnode.com': 10 }, hypersync: null, budget, historyCap: { requests: 0, windowMs: ONE_WINDOW } })
    try {
      // The upstream (10 requests, a quota) is passed over; the public node (10 requests, no quota) serves it.
      expect((await getLogs(proxy, 'snapshot', 1_000, 1_099)).result).toEqual([])
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(c.logsCalls[PUBLIC]).toBe(10)
    } finally {
      proxy.stop()
    }
  })

  test('without the option (the side proxies, every other test) nothing is capped', async () => {
    const c = chain({ refuseLogs: [PUBLIC] })
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [PUBLIC], logRanges: { 'infura.io': 10 }, hypersync: null, budget })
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

describe('flow-cover under the history cap', () => {
  test('a HyperSync stop does not turn into uncapped RPC paging: pages past the cap are deferred, the job waits where it was, nothing is read as empty', async () => {
    // A deposit in the part the cap defers: were the refusal read as "no logs", the job would finish without it.
    const c = chain({ refuseLogs: [PUBLIC], logs: [transferLog(100, 3_000_000n), transferLog(3_000, 5_000_000n)], limits: { [UP]: 10 } })
    const metrics = new RpcMetrics(metricsDir())
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [PUBLIC], logRanges: { 'infura.io': 10 }, hypersync: null, budget, metrics, historyCap: { requests: 400, windowMs: ONE_WINDOW } })
    const client = createPublicClient({ transport: http(`${proxy.url}c/snapshot`, { fetchFn: (input, init) => proxy.handle(new Request(input as string, init)) }) })
    const acc = { accountKey: 'k1', ctx: { address: SAFE }, ops: [], historyFromBlock: '0', depositsSeen: { safe: SAFE.toLowerCase(), block: '5000' } } as unknown as AccountState
    const state: { job?: FlowBackfillJob } = {}
    let wideReads = 0
    const src: CoverSource = {
      accounts: () => [{ acc, usdc: USDC }],
      registry: baseRegistry,
      readLogs: transfersTo(client as never),
      // HyperSync stopped (refused for rate): the backfill falls back to RPC pages.
      readWide: async () => {
        wideReads++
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
    try {
      await backfillTick(src)
      // The first page (2,000 blocks: 200 upstream requests) fits in 400; the next (3,001 blocks: 301) does not.
      expect(wideReads).toBe(1)
      expect(c.logsCalls[UP]).toBe(200)
      expect(acc.deposits?.map((d) => d.block)).toEqual(['100'])
      expect(state.job).toMatchObject({ from: '0', to: '5000', next: '2000', page: '4000' })
      // More ticks in the same hour: refused at the proxy before the upstream is asked; the job and its page stay.
      await backfillTick(src)
      await backfillTick(src)
      expect(c.logsCalls[UP]).toBe(200)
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

  test('through a client, a capped read rejects with the refusal: it never resolves to an empty list', async () => {
    const c = chain({ refuseLogs: [PUBLIC] })
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [PUBLIC], logRanges: { 'infura.io': 10 }, hypersync: null, budget, historyCap: { requests: 0, windowMs: ONE_WINDOW } })
    const client = createPublicClient({ transport: http(`${proxy.url}c/snapshot`, { fetchFn: (input, init) => proxy.handle(new Request(input as string, init)) }) })
    try {
      const read = transfersTo(client as never)(USDC, [SAFE], 1_000n, 1_099n)
      const e = await read.then(
        () => null,
        (err: unknown) => err,
      )
      expect(e).not.toBeNull()
      expect(historyCapped(e)).toBe(true)
      // -32002 is not one viem asks again: one request reached the proxy, and the upstream was never asked.
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(c.logsCalls[PUBLIC]).toBe(2)
    } finally {
      proxy.stop()
    }
  })
})
