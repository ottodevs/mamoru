// otto/mamoru#601: two keys of one host are extra capacity (labels, quota, budget per key); independence still needs two hosts.
import { describe, expect, test } from 'bun:test'
import { DEFAULT_RECOVERY_WATCH_MS, parseRecoveryWatchMs, parseTrustedRpc } from '../src/boot.ts'
import { QuotaBook } from '../src/quota.ts'
import { readFileSync } from 'node:fs'
import { HYPERSYNC_TAIL_LABEL } from '../src/chain-tail.ts'
import { CU_TABLE } from '../src/metrics.ts'
import { BudgetBook, budgetsFromEnv, budgetWeights, NO_BUDGET_ENDPOINT, unitOf, unitsFor } from '../src/rpc-budget.ts'
import { endpointId, FLEET_ANCHOR_METHOD, HYPERSYNC_LABEL, labelProviders, providerList, sameUrlKey, startRpcProxy } from '../src/rpc-proxy.ts'

const A1 = 'https://base-mainnet.g.alchemy.com/v2/synthetic-key-one'
const A2 = 'https://base-mainnet.g.alchemy.com/v2/synthetic-key-two'
const OTHER = 'https://base.example-rpc.test/synthetic-key'
const SPENT = { code: 429, message: 'Monthly capacity limit exceeded. Visit https://dashboard.alchemy.com/settings/billing to upgrade your scaling policy for continued service.' }

describe('MAMORU_RPC_TRUSTED with several keys on one host', () => {
  test('two URLs on one host are accepted with two labels, beside another host', () => {
    const t = parseTrustedRpc(`${A1},${A2},${OTHER}`)
    expect(t.map((x) => x.label)).toEqual(['alchemy.com#1', 'alchemy.com#2', 'example-rpc.test'])
    expect(t.map((x) => x.url)).toEqual([A1, A2, OTHER])
    for (const x of t) expect(x.label).not.toContain('synthetic-key')
  })
  test('an exact duplicate URL is refused, without echoing the path', () => {
    expect(() => parseTrustedRpc(`${A1},${OTHER},${A1}`)).toThrow('listed twice')
    try {
      parseTrustedRpc(`${A1},${OTHER},${A1}`)
    } catch (e) {
      expect((e as Error).message).not.toContain('synthetic-key')
    }
  })
  test('one host, even with two keys, is not independent', () => {
    expect(() => parseTrustedRpc(`${A1},${A2}`)).toThrow('distinct provider domains')
    expect(() => parseTrustedRpc(A1)).toThrow('distinct provider domains')
  })
  test('keys on their own subdomains of one provider are one source (QuickNode, Alchemy networks)', () => {
    expect(() => parseTrustedRpc('https://a.quiknode.pro/k1,https://b.quiknode.pro/k2')).toThrow('distinct provider domains')
    expect(() => parseTrustedRpc('https://base-mainnet.g.alchemy.com/v2/k1,https://eth-mainnet.g.alchemy.com/v2/k2')).toThrow('distinct provider domains')
    const t = parseTrustedRpc(`https://a.quiknode.pro/k1,https://b.quiknode.pro/k2,${OTHER}`)
    expect(t.map((x) => x.label)).toEqual(['quiknode.pro#1', 'quiknode.pro#2', 'example-rpc.test'])
    for (const x of t) expect(x.label).not.toMatch(/^[ab]\./)
  })
  test('one key spelled two ways is a duplicate: case, trailing slash, fragment, query order', () => {
    for (const dup of [`${A1}/`, A1.replace('https://base-mainnet.g.alchemy.com', 'HTTPS://BASE-MAINNET.G.ALCHEMY.COM'), `${A1}#frag`]) {
      expect(() => parseTrustedRpc(`${A1},${OTHER},${dup}`)).toThrow('listed twice')
    }
    expect(() => parseTrustedRpc(`https://x.example/rpc?b=2&a=1,${OTHER},https://x.example/rpc?a=1&b=2`)).toThrow('listed twice')
    // A different key in the query or the path is another account.
    expect(parseTrustedRpc(`https://x.example/rpc?key=1,https://x.example/rpc?key=2,${OTHER}`)).toHaveLength(3)
  })
  test('trusted labels are the running proxy\'s own, in any spelling, with a fallback sharing a trusted domain', () => {
    const FB = 'https://base-mainnet.g.alchemy.com/v2/synthetic-key-fallback'
    const ROUTER = 'https://router.example-lasso.test/rpc'
    const respelled = `${A1.replace('https://base-mainnet.g.alchemy.com', 'HTTPS://BASE-MAINNET.G.ALCHEMY.COM')}/`
    const proxy = startRpcProxy(A1, { fetch: async () => new Response('{}'), trusted: [respelled, A2, OTHER], fallbacks: [FB], routers: [ROUTER], logRanges: {} })
    proxy.stop()
    const t = parseTrustedRpc(`${respelled},${A2},${OTHER}`, { labelOf: proxy.labelOf, routers: [ROUTER] })
    // The respelled upstream is the upstream's own endpoint, not a second account.
    expect(t.map((x) => x.label)).toEqual(['alchemy.com#1', 'alchemy.com#2', 'example-rpc.test'])
    expect(proxy.labelOf(A1)).toBe('alchemy.com#1')
    expect(proxy.labelOf(FB)).toBe('alchemy.com#3')
    expect(t.map((x) => x.label)).toEqual([proxy.labelOf(respelled), proxy.labelOf(A2), proxy.labelOf(OTHER)])
  })
  test('a trusted URL that is also a router refuses the boot', () => {
    expect(() => parseTrustedRpc(`${A1},${OTHER}`, { labelOf: () => 'x', routers: [`${OTHER}/`] })).toThrow('a router is never trusted')
  })
  test('a loopback upstream keeps the configured trusted list as its trusted fallbacks', () => {
    const lo = 'http://127.0.0.1:8545/'
    const r = providerList(lo, { trusted: [lo, A1, A2], fallbacks: [OTHER], local: true })
    expect(r.trustedFallbacks).toEqual([A1, A2])
    expect(r.trusted).toEqual([lo])
    expect(r.providers).toEqual([lo])
    const remote = providerList(A1, { trusted: [A1, A2], fallbacks: [OTHER] })
    expect(remote.trustedFallbacks).toEqual([A2])
    expect(remote.providers).toEqual([A1, A2, OTHER])
  })
  test('two basic-auth keys on one host are two accounts', () => {
    const t = parseTrustedRpc(`https://user1:pw1@base.example-rpc.test/rpc,https://user2:pw2@base.example-rpc.test/rpc,${A1}`)
    expect(t).toHaveLength(3)
    expect(t.map((x) => x.label)).toEqual(['example-rpc.test#1', 'example-rpc.test#2', 'alchemy.com'])
    expect(() => parseTrustedRpc(`https://user1:pw1@base.example-rpc.test/rpc,https://USER1:pw1@base.example-rpc.test/rpc/,${A1}`)).not.toThrow()
    expect(() => parseTrustedRpc(`https://user1:pw1@base.example-rpc.test/rpc,https://user1:pw1@BASE.example-rpc.test/rpc/,${A1}`)).toThrow('listed twice')
  })
})

