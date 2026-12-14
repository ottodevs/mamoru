// otto/mamoru#601: two keys of one host are extra capacity (labels, quota, budget per key); independence still needs two hosts.
import { describe, expect, test } from 'bun:test'
import { DEFAULT_RECOVERY_WATCH_MS, parseRecoveryWatchMs, parseTrustedRpc } from '../src/boot.ts'
import { QuotaBook } from '../src/quota.ts'
import { BudgetBook, budgetWeights } from '../src/rpc-budget.ts'
import { labelProviders, startRpcProxy } from '../src/rpc-proxy.ts'

const A1 = 'https://base-mainnet.g.alchemy.com/v2/synthetic-key-one'
const A2 = 'https://base-mainnet.g.alchemy.com/v2/synthetic-key-two'
const OTHER = 'https://base.example-rpc.test/synthetic-key'
const SPENT = { code: 429, message: 'Monthly capacity limit exceeded. Visit https://dashboard.alchemy.com/settings/billing to upgrade your scaling policy for continued service.' }

describe('MAMORU_RPC_TRUSTED with several keys on one host', () => {
  test('two URLs on one host are accepted with two labels, beside another host', () => {
    const t = parseTrustedRpc(`${A1},${A2},${OTHER}`)
    expect(t.map((x) => x.label)).toEqual(['base-mainnet.g.alchemy.com#1', 'base-mainnet.g.alchemy.com#2', 'base.example-rpc.test'])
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
    expect(() => parseTrustedRpc(`${A1},${A2}`)).toThrow('distinct hosts')
    expect(() => parseTrustedRpc(A1)).toThrow('distinct hosts')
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

  test('each label has its own monthly budget: a domain budget applies to both, a label budget wins', () => {
    const now = Date.UTC(2026, 11, 10)
    const book = new BudgetBook({ 'alchemy.com': 1000, 'alchemy.com#2': 5000 }, {})
    for (let i = 0; i < 40; i++) book.record('alchemy.com#1', 'eth_blockNumber', now) // 40 x 10 CU
    book.record('alchemy.com#2', 'eth_blockNumber', now)
    expect(book.left('alchemy.com#1', now)!.left).toBe(1000 - 400)
    expect(book.left('alchemy.com#2', now)!.left).toBe(5000 - 10)
    expect(book.left('alchemy.com#2', now)!.budget).toBe(5000)
    expect(book.left('quiknode.pro', now)).toBeNull()
    const snap = book.snapshot(now)
    expect(snap.map((r) => [r.provider, r.used, r.budget])).toEqual([['alchemy.com#1', 400, 1000], ['alchemy.com#2', 10, 5000]])
    // Survives a restart by label.
    const again = new BudgetBook({ 'alchemy.com': 1000 }, {})
    again.load(JSON.parse(JSON.stringify(book.toJSON())))
    expect(again.left('alchemy.com#1', now)!.left).toBe(600)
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
