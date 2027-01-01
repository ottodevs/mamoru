// otto/mamoru#608: the history reads of the principal scan, and of the search for a lost engine op, never drain a provider.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, http, type Address } from 'viem'
import { baseRegistry } from '@mamoru/registry'
import { componentOf, COMPONENTS, RpcMetrics, type Component } from '../src/metrics.ts'
import { BudgetBook } from '../src/rpc-budget.ts'
import { CLOCK_TOLERANT } from '../src/block-clock.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'
import { STRANDED_PAGE_BLOCKS } from '../src/stranded.ts'
import { scanStep, SCAN_VERSION, type PrincipalScan, type RawLog, type ScanDeps } from '../src/principal-scan.ts'
import { HISTORY_CAP_REQUESTS, HISTORY_CAPPED, HISTORY_CAPPED_CODE, HISTORY_PURPOSES, HistoryCap, historyCapFor, historyCapFromEnv, historyCapped, historyTooWide, isHistory } from '../src/history-cap.ts'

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
const BASE = HISTORY_PURPOSES[8453]!
const MONAD = HISTORY_PURPOSES[143]!
/** A window no test run crosses (the cap's windows are clock-aligned: an hour could turn between two reads of a test). */
const ONE_WINDOW = 2 ** 52

const hex = (n: number) => `0x${n.toString(16)}`
const hashOf = (n: number) => `0x${'a'.repeat(8)}${n.toString(16).padStart(56, '0')}`
/** The budget counters' answer (#601): infura.io and alchemy.com have a monthly budget, a keyless node none. */
const budget = (label: string) => (/^(infura\.io|alchemy\.com)/.test(label) ? { left: 1e9, budget: 1e9, resetAt: Date.now() + 86_400_000 } : null)

