// otto/mamoru#652: what the watch of the accounts' Safes on Ethereum reads through: the l1 provider and the trusted ones, and the public
// ones only once none of those answers. One account out of its quota does not leave the watch blind.
import { afterEach, describe, expect, test } from 'bun:test'
import { ethereumWatchProxy } from '../src/boot.ts'
import { COMPONENTS } from '../src/metrics.ts'
import { QuotaBook } from '../src/quota.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'

const A = 'https://a-node.example/key-a/'
const B = 'https://b-node.example/v2/key-b'
const [P, Q] = ['https://one.example.org', 'https://two.example.net']
const NAMES: Record<string, string> = { [A]: 'A', [B]: 'B', [P]: 'P', [Q]: 'Q' }
const CALL = { to: `0x${'5a'.repeat(20)}`, data: '0x01' }

type Down = 'down' | 'spent' | undefined
/** `state`: how each answers; `chains`: the chain it says it is on, Ethereum unless said. */
function world(o: { state?: Partial<Record<string, Down>>; chains?: Partial<Record<string, string>> } = {}) {
  const asked: string[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body)) as { id: number; method: string }
    const who = NAMES[url] ?? '?'
    if (o.state?.[who] === 'down') return new Response('unavailable', { status: 503 })
    const answer = (result: string) => Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'eth_chainId') return answer(o.chains?.[who] ?? '0x1')
    asked.push(`${who} ${method}`)
    if (o.state?.[who] === 'spent') return Response.json({ jsonrpc: '2.0', id, error: { code: -32005, message: 'daily request count exceeded, request rate limited' } }, { status: 429 })
    return answer(method === 'eth_blockNumber' ? '0x64' : `0x${'ab'.repeat(32)}`)
  }
  return { fetch, asked, set: (n: typeof o) => Object.assign(o, n) }
}

const open: { stop(): void }[] = []
afterEach(() => open.splice(0).forEach((p) => p.stop()))
function proxied(w: ReturnType<typeof world>) {
  const p = ethereumWatchProxy({ upstream: A, trusted: [B], fallbacks: [P, Q], fetch: w.fetch, quota: new QuotaBook() })
  open.push(p)
  let n = 0
  const ask = async (method: string, params: unknown[] = []) => {
    const r = await fetch(`${p.url}c/ethwatch`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) })
    return (await r.json()) as { result?: unknown; error?: { message: string } }
  }
  return { ask, call: () => ask('eth_call', [{ ...CALL, data: `0x${(++n).toString(16).padStart(2, '0')}` }, 'latest']) }
}
const whoOf = (asked: string[]) => [...new Set(asked.map((a) => a[0]))]

describe('the proxy of the watch on Ethereum (#652)', () => {
  test('its purpose has a name of its own in the counters', () => {
    expect(COMPONENTS).toContain('ethwatch')
  })

  test('while a provider of ours answers, no public one is asked', async () => {
    const w = world()
    const { call, ask } = proxied(w)
    for (let i = 0; i < 20; i++) expect((await call()).result).toBeDefined()
    // The head, and a read in one block, are shared among the providers: not with these.
    for (let i = 0; i < 40; i++) expect([(await ask('eth_blockNumber')).result, (await ask('eth_call', [{ ...CALL, data: `0x${(i + 256).toString(16)}0` }, '0x50'])).result].every(Boolean)).toBe(true)
    w.set({ state: { A: 'down' } })
    for (let i = 0; i < 5; i++) expect((await call()).result).toBeDefined()
    expect(whoOf(w.asked).filter((x) => x === 'P' || x === 'Q')).toEqual([])
  })

  test('none of ours answers, down or out of quota: a public one does, and the next one after it', async () => {
    for (const how of ['down', 'spent'] as const) {
      const w = world({ state: { A: how, B: how } })
      const { call } = proxied(w)
      expect([how, (await call()).result !== undefined, whoOf(w.asked).includes('P')]).toEqual([how, true, true])
      w.set({ state: { A: how, B: how, P: how } })
      expect([how, (await call()).result !== undefined, whoOf(w.asked).includes('Q')]).toEqual([how, true, true])
    }
  })

  test('nobody answers: an error that names no address, and not an empty answer', async () => {
    const w = world({ state: { A: 'down', B: 'down', P: 'down', Q: 'down' } })
    const { call } = proxied(w)
    const r = await call()
    expect([r.result, !!r.error, /https?:|key-/.test(JSON.stringify(r))]).toEqual([undefined, true, false])
  })

  test('a public one of another chain is asked for nothing, and the next one answers', async () => {
    const w = world({ state: { A: 'down', B: 'down' }, chains: { P: '0x2105' } })
    expect((await proxied(w).call()).result).toBeDefined()
    expect([whoOf(w.asked).includes('P'), whoOf(w.asked).includes('Q')]).toEqual([false, true])
  })

  test('the state of a provider that the two proxies share has one name, the one of the proxy of Ethereum', () => {
    const quota = new QuotaBook()
    const w = world()
    open.push(startRpcProxy(A, { trusted: [B], fallbacks: [P, Q], fetch: w.fetch, quota, name: 'l1', chainId: 1 }))
    const names = () => quota.providers().map((p) => [p.proxy, p.label])
    const before = names()
    open.push(ethereumWatchProxy({ upstream: A, trusted: [B], fallbacks: [P, Q], fetch: w.fetch, quota }))
    expect([names(), before.length]).toEqual([before, 4])
  })
})
