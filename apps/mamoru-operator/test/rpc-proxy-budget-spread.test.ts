// otto/mamoru#420: the provider a read starts at is drawn by what is left of each trusted provider's budget until its
// reset, so the budgets run down together instead of the upstream's first. Sends and log witnesses are not touched here.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RpcMetrics } from '../src/metrics.ts'
import { QuotaBook } from '../src/quota.ts'
import { BudgetBook, budgetWeights, unitsFor, type BudgetLeft } from '../src/rpc-budget.ts'
import { startRpcProxy, endpointId } from '../src/rpc-proxy.ts'

const A = 'https://a-node.quiknode.pro/key-a/'
const B = 'https://eth-mainnet.g.alchemy.com/v2/key-b'
const PUBLIC = 'https://base-rpc.publicnode.com'
const who = (u: string) => (u === A ? 'A' : u === B ? 'B' : u === PUBLIC ? 'P' : '?')
const ADDR = '0x0000000000000000000000000000000000000001'
const DAY = 86_400_000

/** Both providers at block 100; `down` answers 503, `limited` answers a burst 429. */
function world(o: { down?: Set<string>; limited?: Set<string> } = {}) {
  const calls: { who: string; method: string }[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id: number; method: string }
    calls.push({ who: who(url), method: body.method })
    if (o.down?.has(url)) return new Response('unavailable', { status: 503 })
    if (o.limited?.has(url)) return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: 429, message: 'Too many requests' } }, { status: 429 })
    if (body.method === 'eth_blockNumber') return Response.json({ jsonrpc: '2.0', id: body.id, result: '0x64' })
    if (body.method === 'eth_sendRawTransaction') return Response.json({ jsonrpc: '2.0', id: body.id, result: `0x${'ab'.repeat(32)}` })
    return Response.json({ jsonrpc: '2.0', id: body.id, result: `0x${who(url) === 'A' ? 'aa' : 'bb'}` })
  }
  return { fetch, calls }
}

async function rpc(url: string, method: string, params: unknown[] = []): Promise<any> {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return res.json()
}

/** Draws walking an even grid over [0, 1): the share each provider starts is exactly its weight's, up to 1/n. */
const grid = (n: number) => {
  let i = 0
  return () => ((i++ % n) + 0.5) / n
}

/** A fixed standing per domain, the same reset for both. */
const standings = (now: number, s: Record<string, number | null>, budget: Record<string, number>) => (domain: string): BudgetLeft | null =>
  s[domain] === undefined || s[domain] === null ? null : { left: s[domain]!, budget: budget[domain]!, resetAt: now + 10 * DAY }

describe('budget weights (otto/mamoru#420)', () => {
  const now = Date.UTC(2026, 11, 1)
  const reset = now + 10 * DAY
  const qn = (left: number): BudgetLeft => ({ left, budget: 80_000_000, resetAt: reset })
  const al = (left: number): BudgetLeft => ({ left, budget: 30_000_000, resetAt: reset })

  test('in proportion to the requests each budget still pays for, per unit of time to its reset', () => {
    const [a, b] = budgetWeights([{ domain: 'quiknode.pro', weight: 1, standing: qn(80_000_000) }, { domain: 'alchemy.com', weight: 1, standing: al(30_000_000) }], 'eth_call', now)
    const expected = 80_000_000 / unitsFor('quiknode.pro', 'eth_call') / (30_000_000 / unitsFor('alchemy.com', 'eth_call'))
    expect(a! / b!).toBeCloseTo(expected, 6)
    // A budget half spent weighs half; a configured weight multiplies it.
    const [c, d] = budgetWeights([{ domain: 'quiknode.pro', weight: 1, standing: qn(40_000_000) }, { domain: 'alchemy.com', weight: 2, standing: al(30_000_000) }], 'eth_call', now)
    expect(c! / d!).toBeCloseTo(expected / 2 / 2, 6)
  })

  test('a budget that resets sooner is spent faster', () => {
    const soon = budgetWeights([{ domain: 'alchemy.com', weight: 1, standing: { left: 1_000, budget: 30_000_000, resetAt: now + DAY } }, { domain: 'quiknode.pro', weight: 1, standing: { left: 1_000, budget: 80_000_000, resetAt: now + 4 * DAY } }], 'eth_blockNumber', now)
    expect(soon[0]! / soon[1]!).toBeCloseTo((4 * unitsFor('quiknode.pro', 'eth_blockNumber')) / unitsFor('alchemy.com', 'eth_blockNumber'), 6)
  })

  test('two keys on one plan share its budget; weight 0 and a spent budget weigh 0', () => {
    const w = budgetWeights(
      [
        { domain: 'alchemy.com', weight: 1, standing: al(30_000_000) },
        { domain: 'alchemy.com', weight: 1, standing: al(30_000_000) },
        { domain: 'quiknode.pro', weight: 0, standing: qn(80_000_000) },
      ],
      'eth_call',
      now,
    )
    const alone = budgetWeights([{ domain: 'alchemy.com', weight: 1, standing: al(30_000_000) }], 'eth_call', now)
    expect(w[0]! + w[1]!).toBeCloseTo(alone[0]!, 12)
    expect(w[2]).toBe(0)
    expect(budgetWeights([{ domain: 'alchemy.com', weight: 1, standing: al(0) }], 'eth_call', now)).toEqual([0])
  })

  test('without a budget: the mean rate of those with one; the configured weights when none has one; alone when every budget is spent', () => {
    const w = budgetWeights([{ domain: 'quiknode.pro', weight: 1, standing: qn(80_000_000) }, { domain: 'drpc.org', weight: 1, standing: null }], 'eth_call', now)
    expect(w[1]).toBeCloseTo(w[0]!, 12)
    expect(budgetWeights([{ domain: 'drpc.org', weight: 3, standing: null }, { domain: 'x.io', weight: 1, standing: null }], 'eth_call', now)).toEqual([3, 1])
    expect(budgetWeights([{ domain: 'alchemy.com', weight: 1, standing: al(0) }, { domain: 'drpc.org', weight: 2, standing: null }], 'eth_call', now)).toEqual([0, 2])
  })
})