/** A chain behind every provider. `refuseLogs`: providers that refuse every eth_getLogs (a keyless node's archive); `down`: 503. */
function chain(o: { refuseLogs?: string[]; down?: string[] } = {}) {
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
    return answer([])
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
    const cap = new HistoryCap({ requests: 10, purposes: BASE })
    const t = Date.UTC(2026, 11, 21, 10, 15)
    expect(cap.take('principal', 'infura.io', 6n, 10, t)).toBe('ok')
    expect(cap.take('principal', 'infura.io', 5n, 10, t)).toBe('spent')
    expect(cap.spent('principal', 'infura.io', t)).toBe(6)
    expect(cap.take('principal', 'alchemy.com', 10n, 10, t)).toBe('ok')
    // Wider than the whole window: no window ever takes it. Below 5 requests a window, every history range is.
    expect(cap.take('principal', 'infura.io', 11n, 10, t)).toBe('too_wide')
    expect(cap.take('principal', 'infura.io', 11n, 10, Date.UTC(2026, 11, 22))).toBe('too_wide')
    expect(new HistoryCap({ requests: 0, purposes: BASE }).take('principal', 'infura.io', 5n, 10, t)).toBe('too_wide')
    expect(cap.until(t)).toBe(Date.UTC(2026, 11, 21, 11))
    expect(cap.take('principal', 'infura.io', 10n, 10, Date.UTC(2026, 11, 21, 11))).toBe('ok')
    // A clock stepped back an hour does not hand the old window back.
    expect(cap.take('principal', 'infura.io', 5n, 10, t)).toBe('spent')
    expect(cap.firstCapped('principal', 'infura.io', Date.UTC(2026, 11, 21, 11))).toBe(true)
    expect(cap.firstCapped('principal', 'infura.io', Date.UTC(2026, 11, 21, 11))).toBe(false)
    expect(() => new HistoryCap({ requests: 2.5, purposes: BASE })).toThrow()
    expect(() => new HistoryCap({ requests: -1, purposes: BASE })).toThrow()
  })

  test('MAMORU_HISTORY_CAP: a whole number, 0 allowed, unset is the default; anything else refuses the boot', () => {
    expect(historyCapFromEnv({})).toBe(HISTORY_CAP_REQUESTS)
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: '' })).toBe(HISTORY_CAP_REQUESTS)
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: '0' })).toBe(0)
    expect(historyCapFromEnv({ MAMORU_HISTORY_CAP: ' 12 ' })).toBe(12)
    for (const v of ['-1', '2.5', '4O', 'many', '1e3']) expect(() => historyCapFromEnv({ MAMORU_HISTORY_CAP: v })).toThrow('MAMORU_HISTORY_CAP')
  })

  test('the main proxies of Base and Monad read the knob; any other chain gets no cap', () => {
    expect(historyCapFor(8453, {})).toEqual({ requests: HISTORY_CAP_REQUESTS, purposes: BASE, hourBlocks: 18_000 })
    expect(historyCapFor(143, {})).toEqual({ requests: HISTORY_CAP_REQUESTS, purposes: MONAD, hourBlocks: 12_000 })
    expect(historyCapFor(1, { MAMORU_HISTORY_CAP: 'typo' })).toBeNull()
    for (const id of [8453, 143]) expect(() => historyCapFor(id, { MAMORU_HISTORY_CAP: 'typo' })).toThrow()
  })

  test('the principal scan is capped on Base where there is a quota, the search for a lost op on both chains and everywhere; no other loop ever is', () => {
    expect([BASE, MONAD]).toEqual([{ principal: 'quota', stranded: 2, stranded_near: 6, stranded_tip: 2 }, { stranded: 2, stranded_near: 6, stranded_tip: 2 }])
    const [base, monad] = [BASE, MONAD].map((purposes) => new HistoryCap({ requests: 10, purposes })) as [HistoryCap, HistoryCap]
    const quota = [() => true, () => false]
    expect(quota.map((q) => base.binds('principal', 5n, q))).toEqual([true, false])
    expect(quota.map((q) => monad.binds('principal', 5n, q))).toEqual([false, false])
    // What is no history is counted for the search alone.
    expect(base.binds('principal', 4n, () => true)).toBe(false)
    for (const cap of [base, monad]) for (const n of [1n, 5n]) for (const c of ['stranded', 'stranded_near', 'stranded_tip'] as const) expect(quota.map((q) => cap.binds(c, n, q))).toEqual([true, true])
    const others = [...CLOCK_TOLERANT, ...COMPONENTS, 'unlabelled'].filter((c) => c !== 'principal' && !c.startsWith('stranded')) as Component[]
    expect(others.length).toBeGreaterThan(20)
    for (const c of others) for (const cap of [base, monad]) expect(cap.binds(c, 5n, () => true)).toBe(false)
  })

  test('a page of the search for a lost op is history for every provider that serves it: capped, and on Infura still within an hour', () => {
    const cap = BigInt(HISTORY_CAP_REQUESTS)
    const on = (chainId: number, range: bigint) => STRANDED_PAGE_BLOCKS[chainId]! / range
    // Infura takes 10,000 blocks of Base a request, as drpc.org does; Monad's nodes 100, or 1,000.
    expect(isHistory(on(8453, 10_000n)) && on(8453, 10_000n) * 4n <= cap).toBe(true)
    for (const range of [100n, 1_000n]) expect(on(143, range)).toBeGreaterThan(cap)
  })

  test('the path of every purpose is read as that purpose: one that is not would never be capped', () => {
    for (const c of COMPONENTS) expect(componentOf(`/c/${c}`)).toBe(c)
    for (const c of Object.values(HISTORY_PURPOSES).flatMap((p) => Object.keys(p))) expect(COMPONENTS as readonly string[]).toContain(c)
  })

  test('the last blocks of a search have a count of their own, and every range of it counts, one of a single request too', () => {
    const cap = new HistoryCap({ requests: 10, purposes: MONAD })
    for (let i = 0; i < HISTORY_CAP_REQUESTS; i++) expect(cap.take('stranded', 'infura.io', 1n, 10_000, 0)).toBe('ok')
    expect([1n, 41n].map((n) => cap.take('stranded', 'infura.io', n, 10_000, 0))).toEqual(['spent', 'too_wide'])
    expect(cap.take('stranded_near', 'infura.io', 40n, 10_000, 0)).toBe('ok')
    expect(cap.take('stranded_near', 'infura.io', 1n, 10_000, 0)).toBe('spent')
  })

  test('the search ends whatever a node serves in a request, and whatever the setting: an hour of it is more than the chain makes', () => {
    for (const [chainId, made] of [[8453, 18_000], [143, 12_000]] as const)
      for (const MAMORU_HISTORY_CAP of ['0', '40'])
        for (const range of [10, 100, 500, 1_000, 2_000, 5_000, 10_000]) {
          const cap = new HistoryCap(historyCapFor(chainId, { MAMORU_HISTORY_CAP })!)
          let [read, page] = [0, Number(STRANDED_PAGE_BLOCKS[chainId])]
          // As stranded.ts asks: ten times narrower when it is too wide, and no more once it is spent.
          for (let took = ''; took !== 'spent'; ) {
            took = cap.take('stranded', 'a.node', BigInt(Math.ceil(page / range)), range, 0)
            if (took === 'ok') read += page
            else if (took === 'too_wide') expect((page /= 10)).toBeGreaterThanOrEqual(1_000)
          }
          expect(read).toBeGreaterThan(made)
        }
    // A recent search reads four hours at once, and what the chain made since, on the same nodes.
    expect(([[8453, 100], [143, 100], [143, 1_000], [8453, 10_000]] as const).map(([chainId, range]) => new HistoryCap(historyCapFor(chainId, {})!).most('stranded_near', range))).toEqual([1_080, 720, 72, 40])
    // The principal scan has the setting and no more: nobody waits for it.
    expect(new HistoryCap(historyCapFor(8453, {})!).most('principal', 100)).toBe(40)
  })

  test('a capped refusal is recognised by its code and words however deep a client wrapped it; the words alone, or a provider failure, are not one', () => {
    const spent = { shortMessage: 'Requested resource not available.', code: HISTORY_CAPPED_CODE, cause: { details: `eth_getLogs: ${HISTORY_CAPPED} for principal on infura.io until x` } }
    expect(historyCapped(spent)).toBe(true)
    expect(historyTooWide(spent)).toBe(false)
    const wide = { code: HISTORY_CAPPED_CODE, message: `eth_getLogs: ${HISTORY_CAPPED} for principal on infura.io: 50 requests, more than the whole window of 40; never read from it` }
    expect(historyCapped(wide)).toBe(true)
    expect(historyTooWide(wide)).toBe(true)
    expect(historyCapped({ code: -32000, message: HISTORY_CAPPED })).toBe(false)
    expect(historyCapped(new Error('Archive requests require a personal token'))).toBe(false)
    expect(historyCapped(undefined)).toBe(false)
  })
})

