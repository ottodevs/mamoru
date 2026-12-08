import { describe, expect, test } from 'bun:test'
import { routersFromEnv, startRpcProxy } from '../src/rpc-proxy.ts'

// otto/mamoru#590: a multi-provider router (Lasso RPC) as the last failover of a proxy. Synthetic URLs only.
const UPSTREAM = 'https://rpc2.monad.xyz'
const TRUSTED = 'https://monad-mainnet.g.alchemy.com/v2/test-key'
const DRPC = 'https://monad-mainnet.drpc.org'
const ROUTER = 'http://127.0.0.1:4743/rpc/profile/test/priority/monad'

const hex = (n: number) => `0x${n.toString(16)}`
const hashOf = (n: number) => `0x${'a'.repeat(8)}${n.toString(16).padStart(56, '0')}`
type Call = { url: string; method: string; block?: number }

/** Every provider on one chain at head 100,000 with one log per block; `down` ones answer 503. */
function world(down: string[] = []) {
  const calls: Call[] = []
  const fetch = async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result })
    if (body.method === 'eth_chainId') return answer('0x8f')
    const call: Call = { url, method: body.method }
    calls.push(call)
    if (down.includes(url)) return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32603, message: 'service unavailable' } }, { status: 503 })
    if (body.method === 'eth_blockNumber') return answer(hex(100_000))
    if (body.method === 'eth_getBlockByNumber') {
      const n = Number(body.params[0])
      call.block = n
      return answer({ number: hex(n), hash: hashOf(n) })
    }
    if (body.method === 'eth_sendRawTransaction') return answer(`0x${'b'.repeat(64)}`)
    if (body.method === 'eth_getLogs') {
      const [from, to] = [Number(body.params[0].fromBlock), Number(body.params[0].toBlock)]
      const out = []
      for (let b = from; b <= to; b++) out.push({ blockNumber: hex(b), logIndex: '0x0', data: '0x' })
      return answer(out)
    }
    return answer('0x01')
  }
  const of = (url: string, method?: string) => calls.filter((c) => c.url === url && (!method || c.method === method))
  return { fetch, calls, of }
}

async function rpc(url: string, method: string, params: unknown[]): Promise<{ result?: any; error?: { code: number; message: string } }> {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return (await res.json()) as { result?: any; error?: { code: number; message: string } }
}

function proxyOf(w: ReturnType<typeof world>, o: { trusted?: string[]; fallbacks?: string[]; routers?: string[] }) {
  return startRpcProxy(UPSTREAM, { fetch: w.fetch, chainId: 143, trusted: o.trusted ?? [TRUSTED], fallbacks: o.fallbacks ?? [DRPC], routers: o.routers ?? [ROUTER], logRanges: {}, chunkLogs: false, hypersync: null, providerTimeoutMs: 2_000 })
}