describe('independence by provider domain in the proxy paths (otto/mamoru#601)', () => {
  const Q1 = 'https://a.quiknode.pro/synthetic-one/'
  const Q2 = 'https://b.quiknode.pro/synthetic-two/'
  test('eth_getLogs: another subdomain of the upstream provider is no witness', async () => {
    const asked: string[] = []
    const fetch = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id: number; method: string }
      asked.push(`${url} ${body.method}`)
      return Response.json({ jsonrpc: '2.0', id: body.id, result: body.method === 'eth_blockNumber' ? '0x100' : [] })
    }
    const proxy = startRpcProxy(Q1, { fetch, fallbacks: [Q2], logRanges: {} })
    try {
      const res = await globalThis.fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: '0x10', toBlock: '0x19' }] }) })
      const r = (await res.json()) as { result?: unknown; error?: { message: string } }
      expect(r.result).toBeUndefined()
      expect(r.error!.message).toContain('another operator')
      expect(asked.filter((a) => a.includes('eth_getLogs'))).toHaveLength(0)
    } finally {
      proxy.stop()
    }
  })
  test('the fleet anchor: two subdomains of one provider are not two sources', async () => {
    const fetch = async (_url: string, init: RequestInit) => Response.json({ jsonrpc: '2.0', id: (JSON.parse(String(init.body)) as { id: number }).id, result: '0x64' })
    const proxy = startRpcProxy(Q1, { fetch, trusted: [Q2], fallbacks: [], logRanges: {}, headLag: 0n, quota: new QuotaBook() })
    try {
      const res = await globalThis.fetch(`${proxy.url}c/fleet`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: FLEET_ANCHOR_METHOD, params: [{ number: '0x50' }] }) })
      const r = (await res.json()) as { result?: unknown; error?: { message: string } }
      expect(r.result).toBeUndefined()
      expect(r.error!.message).toContain('no independent trusted provider')
    } finally {
      proxy.stop()
    }
  })
})

