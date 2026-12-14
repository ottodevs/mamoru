// otto/mamoru#601: two keys of one host are extra capacity (labels, quota, budget per key); independence still needs two hosts.
import { describe, expect, test } from 'bun:test'
import { DEFAULT_RECOVERY_WATCH_MS, parseRecoveryWatchMs, parseTrustedRpc } from '../src/boot.ts'
import { QuotaBook } from '../src/quota.ts'
import { BudgetBook, budgetsFromEnv, budgetWeights } from '../src/rpc-budget.ts'
import { FLEET_ANCHOR_METHOD, labelProviders, startRpcProxy } from '../src/rpc-proxy.ts'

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
  test('trusted labels use the proxy numbering: the upstream is #1, URL order after it', () => {
    const t = parseTrustedRpc(`${A2},${OTHER}`, A1)
    expect(t.map((x) => x.label)).toEqual(['alchemy.com#2', 'example-rpc.test'])
    const proxy = labelProviders([A1, A2, OTHER])
    expect(t.map((x) => x.label)).toEqual([proxy.get(A2)!, proxy.get(OTHER)!])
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

  test('a domain budget is the cap of the whole domain, shared by its labels, with the real cap in alerts', () => {
    const now = Date.UTC(2026, 11, 10)
    const book = new BudgetBook({ 'alchemy.com': 1000 }, {})
    const out: string[] = []
    const real = console.error
    console.error = (...a: unknown[]) => void out.push(a.map(String).join(' '))
    try {
      for (let i = 0; i < 70; i++) book.record(i % 2 ? 'alchemy.com#1' : 'alchemy.com#2', 'eth_blockNumber', now) // 70 x 10 CU = 700
    } finally {
      console.error = real
    }
    expect(book.left('alchemy.com#1', now)!.left).toBe(300)
    expect(book.left('alchemy.com#2', now)!.left).toBe(300)
    expect(book.left('alchemy.com#2', now)!.budget).toBe(1000)
    expect(out.filter((l) => l.startsWith('[alert]'))).toHaveLength(1)
    expect(out.join()).toContain('(700/1000 cu')
    expect(book.snapshot(now).map((r) => [r.provider, r.used, r.budget])).toEqual([['alchemy.com', 700, 1000]])
  })

  test('explicit label keys split a domain per account; 0 on a label turns that account off, from the env', () => {
    const now = Date.UTC(2026, 11, 10)
    const env = budgetsFromEnv({ MAMORU_RPC_MONTHLY_BUDGET: 'alchemy.com#1=1000,alchemy.com#2=5000,alchemy.com#3=0' })
    expect(env['alchemy.com#3']).toBe(0)
    expect(env['alchemy.com#1']).toBe(1000)
    const book = new BudgetBook(env, {})
    for (let i = 0; i < 40; i++) book.record('alchemy.com#1', 'eth_blockNumber', now)
    book.record('alchemy.com#2', 'eth_blockNumber', now)
    book.record('alchemy.com#3', 'eth_blockNumber', now)
    expect(book.left('alchemy.com#1', now)!.left).toBe(600)
    expect(book.left('alchemy.com#2', now)!.left).toBe(4990)
    expect(book.left('alchemy.com#3', now)).toBeNull()
    expect(book.left('alchemy.com#1', now)!.key).toBe('alchemy.com#1')
    // The default domain row is not listed beside its accounts; a turned-off account with no count is not a row either.
    expect(book.snapshot(now).filter((r) => r.provider.startsWith('alchemy')).map((r) => [r.provider, r.used, r.budget])).toEqual([['alchemy.com#1', 400, 1000], ['alchemy.com#2', 10, 5000], ['alchemy.com#3', 10, null]])
    // A domain zero still removes the domain budget.
    expect(budgetsFromEnv({ MAMORU_RPC_MONTHLY_BUDGET: 'alchemy.com=0' })['alchemy.com']).toBeUndefined()
  })

  test('a custom reset day is the domain\'s for every label: same cycle start in record, left and snapshot', () => {
    const now = Date.UTC(2026, 11, 10)
    const reset = { 'quiknode.pro': 14 }
    const start = Date.UTC(2026, 10, 14)
    for (const budgets of [{ 'quiknode.pro': 100_000 }, { 'quiknode.pro#2': 100_000 }] as Record<string, number>[]) {
      const book = new BudgetBook(budgets, reset)
      book.record('quiknode.pro#2', 'eth_call', now)
      expect(Date.parse(book.snapshot(now)[0]!.cycleStart)).toBe(start)
      expect(Date.parse(book.snapshot(now)[0]!.resetAt)).toBe(Date.UTC(2026, 11, 14))
      expect(book.left('quiknode.pro#2', now)!.resetAt).toBe(Date.UTC(2026, 11, 14))
      expect(book.left('quiknode.pro#2', now)!.left).toBe(100_000 - 20)
      // The same cycle in the persisted period: a count started on Nov 14 is kept on Dec 10, one of Nov 1 is not.
      const again = new BudgetBook(budgets, reset)
      again.load(JSON.parse(JSON.stringify(book.toJSON())))
      expect(again.left('quiknode.pro#2', now)!.left).toBe(100_000 - 20)
    }
  })

  test('counts persisted under the bare domain move to the first account once it has its own budget', () => {
    const now = Date.UTC(2026, 11, 10)
    const start = Date.UTC(2026, 11, 1)
    const book = new BudgetBook({ 'alchemy.com#1': 1000, 'alchemy.com#2': 1000 }, {})
    book.load({ 'alchemy.com': { start, since: start, units: 750, alerted: 0.7 }, 'alchemy.com#1': { start, since: start + 5, units: 50, alerted: 0 } })
    expect(book.left('alchemy.com#1', now)!.left).toBe(200)
    expect(Object.keys(book.toJSON())).toEqual(['alchemy.com#1'])
    expect(book.toJSON()['alchemy.com#1']).toEqual({ start, since: start, units: 800, alerted: 0.7 })
    expect(book.snapshot(now).map((r) => r.provider)).toEqual(['alchemy.com#1', 'alchemy.com#2'])
    // Under a domain budget it stays as it was.
    const shared = new BudgetBook({ 'alchemy.com': 1000 }, {})
    shared.load({ 'alchemy.com': { start, since: start, units: 750, alerted: 0.7 } })
    expect(shared.left('alchemy.com#2', now)!.left).toBe(250)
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