describe('the proxy caps the principal scan\'s history on every provider with a quota (otto/mamoru#608)', () => {
  test('the scan is capped on the upstream, refused without an empty list and without asking the keyless node after it; every other loop never is', async () => {
    const c = chain()
    const metrics = new RpcMetrics(metricsDir())
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget, metrics, historyCap: { requests: 25, purposes: BASE, windowMs: ONE_WINDOW } })
    try {
      // 100 blocks at 10 a request: 10 requests, history. Two fit in 25.
      expect((await getLogs(proxy, 'principal', 1_000, 1_099)).result).toEqual([])
      expect((await getLogs(proxy, 'principal', 1_100, 1_199)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(20)
      const capped = await getLogs(proxy, 'principal', 1_200, 1_299)
      expect(capped.result).toBeUndefined()
      expect(capped.error?.code).toBe(HISTORY_CAPPED_CODE)
      expect(historyCapped(capped.error)).toBe(true)
      expect(historyTooWide(capped.error)).toBe(false)
      expect(capped.error?.message).toContain('infura.io until ')
      expect(capped.error?.message).not.toContain('test-key')
      expect(c.logsCalls[UP]).toBe(20)
      // The keyless node after the upstream is asked only when the upstream fails: never in its place.
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
      // A 3-block read (one request) and a 40-block read (4 requests) are no history.
      expect((await getLogs(proxy, 'principal', 1_300, 1_302)).result).toEqual([])
      expect((await getLogs(proxy, 'principal', 1_400, 1_439)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(25)
      // Engine reviews: a 50-block read is 5 requests (as an engine's closing read after a catch-up is on Infura), ten
      // of them past the cap, all served. So are the display loops (flow-cover is `snapshot`), the decision loops and an
      // unlabelled request.
      for (let i = 0; i < 10; i++) expect((await getLogs(proxy, 'engine', 2_000 + 50 * i, 2_049 + 50 * i)).result).toEqual([])
      for (const loop of ['snapshot', 'usage', 'deposits', 'reconcile', 'operator', 'unlabelled-path']) expect((await getLogs(proxy, loop, 1_200, 1_299)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(25 + 50 + 60)
      expect(metrics.snapshot().historyCapped).toEqual({ principal: { 'infura.io': 1 } })
    } finally {
      proxy.stop()
    }
  })

  test('review round 1 (P1): a range wider than the whole window is refused as such, never told to ask again later', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget, historyCap: { requests: 5, purposes: BASE, windowMs: ONE_WINDOW } })
    try {
      const r = await getLogs(proxy, 'principal', 1_000, 1_099)
      expect(r.result).toBeUndefined()
      expect(historyTooWide(r.error)).toBe(true)
      expect(r.error?.message).toContain('10 requests, more than the whole window of 5; never read from it')
      expect(r.error?.message).not.toContain('until')
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
    } finally {
      proxy.stop()
    }
  })

  test('review round 1 (P1): keyless trust is unchanged: a node ordered before the capped upstream is asked as always, one after it never; its own failure is returned, not masked', async () => {
    const c = chain({ refuseLogs: [BEFORE] })
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [BEFORE, AFTER], logRanges: RANGES, hypersync: null, budget, historyCap: { requests: 15, purposes: BASE, windowMs: ONE_WINDOW } })
    try {
      // Uncapped order for 100 blocks: BEFORE (one request), UP (10), AFTER (20). BEFORE refuses, UP serves.
      expect((await getLogs(proxy, 'principal', 1_000, 1_099)).result).toEqual([])
      expect(c.logsCalls[BEFORE]).toBe(1)
      expect(c.logsCalls[UP]).toBe(10)
      // UP's window is spent: the walk ends there. AFTER, which would serve, is not asked; BEFORE's refusal is the answer.
      const r = await getLogs(proxy, 'principal', 1_100, 1_199)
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

  test('review rounds 1 and 2: a real failure on the first pass is not masked by the cap on the second, nor counted as capped', async () => {
    const c = chain({ down: [UP], refuseLogs: [AFTER] })
    const metrics = new RpcMetrics(metricsDir())
    // 10 requests fit once in 15, not twice.
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget, metrics, historyCap: { requests: 15, purposes: BASE, windowMs: ONE_WINDOW } })
    try {
      const r = await getLogs(proxy, 'principal', 1_000, 1_099)
      expect(r.result).toBeUndefined()
      expect(r.error?.code).not.toBe(HISTORY_CAPPED_CODE)
      expect(historyCapped(r.error)).toBe(false)
      // UP asked once (its first chunks failed), AFTER asked on the first pass; the second pass stopped at UP's window.
      expect(c.logsCalls[UP]).toBeGreaterThan(0)
      expect(c.logsCalls[UP]).toBeLessThanOrEqual(10)
      expect(c.logsCalls[AFTER]).toBeGreaterThan(0)
      expect(metrics.snapshot().historyCapped).toEqual({})
    } finally {
      proxy.stop()
    }
  })

  test('a keyed fallback and a keyed URL among the public fallbacks are capped too; an upstream failure before them is returned; a keyless node that serves still does', async () => {
    const refusing = chain({ refuseLogs: [UP, BEFORE] })
    const metrics = new RpcMetrics(metricsDir())
    // No keyedLogMaxRequests: the cap alone keeps both keyed endpoints off the range. No range known for UP: one request.
    const opts = { trusted: [KEYED], fallbacks: [KEYED_IN_FALLBACKS, BEFORE], logRanges: {}, hypersync: null, budget, metrics, historyCap: { requests: 5, purposes: BASE, windowMs: ONE_WINDOW } }
    let proxy = startRpcProxy(UP, { ...opts, fetch: refusing.fetch })
    try {
      const r = await getLogs(proxy, 'principal', 1_000, 1_099)
      expect(r.result).toBeUndefined()
      expect(r.error?.message).toContain('Archive requests')
      expect(refusing.logsCalls[UP]).toBeGreaterThan(0)
      expect(refusing.logsCalls[BEFORE]).toBeGreaterThan(0)
      expect(refusing.logsCalls[KEYED] ?? 0).toBe(0)
      expect(refusing.logsCalls[KEYED_IN_FALLBACKS] ?? 0).toBe(0)
      expect(metrics.snapshot().historyCapped).toEqual({ principal: { 'alchemy.com#1': 1 } })
    } finally {
      proxy.stop()
    }
    const serving = chain({ refuseLogs: [UP] })
    proxy = startRpcProxy(UP, { ...opts, fetch: serving.fetch })
    try {
      expect((await getLogs(proxy, 'principal', 1_000, 1_099)).result).toEqual([])
      expect(serving.logsCalls[KEYED] ?? 0).toBe(0)
      expect(serving.logsCalls[KEYED_IN_FALLBACKS] ?? 0).toBe(0)
    } finally {
      proxy.stop()
    }
  })

  test('the real budget counters bind the upstream; an upstream with no budget is said at start; a counter that throws binds it (fails closed)', async () => {
    const lines: string[] = []
    const [log, warn] = [console.log, console.warn]
    console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    console.warn = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      const c = chain()
      const metrics = new RpcMetrics(metricsDir(), new BudgetBook({ 'infura.io': 900_000 }, {}))
      let proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, metrics, historyCap: { requests: 15, purposes: BASE, windowMs: ONE_WINDOW } })
      try {
        expect(lines.some((l) => l.includes('history cap 15 requests an hour for principal on infura.io; stranded on every provider, at least 40 and what reads 2 hours of the chain; stranded_near on every provider, at least 40 and what reads 6'))).toBe(true)
        expect((await getLogs(proxy, 'principal', 1_000, 1_099)).result).toEqual([])
        expect(historyCapped((await getLogs(proxy, 'principal', 1_100, 1_199)).error)).toBe(true)
      } finally {
        proxy.stop()
      }
      const unbudgeted = new RpcMetrics(metricsDir(), new BudgetBook({}, {}))
      proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, metrics: unbudgeted, historyCap: { requests: 15, purposes: BASE, windowMs: ONE_WINDOW } })
      try {
        expect(lines.some((l) => l.includes('the upstream infura.io has no budget'))).toBe(true)
      } finally {
        proxy.stop()
      }
      const throwing = (label: string) => {
        if (label.startsWith('infura.io')) throw new Error('counter broken')
        return null
      }
      const t = chain()
      proxy = startRpcProxy(UP, { fetch: t.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget: throwing, historyCap: { requests: 5, purposes: BASE, windowMs: ONE_WINDOW } })
      try {
        expect(historyCapped((await getLogs(proxy, 'principal', 1_000, 1_099)).error)).toBe(true)
        expect(t.logsCalls[UP] ?? 0).toBe(0)
      } finally {
        proxy.stop()
      }
    } finally {
      console.log = log
      console.warn = warn
    }
  })

  test('the search for a lost op is capped on every provider, one with no quota too; an old one never holds back the last blocks of another', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget: null, historyCap: { requests: 45, purposes: MONAD, windowMs: ONE_WINDOW } })
    try {
      for (let i = 0; i < 4; i++) expect((await getLogs(proxy, 'stranded', 1_000 + 100 * i, 1_099 + 100 * i)).result).toEqual([])
      const capped = await getLogs(proxy, 'stranded', 1_400, 1_499)
      expect(capped.result).toBeUndefined()
      expect([historyCapped(capped.error), historyTooWide(capped.error)]).toEqual([true, false])
      // A page as wide as the search asks for, with no HyperSync: refused whole, and nobody is asked.
      expect(historyTooWide((await getLogs(proxy, 'stranded', 1_400, 101_399)).error)).toBe(true)
      expect(c.logsCalls).toEqual({ [UP]: 40 })
      // Narrowed to a request each, its pages count as well.
      for (let i = 0; i < 5; i++) expect((await getLogs(proxy, 'stranded', 1_400 + 10 * i, 1_409 + 10 * i)).result).toEqual([])
      expect(historyCapped((await getLogs(proxy, 'stranded', 1_450, 1_459)).error)).toBe(true)
      expect(c.logsCalls).toEqual({ [UP]: 45 })
      expect((await getLogs(proxy, 'stranded_near', 2_000, 2_399)).result).toEqual([])
      expect(historyCapped((await getLogs(proxy, 'stranded_near', 2_400, 2_499)).error)).toBe(true)
      expect((await getLogs(proxy, 'operator', 1_200, 1_299)).result).toEqual([])
      expect(c.logsCalls).toEqual({ [UP]: 95 })
    } finally {
      proxy.stop()
    }
  })

  test('a fork on this machine is no provider: its reads are not counted', async () => {
    const c = chain()
    const proxy = startRpcProxy('http://127.0.0.1:18545', { fetch: c.fetch, trusted: [], fallbacks: [], logRanges: {}, hypersync: null, budget: null, historyCap: { requests: 0, purposes: BASE, windowMs: ONE_WINDOW } })
    try {
      for (let i = 0; i < HISTORY_CAP_REQUESTS + 5; i++) expect((await getLogs(proxy, 'stranded', 1_000, 2_000)).result).toEqual([])
    } finally {
      proxy.stop()
    }
  })

  test('with HyperSync away, the search on Monad still reads faster than the chain grows, from nodes of 100 blocks a request', async () => {
    const c = chain()
    const proxy = startRpcProxy('https://rpc.monad.xyz', { fetch: c.fetch, trusted: [], fallbacks: ['https://monad-mainnet.drpc.org'], logRanges: { 'drpc.org': 10 }, hypersync: null, budget: null, historyCap: { ...historyCapFor(143, {})!, windowMs: ONE_WINDOW } })
    try {
      // The page and the two narrower ones it goes down by (stranded.ts).
      const [page, tenth, hundredth] = [1, 10, 100].map((by) => Number(STRANDED_PAGE_BLOCKS[143]) / by) as [number, number, number]
      for (const n of [page, tenth]) expect(historyTooWide((await getLogs(proxy, 'stranded', 1, n)).error)).toBe(true)
      let read = 0
      while ((await getLogs(proxy, 'stranded', read + 1, read + hundredth)).result) read += hundredth
      expect([read, c.logsCalls]).toEqual([20_000, { 'https://rpc.monad.xyz': 200 }])
    } finally {
      proxy.stop()
    }
  })

  test('without the option (the side proxies, every other test) nothing is capped', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: RANGES, hypersync: null, budget })
    try {
      for (let i = 0; i < 4; i++) expect((await getLogs(proxy, 'principal', 1_000 + 100 * i, 1_099 + 100 * i)).result).toEqual([])
      expect(c.logsCalls[UP]).toBe(40)
    } finally {
      proxy.stop()
    }
  })
})