describe('MAMORU_RPC_ROUTERS (otto/mamoru#590)', () => {
  test('unset is no router; set is a trimmed comma separated list', () => {
    expect(routersFromEnv({})).toEqual([])
    expect(routersFromEnv({ MAMORU_RPC_ROUTERS: '' })).toEqual([])
    expect(routersFromEnv({ MAMORU_RPC_ROUTERS: ` ${ROUTER} , https://router-b.example/rpc ,` })).toEqual([ROUTER, 'https://router-b.example/rpc'])
  })

  test('a router never serves a decision read, even when it is also listed as trusted', async () => {
    const w = world([UPSTREAM, TRUSTED])
    const proxy = proxyOf(w, { trusted: [TRUSTED, ROUTER] })
    try {
      const r = await rpc(proxy.url, 'eth_call', [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }, 'latest'])
      expect(r.result).toBeUndefined()
    } finally {
      proxy.stop()
    }
    expect(w.of(ROUTER).length).toBe(0)
  })

  test('a router never serves a log range, even when it would take it in one request and every other provider is down', async () => {
    const w = world()
    const proxy = proxyOf(w, {})
    try {
      // 15,000 blocks: two requests on dRPC (10,000 each); the router has no known limit.
      const r = await rpc(proxy.url, 'eth_getLogs', [{ address: '0x01', fromBlock: hex(50_000), toBlock: hex(64_999) }])
      expect(r.result?.length).toBe(15_000)
    } finally {
      proxy.stop()
    }
    expect(w.of(ROUTER).length).toBe(0)

    const v = world([UPSTREAM, TRUSTED, DRPC])
    const p2 = proxyOf(v, {})
    try {
      const r = await rpc(p2.url, 'eth_getLogs', [{ address: '0x01', fromBlock: hex(9_000), toBlock: hex(9_049) }])
      expect(r.result).toBeUndefined()
    } finally {
      p2.stop()
    }
    expect(v.of(ROUTER).length).toBe(0)
  })

  test('a router is never a witness: with every other witness down, the upstream range is refused', async () => {
    const w = world([TRUSTED, DRPC])
    const proxy = proxyOf(w, {})
    try {
      const r = await rpc(proxy.url, 'eth_getLogs', [{ address: '0x01', fromBlock: hex(9_000), toBlock: hex(9_049) }])
      expect(r.result).toBeUndefined()
      expect(r.error?.message).toMatch(/witness/)
    } finally {
      proxy.stop()
    }
    expect(w.of(ROUTER).length).toBe(0)
  })

  test('a router listed as a fallback too is only a router; with only a router beside the upstream no log range is read', async () => {
    const w = world()
    const proxy = proxyOf(w, { trusted: [], fallbacks: [ROUTER] })
    try {
      const r = await rpc(proxy.url, 'eth_getLogs', [{ address: '0x01', fromBlock: hex(9_000), toBlock: hex(9_049) }])
      expect(r.result).toBeUndefined()
      expect(r.error?.message).toMatch(/witness/)
    } finally {
      proxy.stop()
    }
    expect(w.of(ROUTER).length).toBe(0)
  })

  test('a router named as the upstream refuses the proxy; another spelling of it in the trusted list is dropped from it', async () => {
    const w = world()
    expect(() => startRpcProxy(UPSTREAM, { fetch: w.fetch, chainId: 143, trusted: [], fallbacks: [], routers: ['https://RPC2.monad.xyz:443/'], hypersync: null })).toThrow(/upstream/)
    const v = world([UPSTREAM])
    const proxy = proxyOf(v, { trusted: ['http://127.0.0.1:4743/rpc/profile/test/priority/monad/'], routers: ['http://LOCALHOST:4743/x', ROUTER] })
    try {
      const r = await rpc(proxy.url, 'eth_call', [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }, 'latest'])
      expect(r.result).toBeUndefined()
    } finally {
      proxy.stop()
    }
    expect(v.of(ROUTER).length).toBe(0)
  })

  test('a loopback upstream named as a router refuses too; a fragment is the same endpoint; a query is kept exactly', () => {
    const w = world()
    const LOOP = 'http://127.0.0.1:4743/rpc/profile/test/priority/monad'
    expect(() => startRpcProxy(LOOP, { fetch: w.fetch, chainId: 143, trusted: [], fallbacks: [], routers: [LOOP], hypersync: null })).toThrow(/upstream/)
    expect(() => startRpcProxy(UPSTREAM, { fetch: w.fetch, chainId: 143, trusted: [], fallbacks: [], routers: [`${UPSTREAM}#send`], hypersync: null })).toThrow(/upstream/)
    const q = 'https://gw.example/rpc?route=direct'
    const p = startRpcProxy(q, { fetch: w.fetch, chainId: 143, trusted: [], fallbacks: [], routers: [`${q}/`], hypersync: null })
    p.stop()
  })

  test('a send reaches the router only after every other provider failed', async () => {
    const w = world([UPSTREAM, TRUSTED, DRPC])
    const proxy = proxyOf(w, { fallbacks: [ROUTER, DRPC] })
    try {
      const r = await rpc(proxy.url, 'eth_sendRawTransaction', ['0x02'])
      expect(r.result).toBe(`0x${'b'.repeat(64)}`)
    } finally {
      proxy.stop()
    }
    const sends = w.calls.filter((c) => c.method === 'eth_sendRawTransaction').map((c) => c.url)
    expect(sends.at(-1)).toBe(ROUTER)
    expect(sends.indexOf(ROUTER)).toBe(sends.lastIndexOf(ROUTER))
    expect(sends.indexOf(DRPC)).toBeLessThan(sends.indexOf(ROUTER))
  })
})