describe('labels, quota and budget per key of one host', () => {
  test('providers of one domain are labelled #1 and #2', () => {
    expect([...labelProviders([A1, A2, OTHER]).values()]).toEqual(['alchemy.com#1', 'alchemy.com#2', 'example-rpc.test'])
  })

  test('a spent plan on one label leaves the sibling serving', async () => {
    const calls: string[] = []
    const fetch = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id: number }
      calls.push(url)
      if (url === A1) return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: SPENT }), { status: 429 })
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0x10' }), { status: 200 })
    }
    const quota = new QuotaBook()
    const proxy = startRpcProxy(A1, { fetch, trusted: [A2, OTHER], fallbacks: [], logRanges: {}, quota, weights: {}, random: () => 0 })
    try {
      for (let i = 0; i < 4; i++) {
        const res = await globalThis.fetch(proxy.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }, '0x10'] }) })
        expect(((await res.json()) as { result: string }).result).toBe('0x10')
      }
      expect(quota.down(A1)).toBe(true)
      expect(quota.down(A2)).toBe(false)
      expect(quota.snapshot().map((e) => e.label)).toEqual(['alchemy.com#1'])
      expect(JSON.stringify(quota.snapshot())).not.toContain('synthetic-key')
      expect(calls.filter((u) => u === A1)).toHaveLength(1)
    } finally {
      proxy.stop()
    }
  })

  const NOW = Date.UTC(2026, 11, 10)
  const START = Date.UTC(2026, 11, 1)
  const rec = (book: BudgetBook, label: string, id: string, n: number, now = NOW) => {
    for (let i = 0; i < n; i++) book.record(label, id, 'eth_blockNumber', now) // 10 CU each
  }
  const quietly = <T>(f: () => T): { out: T; alerts: string[] } => {
    const lines: string[] = []
    const real = console.error
    console.error = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      return { out: f(), alerts: lines.filter((l) => l.startsWith('[alert]')) }
    } finally {
      console.error = real
    }
  }

  test('a domain cap sums every endpoint of the domain; the rows show both endpoints and the domain', () => {
    const book = new BudgetBook({ 'alchemy.com': 1000 }, {})
    const { alerts } = quietly(() => (rec(book, 'alchemy.com#1', 'e1', 40), rec(book, 'alchemy.com#2', 'e2', 30)))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('RPC provider alchemy.com at 70%')
    expect(alerts[0]).toContain('(700/1000 cu')
    expect(book.left('alchemy.com#1', 'e1', NOW)).toMatchObject({ left: 300, budget: 1000, key: 'alchemy.com' })
    expect(book.left('alchemy.com#2', 'e2', NOW)).toMatchObject({ left: 300, key: 'alchemy.com' })
    expect(book.snapshot(NOW).map((r) => [r.provider, r.scope, r.used, r.budget])).toEqual([['alchemy.com', 'domain', 700, 1000], ['alchemy.com#1', 'endpoint', 400, null], ['alchemy.com#2', 'endpoint', 300, null]])
  })

  test('reordering the URLs moves no usage: counts follow the endpoint id, the label cap follows the label', () => {
    const caps = { 'alchemy.com#1': 1000, 'alchemy.com#2': 5000 }
    const book = new BudgetBook(caps, {})
    rec(book, 'alchemy.com#1', 'e1', 40)
    rec(book, 'alchemy.com#2', 'e2', 10)
    const saved = JSON.parse(JSON.stringify(book.toJSON(NOW)))
    // Restart with the URLs swapped: e2 is now #1, e1 is now #2.
    const after = new BudgetBook(caps, {})
    after.load(saved, NOW)
    after.register('e2', 'alchemy.com#1')
    after.register('e1', 'alchemy.com#2')
    expect(after.left('alchemy.com#2', 'e1', NOW)!.left).toBe(5000 - 400)
    expect(after.left('alchemy.com#1', 'e2', NOW)!.left).toBe(1000 - 100)
    expect(JSON.stringify(saved)).not.toContain('http')
    expect(Object.keys(saved.endpoints).sort()).toEqual(['e1', 'e2'])
  })

  test('a label cap added then removed mid-cycle: usage is never lost, the domain cap still sums every endpoint', () => {
    const dom = { 'alchemy.com': 1000 }
    const one = new BudgetBook(dom, {})
    rec(one, 'alchemy.com#1', 'e1', 20)
    rec(one, 'alchemy.com#2', 'e2', 10)
    expect(one.left('alchemy.com#1', 'e1', NOW)!.left).toBe(700)
    // A label cap is added for #1 (both caps now apply to it, the tighter one is the standing).
    const two = new BudgetBook({ ...dom, 'alchemy.com#1': 300 }, {})
    two.load(JSON.parse(JSON.stringify(one.toJSON(NOW))), NOW)
    two.register('e1', 'alchemy.com#1')
    two.register('e2', 'alchemy.com#2')
    expect(two.left('alchemy.com#1', 'e1', NOW)).toMatchObject({ left: 100, budget: 300, key: 'ep:e1' })
    rec(two, 'alchemy.com#1', 'e1', 5)
    // ... and removed again: back to the domain cap, which counts what #1 and #2 both used.
    const three = new BudgetBook(dom, {})
    three.load(JSON.parse(JSON.stringify(two.toJSON(NOW))), NOW)
    three.register('e1', 'alchemy.com#1')
    three.register('e2', 'alchemy.com#2')
    expect(three.left('alchemy.com#1', 'e1', NOW)).toMatchObject({ left: 650, key: 'alchemy.com' })
    expect(three.left('alchemy.com#2', 'e2', NOW)!.left).toBe(650)
  })

  test('an unbudgeted label next to a label-capped sibling: the domain row still shows the shared usage', () => {
    const book = new BudgetBook({ 'alchemy.com': 1000, 'alchemy.com#1': 400 }, {})
    rec(book, 'alchemy.com#1', 'e1', 10)
    rec(book, 'alchemy.com#2', 'e2', 20)
    const rows = book.snapshot(NOW).map((r) => [r.provider, r.scope, r.used, r.budget])
    expect(rows).toEqual([['alchemy.com', 'domain', 300, 1000], ['alchemy.com#1', 'endpoint', 100, 400], ['alchemy.com#2', 'endpoint', 200, null]])
    expect(book.left('alchemy.com#1', 'e1', NOW)).toMatchObject({ left: 300, key: 'ep:e1' })
    expect(book.left('alchemy.com#2', 'e2', NOW)).toMatchObject({ left: 700, key: 'alchemy.com' })
  })

  test('zero on a label from the env leaves that account without a cap of its own; defaults give way to label caps', () => {
    const env = budgetsFromEnv({ MAMORU_RPC_MONTHLY_BUDGET: 'alchemy.com#1=1000,alchemy.com#2=0' })
    expect(env).toEqual({ 'quiknode.pro': 80_000_000, 'alchemy.com#1': 1000, 'alchemy.com#2': 0 })
    const book = new BudgetBook(env, {})
    rec(book, 'alchemy.com#1', 'e1', 10)
    rec(book, 'alchemy.com#2', 'e2', 10)
    expect(book.left('alchemy.com#2', 'e2', NOW)).toBeNull()
    expect(book.left('alchemy.com#1', 'e1', NOW)!.left).toBe(900)
    expect(budgetsFromEnv({ MAMORU_RPC_MONTHLY_BUDGET: 'alchemy.com=0' })['alchemy.com']).toBeUndefined()
  })

  test('the legacy bare-domain row: usage of the domain cap, the starting usage of every label cap, dropped at reset', () => {
    const legacy = { 'alchemy.com': { start: START, since: START, units: 750, alerted: 0.7 } }
    const shared = new BudgetBook({ 'alchemy.com': 1000 }, {})
    shared.load(legacy, NOW)
    expect(shared.left('alchemy.com#1', 'e1', NOW)!.left).toBe(250)
    rec(shared, 'alchemy.com#2', 'e2', 1)
    expect(shared.left('alchemy.com#1', 'e1', NOW)!.left).toBe(240)
    // The 0.7 mark is carried: no second page for the line already paged.
    expect(quietly(() => rec(shared, 'alchemy.com#1', 'e1', 1)).alerts).toHaveLength(0)
    const split = new BudgetBook({ 'alchemy.com#1': 1000, 'alchemy.com#2': 1000 }, {})
    split.load(legacy, NOW)
    expect(split.left('alchemy.com#1', 'e1', NOW)!.left).toBe(250)
    expect(split.left('alchemy.com#2', 'e2', NOW)!.left).toBe(250)
    // Kept with the counts until the cycle ends, then gone.
    const saved = JSON.parse(JSON.stringify(split.toJSON(NOW)))
    expect(saved.legacy['alchemy.com'].units).toBe(750)
    const next = Date.UTC(2027, 0, 5)
    expect(split.left('alchemy.com#1', 'e1', next)!.left).toBe(1000)
    expect(JSON.parse(JSON.stringify(split.toJSON(next))).legacy).toEqual({})
    // A count of the previous cycle is not carried either.
    const stale = new BudgetBook({ 'alchemy.com': 1000 }, {})
    stale.load({ 'alchemy.com': { start: Date.UTC(2026, 10, 1), since: Date.UTC(2026, 10, 1), units: 999, alerted: 0.9 } })
    expect(stale.left('alchemy.com#1', 'e1', NOW)!.left).toBe(1000)
  })

  test('reset: a new cycle starts every endpoint and cap from zero', () => {
    const book = new BudgetBook({ 'alchemy.com': 1000, 'alchemy.com#1': 500 }, {})
    rec(book, 'alchemy.com#1', 'e1', 30)
    expect(book.left('alchemy.com#1', 'e1', NOW)!.left).toBe(200)
    const next = Date.UTC(2027, 0, 2)
    expect(book.left('alchemy.com#1', 'e1', next)!.left).toBe(500)
    expect(book.snapshot(next).map((r) => r.used)).toEqual([0, 0])
    expect(quietly(() => rec(book, 'alchemy.com#1', 'e1', 36, next)).alerts).toHaveLength(1)
  })

  test('a custom reset day is the domain\'s for every endpoint: the same cycle in record, left and snapshot', () => {
    const reset = { 'quiknode.pro': 14 }
    for (const caps of [{ 'quiknode.pro': 100_000 }, { 'quiknode.pro#2': 100_000 }] as Record<string, number>[]) {
      const book = new BudgetBook(caps, reset)
      book.record('quiknode.pro#2', 'e2', 'eth_call', NOW)
      const row = book.snapshot(NOW).find((r) => r.budget !== null)!
      expect(Date.parse(row.cycleStart)).toBe(Date.UTC(2026, 10, 14))
      expect(Date.parse(row.resetAt)).toBe(Date.UTC(2026, 11, 14))
      expect(book.left('quiknode.pro#2', 'e2', NOW)).toMatchObject({ left: 100_000 - 20, resetAt: Date.UTC(2026, 11, 14) })
      const again = new BudgetBook(caps, reset)
      again.load(JSON.parse(JSON.stringify(book.toJSON(NOW))), NOW)
      expect(again.left('quiknode.pro#2', 'e2', NOW)!.left).toBe(100_000 - 20)
    }
  })

  test('labelled Alchemy keys are priced in CU, not one per request', () => {
    const now = Date.UTC(2026, 11, 10)
    expect(unitsFor('alchemy.com#2', 'eth_getLogs')).toBe(CU_TABLE.eth_getLogs!)
    expect(unitOf('alchemy.com#2')).toBe('cu')
    expect(unitOf('quiknode.pro#1')).toBe('credits')
    const book = new BudgetBook({ 'alchemy.com#2': 100_000 }, {})
    book.record('alchemy.com#2', 'alchemy.com#2', 'eth_getLogs', now)
    expect(book.left('alchemy.com#2', 'alchemy.com#2', now)!.left).toBe(100_000 - CU_TABLE.eth_getLogs!)
    const w = budgetWeights([{ domain: 'alchemy.com#2', weight: 1, standing: book.left('alchemy.com#2', 'alchemy.com#2', now)! }, { domain: 'drpc.org', weight: 1, standing: { left: 100_000, budget: 100_000, resetAt: book.left('alchemy.com#2', 'alchemy.com#2', now)!.resetAt } }], 'eth_getLogs', now)
    // Same units left, but a CU-priced request costs more than one: the Alchemy account is asked for fewer.
    expect(w[0]).toBeLessThan(w[1]!)
  })

  test('labels of one shared domain budget split its rate between them; separate accounts each keep their own', () => {
    const now = Date.UTC(2026, 11, 10)
    const standing = (key: string) => ({ left: 1000, budget: 1000, resetAt: now + 86_400_000, key })
    const shared = budgetWeights([{ domain: 'alchemy.com#1', weight: 1, standing: standing('alchemy.com') }, { domain: 'alchemy.com#2', weight: 1, standing: standing('alchemy.com') }], 'eth_call', now)
    const apart = budgetWeights([{ domain: 'alchemy.com#1', weight: 1, standing: standing('alchemy.com#1') }, { domain: 'alchemy.com#2', weight: 1, standing: standing('alchemy.com#2') }], 'eth_call', now)
    expect(apart[0]).toBeCloseTo(shared[0]! * 2, 12)
  })

  test('an exhausted label weighs 0 while its sibling keeps its own share', () => {
    const now = Date.UTC(2026, 11, 10)
    const w = budgetWeights(
      [
        { domain: 'alchemy.com#1', weight: 1, standing: { left: 0, budget: 1000, resetAt: now + 86_400_000 } },
        { domain: 'alchemy.com#2', weight: 1, standing: { left: 1000, budget: 1000, resetAt: now + 86_400_000 } },
      ],
      'eth_call',
      now,
    )
    expect(w[0]).toBe(0)
    expect(w[1]).toBeGreaterThan(0)
  })
})