// The principal scan (principal-scan.ts) through a real proxy and viem client, its log reader as the boot wires it.
const SAFE = '0x5a7e0000000000000000000000000000000000b1' as Address

function principalScan(proxy: ReturnType<typeof startRpcProxy>) {
  let proxyRequests = 0
  const client = createPublicClient({ transport: http(`${proxy.url}c/principal`, { batch: true, fetchFn: (input, init) => (proxyRequests++, proxy.handle(new Request(input as string, init))) }) })
  const request = client.request as unknown as (args: { method: string; params: unknown[] }) => Promise<unknown>
  const deps: ScanDeps = {
    senders: [],
    tx: async () => null,
    owners: async () => [],
    logs: async (filter, from, to) => (await request({ method: 'eth_getLogs', params: [{ address: filter.address, topics: filter.topics, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }] })) as RawLog[],
    receipt: async () => null,
    blockTime: async (b) => 1_762_000_000n + b,
    finalized: async () => BigInt(HEAD),
  }
  const state: PrincipalScan = Object.freeze({ v: SCAN_VERSION, from: '1000', proven: true, through: null, caught: false, tokens: {}, moves: [] }) as PrincipalScan
  const step = () =>
    scanStep(state, SAFE, baseRegistry, deps, { left: 8 }).then(
      (next) => ({ next, error: null as unknown }),
      (error: unknown) => ({ next: null, error }),
    )
  return { step, state, requests: () => proxyRequests }
}