describe('read spread by budget through the proxy (otto/mamoru#420)', () => {
  test('distribution: heads start at each trusted provider in proportion to its budget left', async () => {
    const now = Date.now()
    const w = world()
    const n = 200
    const budget = standings(now, { 'quiknode.pro': 80_000_000, 'alchemy.com': 30_000_000 }, { 'quiknode.pro': 80_000_000, 'alchemy.com': 30_000_000 })
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [B], fallbacks: [PUBLIC], logRanges: {}, headLag: 0n, quota: new QuotaBook(), budget, random: grid(n) })
    try {
      for (let i = 0; i < n; i++) await rpc(proxy.url, 'eth_blockNumber')
    } finally {
      proxy.stop()
    }
    const share = w.calls.filter((c) => c.who === 'A').length / n
    const ra = 80_000_000 / unitsFor('quiknode.pro', 'eth_blockNumber')
    const rb = 30_000_000 / unitsFor('alchemy.com', 'eth_blockNumber')
    expect(Math.abs(share - ra / (ra + rb))).toBeLessThanOrEqual(1 / n)
    // Every head went to a trusted provider, one request each: no public node, no retries.
    expect(w.calls.length).toBe(n)
    expect(w.calls.some((c) => c.who === 'P')).toBe(false)
  })

  test('budget exhaustion: a spent budget never starts a read, yet still answers when the other fails', async () => {
    const now = Date.now()
    const down = new Set<string>()
    const w = world({ down })
    const budget = standings(now, { 'quiknode.pro': 0, 'alchemy.com': 30_000_000 }, { 'quiknode.pro': 80_000_000, 'alchemy.com': 30_000_000 })
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [B], fallbacks: [PUBLIC], logRanges: {}, headLag: 0n, quota: new QuotaBook(), budget, random: grid(10) })
    try {
      for (let i = 0; i < 10; i++) await rpc(proxy.url, 'eth_blockNumber')
      expect(w.calls.map((c) => c.who)).toEqual(Array(10).fill('B'))
      // B goes down: the read falls over to A, whose counted budget is spent but whose provider still serves.
      down.add(B)
      w.calls.length = 0
      expect((await rpc(proxy.url, 'eth_blockNumber')).result).toBe('0x64')
      expect(w.calls.map((c) => c.who)).toEqual(['B', 'A'])
    } finally {
      proxy.stop()
    }
  })

  test('failover: a read drawn at a rate-limited provider is answered by the next trusted one, which starts the next draws', async () => {
    const now = Date.now()
    const limited = new Set<string>([B])
    const w = world({ limited })
    // B has by far the most left: every draw picks it.
    const budget = standings(now, { 'quiknode.pro': 1_000, 'alchemy.com': 30_000_000 }, { 'quiknode.pro': 80_000_000, 'alchemy.com': 30_000_000 })
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [B], fallbacks: [PUBLIC], logRanges: {}, headLag: 0n, quota: new QuotaBook(), budget, random: () => 0.5 })
    try {
      await rpc(proxy.url, 'eth_blockNumber')
      await rpc(proxy.url, 'eth_blockNumber')
      const r = await rpc(proxy.url, 'eth_call', [{ to: ADDR, data: '0x' }, '0x64'])
      expect(r.result).toBe('0xaa')
      // First head: B refuses, A answers. B is cooling after that: the next head and the pinned read start at A.
      expect(w.calls.map((c) => c.who)).toEqual(['B', 'A', 'A', 'A'])
    } finally {
      proxy.stop()
    }
  })

  test('sends keep their fan-out order whatever the budgets', async () => {
    const now = Date.now()
    const w = world({ down: new Set([A]) })
    const budget = standings(now, { 'quiknode.pro': 80_000_000, 'alchemy.com': 0 }, { 'quiknode.pro': 80_000_000, 'alchemy.com': 30_000_000 })
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [B], fallbacks: [PUBLIC], logRanges: {}, headLag: 0n, quota: new QuotaBook(), budget, random: () => 0 })
    try {
      await rpc(proxy.url, 'eth_sendRawTransaction', ['0x02'])
      expect(w.calls.map((c) => c.who)).toEqual(['A', 'B'])
    } finally {
      proxy.stop()
    }
  })

  test("by default the budgets the operator's metrics count weigh the spread: a spent one is left out of the draw", async () => {
    const book = new BudgetBook({ 'quiknode.pro': 80_000_000, 'alchemy.com': 100 }, {})
    const metrics = new RpcMetrics(mkdtempSync(join(tmpdir(), 'rpc-budget-spread-')), book)
    // Spend Alchemy's whole budget in this process's count.
    for (let i = 0; i < 20; i++) metrics.recordRequest('alchemy.com', 'eth_call', false, Date.now(), undefined, endpointId(A))
    expect(metrics.budgetLeft('alchemy.com', Date.now(), endpointId(A))?.left).toBe(0)
    const w = world()
    const proxy = startRpcProxy(A, { fetch: w.fetch, trusted: [B], fallbacks: [PUBLIC], logRanges: {}, headLag: 0n, quota: new QuotaBook(), metrics, random: grid(5) })
    try {
      for (let i = 0; i < 5; i++) await rpc(proxy.url, 'eth_blockNumber')
      expect(w.calls.map((c) => c.who)).toEqual(Array(5).fill('A'))
    } finally {
      proxy.stop()
    }
  })
})