describe('MAMORU_RECOVERY_WATCH_MS', () => {
  test('default is five minutes; a value from 60 s to 1 h is taken', () => {
    expect(DEFAULT_RECOVERY_WATCH_MS).toBe(300_000)
    expect(parseRecoveryWatchMs(undefined)).toBe(300_000)
    expect(parseRecoveryWatchMs('  ')).toBe(300_000)
    expect(parseRecoveryWatchMs('60000')).toBe(60_000)
    expect(parseRecoveryWatchMs('900000')).toBe(900_000)
    expect(parseRecoveryWatchMs('3600000')).toBe(3_600_000)
  })
  test('non-numbers and values out of range are refused', () => {
    for (const bad of ['abc', '5m', '1.5e5', '-1', '59999', '3600001', '0', 'NaN', 'Infinity']) expect(() => parseRecoveryWatchMs(bad)).toThrow('MAMORU_RECOVERY_WATCH_MS')
  })
})

describe('round 6 (otto/mamoru#601)', () => {
  const NOW = Date.UTC(2026, 11, 10)
  const quietly = <T>(f: () => T): T => {
    const real = console.error
    console.error = () => {}
    try {
      return f()
    } finally {
      console.error = real
    }
  }
  const quietlyLines = (f: () => unknown): string[] => {
    const lines: string[] = []
    const real = console.error
    console.error = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      f()
    } finally {
      console.error = real
    }
    return lines
  }
  const full = (book: BudgetBook) => quietly(() => {
    for (let i = 0; i < 64; i++) book.record(`alchemy.com#${i + 1}`, `ep${i}`, 'eth_blockNumber', NOW)
  })

  test('the overflow counter is read on reload whatever the number of endpoints, and counts toward the domain', () => {
    const caps = { 'alchemy.com': 1000 }
    const book = new BudgetBook(caps, {})
    full(book) // 640 units
    quietly(() => {
      for (let i = 0; i < 36; i++) book.record('alchemy.com#99', 'late', 'eth_blockNumber', NOW) // 360 into overflow
    })
    expect(book.left('alchemy.com#1', 'ep0', NOW)!.left).toBe(0)
    const again = new BudgetBook(caps, {})
    again.load(JSON.parse(JSON.stringify(book.toJSON(NOW))), NOW)
    expect(again.left('alchemy.com#1', 'ep0', NOW)!.left).toBe(0)
  })

  test('a label cap sees the spend that landed in overflow past 64 endpoints', () => {
    const book = new BudgetBook({ 'alchemy.com#70': 20 }, {})
    full(book)
    quietly(() => {
      for (let i = 0; i < 10; i++) book.record('alchemy.com#70', 'late', 'eth_blockNumber', NOW) // 100 units, all in overflow
    })
    expect(book.left('alchemy.com#70', 'late', NOW)!.left).toBe(0)
  })

  test('a label cap keeps the overflow it was charged when its endpoint later gets a record of its own in the same cycle', () => {
    // Cycles are per domain: B's reset (day 14) frees slots while A's cycle (day 1) goes on.
    const reset = { 'drpc.org': 14 }
    const LATER = Date.UTC(2026, 11, 15)
    const book = new BudgetBook({ 'alchemy.com#99': 1000 }, reset)
    const spent = quietlyLines(() => {
      for (let i = 0; i < 32; i++) book.record(`alchemy.com#${i + 1}`, `a${i}`, 'eth_blockNumber', NOW)
      for (let i = 0; i < 32; i++) book.record(`drpc.org#${i + 1}`, `b${i}`, 'eth_call', NOW)
      for (let i = 0; i < 90; i++) book.record('alchemy.com#99', 'x', 'eth_blockNumber', NOW) // 900 units into A's overflow
    })
    expect(spent.filter((l) => l.startsWith('[alert]') && l.includes('alchemy.com#99'))).toHaveLength(2)
    expect(book.left('alchemy.com#99', 'x', NOW)!.left).toBe(100)
    // B rolled: its 32 records are pruned when X (of A) is next recorded, and X now has a record of its own.
    // The record where X gets its own counter (910/1000): the 70% and 90% lines were paged on the way to 900, none again.
    const moved = quietlyLines(() => book.record('alchemy.com#99', 'x', 'eth_blockNumber', LATER))
    expect(moved.filter((l) => l.startsWith('[alert]') && l.includes('alchemy.com#99'))).toHaveLength(0)
    expect(book.left('alchemy.com#99', 'x', LATER)!.left).toBe(1000 - 10 - 900) // 90, not 990
  })

  test('a label-only cap alerts at 70% and 90% exactly once past 64 endpoints, on the use left() charges', () => {
    const book = new BudgetBook({ 'alchemy.com#70': 1000 }, {})
    full(book)
    const lines: string[] = []
    const real = console.error
    console.error = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      for (let i = 0; i < 90; i++) book.record('alchemy.com#70', 'late', 'eth_blockNumber', NOW) // 900 into overflow
    } finally {
      console.error = real
    }
    const alerts = lines.filter((l) => l.startsWith('[alert]') && l.includes('alchemy.com#70'))
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toContain('at 70%')
    expect(alerts[1]).toContain('at 90%')
    expect(book.left('alchemy.com#70', 'late', NOW)!.left).toBe(100)
  })

  test('overflow spend alerts every capped label of the domain, once per threshold', () => {
    const book = new BudgetBook({ 'alchemy.com#70': 1000, 'alchemy.com#71': 1000 }, {})
    full(book)
    // Both capped accounts have an endpoint (registered, not yet counted on their own).
    book.register('epA', 'alchemy.com#70')
    book.register('epB', 'alchemy.com#71')
    const lines = quietlyLines(() => {
      for (let i = 0; i < 90; i++) book.record('alchemy.com#70', 'epA', 'eth_blockNumber', NOW) // 900 into overflow through A
    })
    const of = (label: string) => lines.filter((l) => l.startsWith('[alert]') && l.includes(`provider ${label} `))
    for (const label of ['alchemy.com#70', 'alchemy.com#71']) {
      expect(of(label)).toHaveLength(2)
      expect(of(label)[0]).toContain('at 70%')
      expect(of(label)[1]).toContain('at 90%')
    }
    expect(book.left('alchemy.com#71', 'epB', NOW)!.left).toBe(100)
  })

  test('the proxy, the chain tail and the backfill count HyperSync under one id', () => {
    expect(HYPERSYNC_TAIL_LABEL).toBe(HYPERSYNC_LABEL)
    // boot.ts passes the label itself as the id for the tail and HYPERSYNC_LABEL for the backfill and the proxy.
    const boot = readFileSync(new URL('../src/boot.ts', import.meta.url), 'utf8')
    expect(boot).toContain("'tail', label)")
    expect(boot).toContain("'snapshot', HYPERSYNC_LABEL)")
  })
})