describe('the principal scan under the history cap (review round 2, P1)', () => {
  // Infura's own range on Base: a 500k-block window is 50 requests, more than the default 40.
  const ranges = { 'infura.io': 10_000, 'publicnode.com': 1 }

  test('at the default cap a 500k-block window is refused as wider than the cap: the step rejects, nothing is read as empty, the scan keeps where it was', async () => {
    const c = chain()
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [AFTER], logRanges: ranges, hypersync: null, budget, historyCap: historyCapFor(8453, {}) })
    const scan = principalScan(proxy)
    try {
      const r = await scan.step()
      expect(r.next).toBeNull()
      expect(historyCapped(r.error)).toBe(true)
      expect(historyTooWide(r.error)).toBe(true)
      // One request (-32002 is not one viem asks again); neither Infura nor the keyless node after it was asked.
      expect(scan.requests()).toBe(1)
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
      // The scan's state is untouched: the next run asks for the same window again.
      expect(scan.state).toMatchObject({ from: '1000', through: null, caught: false, moves: [] })
      expect(scan.state.window).toBeUndefined()
    } finally {
      proxy.stop()
    }
  })

  test('a keyless node before Infura that fails (503) returns its own error: the client may ask again, but Infura is never asked and nothing is empty', async () => {
    const c = chain({ down: [BEFORE] })
    const proxy = startRpcProxy(UP, { fetch: c.fetch, trusted: [], fallbacks: [BEFORE, AFTER], logRanges: ranges, hypersync: null, budget, historyCap: historyCapFor(8453, {}) })
    const scan = principalScan(proxy)
    try {
      const r = await scan.step()
      expect(r.next).toBeNull()
      expect(r.error).not.toBeNull()
      expect(historyCapped(r.error)).toBe(false)
      // viem retries a -32603: each retry asks BEFORE again and stops at Infura's cap again.
      expect(scan.requests()).toBeGreaterThan(1)
      expect(c.logsCalls[BEFORE]).toBeGreaterThan(1)
      expect(c.logsCalls[UP] ?? 0).toBe(0)
      expect(c.logsCalls[AFTER] ?? 0).toBe(0)
      expect(scan.state.window).toBeUndefined()
    } finally {
      proxy.stop()
    }
  })
})