describe('round 4 (otto/mamoru#601)', () => {
  const NOW = Date.UTC(2026, 11, 10)
  const quietly = <T>(f: () => T): { out: T; lines: string[] } => {
    const lines: string[] = []
    const real = console.error
    console.error = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
    try {
      return { out: f(), lines }
    } finally {
      console.error = real
    }
  }

  test('one normalisation: reordered query parameters are one endpoint id, and one duplicate', () => {
    const a = 'https://x.example-rpc.test/rpc?b=2&a=1#frag'
    const b = 'HTTPS://X.example-rpc.test/rpc/?a=1&b=2'
    expect(sameUrlKey(a)).toBe(sameUrlKey(b))
    expect(endpointId(a)).toBe(endpointId(b))
    expect(endpointId(a)).not.toBe(endpointId('https://x.example-rpc.test/rpc?a=1&b=3'))
    expect(() => parseTrustedRpc(`${a},${OTHER},${b}`)).toThrow('listed twice')
  })

  test('a tighter endpoint cap does not lift the domain cap: two endpoints of 900 under a domain of 1000 weigh at most 1000 together', () => {
    const resetAt = NOW + 10 * 86_400_000
    const dom = { left: 1000, resetAt }
    const standing = (key: string, left: number) => ({ left, budget: 900, resetAt, key, domain: dom })
    const apart = budgetWeights([{ domain: 'alchemy.com#1', weight: 1, standing: standing('ep:1', 900) }, { domain: 'alchemy.com#2', weight: 1, standing: standing('ep:2', 900) }], 'eth_call', NOW)
    const single = budgetWeights([{ domain: 'alchemy.com#1', weight: 1, standing: { ...standing('ep:1', 1000), key: 'alchemy.com' } }], 'eth_call', NOW)
    expect(apart[0]! + apart[1]!).toBeCloseTo(single[0]!, 12)
    // Under the domain's own limit, the endpoint caps are untouched.
    const loose = budgetWeights([{ domain: 'alchemy.com#1', weight: 1, standing: { ...standing('ep:1', 300), domain: { left: 1000, resetAt } } }, { domain: 'alchemy.com#2', weight: 1, standing: { ...standing('ep:2', 300), domain: { left: 1000, resetAt } } }], 'eth_call', NOW)
    expect(loose[0]! + loose[1]!).toBeLessThan(single[0]!)
  })

  test('the book reports the domain left beside a tighter endpoint cap', () => {
    const book = new BudgetBook({ 'alchemy.com': 1000, 'alchemy.com#1': 900 }, {})
    book.record('alchemy.com#1', 'e1', 'eth_blockNumber', NOW)
    expect(book.left('alchemy.com#1', 'e1', NOW)).toMatchObject({ left: 890, key: 'ep:e1', domain: { left: 990 } })
  })

  test('past-cycle records are pruned on load and before the limit; past the limit the use is counted under the domain, logged once', () => {
    const book = new BudgetBook({ 'alchemy.com': 1_000_000 }, {})
    const old = Date.UTC(2026, 10, 1)
    const endpoints: Record<string, unknown> = {}
    for (let i = 0; i < 64; i++) endpoints[`old${i}`] = { label: `alchemy.com#${i + 1}`, start: old, since: old, units: 5 }
    book.load({ v: 2, endpoints, marks: {}, legacy: {} }, NOW)
    expect(Object.keys((book.toJSON(NOW) as { endpoints: object }).endpoints)).toHaveLength(0)
    // 64 live endpoints, then more: never silently uncounted.
    const { lines } = quietly(() => {
      for (let i = 0; i < 64; i++) book.record(`alchemy.com#${i + 1}`, `ep${i}`, 'eth_blockNumber', NOW)
      for (let i = 0; i < 3; i++) book.record('alchemy.com#99', 'extra1', 'eth_blockNumber', NOW)
      book.record('alchemy.com#100', 'extra2', 'eth_blockNumber', NOW)
    })
    expect(lines.filter((l) => l.includes('RPC endpoints in use'))).toHaveLength(1)
    const dom = book.snapshot(NOW).find((r) => r.scope === 'domain')!
    expect(dom.used).toBe(64 * 10 + 4 * 10)
    expect(book.snapshot(NOW).some((r) => r.endpoint === 'overflow' && r.used === 40)).toBe(true)
  })

  test('a label cap works its alert out from its own use: a smaller cap past 90% pages whatever the domain was paged at', () => {
    const start = Date.UTC(2026, 11, 1)
    const book = new BudgetBook({ 'alchemy.com': 10_000, 'alchemy.com#1': 800 }, {})
    book.load({ 'alchemy.com': { start, since: start, units: 700, alerted: 0.7 } }, NOW)
    const { lines } = quietly(() => book.record('alchemy.com#1', 'e1', 'eth_blockNumber', NOW))
    const alerts = lines.filter((l) => l.startsWith('[alert]'))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain('RPC provider alchemy.com#1 at 88%')
  })

  test('HyperSync and the chain tail are counted under their own stable ids, and a budget entry for them works', () => {
    const book = new BudgetBook({ hypersync: 30, 'hyperrpc-tail': 100 }, {})
    for (let i = 0; i < 4; i++) book.record('hypersync', 'hypersync', 'eth_getLogs', NOW)
    book.record('hyperrpc-tail', 'hyperrpc-tail', 'eth_getLogs', NOW)
    expect(book.left('hypersync', 'hypersync', NOW)!.left).toBe(26)
    expect(book.snapshot(NOW).map((r) => [r.provider, r.scope, r.used, r.budget])).toEqual([['hyperrpc-tail', 'domain', 1, 100], ['hypersync', 'domain', 4, 30]])
    expect(book.record('x', NO_BUDGET_ENDPOINT, 'eth_call', NOW)).toBe(false)
  })

  test('an endpoint past the limit is bound by its domain cap, not by its label cap read against the overflow sum', () => {
    const book = new BudgetBook({ 'alchemy.com': 100_000, 'alchemy.com#70': 20 }, {})
    quietly(() => {
      for (let i = 0; i < 64; i++) book.record(`alchemy.com#${i + 1}`, `ep${i}`, 'eth_blockNumber', NOW)
      for (let i = 0; i < 6; i++) book.record('alchemy.com#70', 'late', 'eth_blockNumber', NOW) // 60 units against a label cap of 20
    })
    const lines = quietly(() => book.record('alchemy.com#70', 'late', 'eth_blockNumber', NOW)).lines
    expect(lines.filter((l) => l.startsWith('[alert]') && l.includes('alchemy.com#70'))).toHaveLength(0)
  })

  test('endpoints loaded at restart and registered at boot are not removed; ones not configured any more are', () => {
    const book = new BudgetBook({}, {})
    book.record('alchemy.com#1', 'aaaaaaaa11112222', 'eth_blockNumber', NOW)
    book.record('alchemy.com#2', 'bbbbbbbb11112222', 'eth_blockNumber', NOW)
    const again = new BudgetBook({}, {})
    again.load(JSON.parse(JSON.stringify(book.toJSON(NOW))), NOW)
    again.register('aaaaaaaa11112222', 'alchemy.com#1')
    expect(again.snapshot(NOW).map((r) => [r.endpoint, r.removed ?? false])).toEqual([['aaaaaaaa', false], ['bbbbbbbb', true]])
  })

  test('snapshot rows carry the endpoint id prefix (two proxies\' alchemy.com#1 are two rows) and mark removed endpoints', () => {
    const book = new BudgetBook({}, {})
    book.register('aaaaaaaa11112222', 'alchemy.com#1')
    book.register('bbbbbbbb11112222', 'alchemy.com#1')
    book.record('alchemy.com#1', 'aaaaaaaa11112222', 'eth_blockNumber', NOW)
    book.record('alchemy.com#1', 'bbbbbbbb11112222', 'eth_blockNumber', NOW)
    book.record('alchemy.com#2', 'cccccccc11112222', 'eth_blockNumber', NOW)
    const saved = JSON.parse(JSON.stringify(book.toJSON(NOW)))
    const restarted = new BudgetBook({}, {})
    restarted.load(saved, NOW)
    restarted.register('aaaaaaaa11112222', 'alchemy.com#1')
    const rows = restarted.snapshot(NOW).map((r) => [r.provider, r.endpoint, r.removed ?? false])
    expect(rows).toEqual([['alchemy.com#1', 'aaaaaaaa', false], ['alchemy.com#1', 'bbbbbbbb', true], ['alchemy.com#2', 'cccccccc', true]])
    expect(JSON.stringify(rows)).not.toContain('http')
  })

  test('the boot labels come from the proxy that runs: an unknown trusted URL throws, a loopback upstream still labels its trusted list', () => {
    const lo = 'http://127.0.0.1:8545/'
    const proxy = startRpcProxy(lo, { fetch: async () => new Response('{}'), trusted: [A1, A2, OTHER], fallbacks: [], logRanges: {} })
    proxy.stop()
    const t = parseTrustedRpc(`${A1},${A2},${OTHER}`, { labelOf: proxy.labelOf })
    expect(t.map((x) => x.label)).toEqual(['alchemy.com#1', 'alchemy.com#2', 'example-rpc.test'])
    expect(() => proxy.labelOf('https://not-listed.example-rpc.test/key')).toThrow('not a provider of this proxy')
    expect(() => parseTrustedRpc(`${A1},${OTHER},https://third.example-other.test/k`, { labelOf: proxy.labelOf })).toThrow('not a provider of this proxy')
  })
})
