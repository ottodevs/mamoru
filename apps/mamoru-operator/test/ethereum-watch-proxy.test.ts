// otto/mamoru#652: what the watch of the accounts' Safes on Ethereum reads through: the l1 provider and the trusted ones, and the public
// ones only once none of those answers. One account out of its quota does not leave the watch blind. And each of them on its own, for what one
// alone says of a new request is not taken.
import { afterEach, describe, expect, test } from 'bun:test'
import { ethereumWatchProxy } from '../src/boot.ts'
import { COMPONENTS } from '../src/metrics.ts'
import { QuotaBook } from '../src/quota.ts'
import { watchLine, WatchNodes, watchNodes, watchProviders } from '../src/recovery-watch-nodes.ts'
import { opinions } from '../src/recovery-witnesses.ts'
import { ONE_PROVIDER_METHOD, startRpcProxy } from '../src/rpc-proxy.ts'

const A = 'https://a-node.example/key-a/'
const B = 'https://b-node.example/v2/key-b'
const [P, Q] = ['https://one.example.org', 'https://two.example.net']
/** A public door of the company that runs A. */
const OPEN = 'https://public.a-node.example'
const NAMES: Record<string, string> = { [A]: 'A', [B]: 'B', [P]: 'P', [Q]: 'Q', [OPEN]: 'O' }
const CALL = { to: `0x${'5a'.repeat(20)}`, data: '0x01' }

type Down = 'down' | 'spent' | 'no quota' | 'reverts' | 'lacks' | { code: number; data: unknown } | undefined
/** `state`: how each answers, an error with data of its own too; `chains`: the chain it says it is on, Ethereum unless said. */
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
    if (o.state?.[who] === 'no quota') return Response.json({ jsonrpc: '2.0', id, error: { code: 429, message: 'Monthly capacity limit exceeded' } }, { status: 429 })
    if (method === 'eth_getLogs') return answer([] as never)
    const said = o.state?.[who]
    if (typeof said === 'object') return Response.json({ jsonrpc: '2.0', id, error: { ...said, message: 'it says' } })
    if (o.state?.[who] === 'reverts') return Response.json({ jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: '0x' } })
    if (method === 'eth_getBlockByNumber') return answer((o.state?.[who] === 'lacks' ? null : { number: '0x64', hash: `0x${who.charCodeAt(0).toString(16).repeat(32)}`, timestamp: '0x1', transactions: [] }) as never)
    return answer(method === 'eth_blockNumber' ? '0x64' : `0x${'ab'.repeat(32)}`)
  }
  return { fetch, asked, set: (n: typeof o) => Object.assign(o, n) }
}

const open: { stop(): void }[] = []
afterEach(() => open.splice(0).forEach((p) => p.stop()))
function proxied(w: ReturnType<typeof world>, fallbacks = [P, Q]) {
  const p = ethereumWatchProxy({ upstream: A, trusted: [B], fallbacks, fetch: w.fetch, quota: new QuotaBook() })
  open.push(p)
  let n = 0
  const ask = async (method: string, params: unknown[] = []) => {
    const r = await fetch(`${p.url}c/ethwatch`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) })
    return (await r.json()) as { result?: unknown; error?: { message: string } }
  }
  return { proxy: p, ask, call: () => ask('eth_call', [{ ...CALL, data: `0x${(++n).toString(16).padStart(2, '0')}` }, 'latest']) }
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

  test('a public one of the company that runs one of ours takes nothing from that one: the reads are shared by ours', async () => {
    const w = world()
    const { ask } = proxied(w, [OPEN, Q])
    // The head is drawn by weight.
    for (let i = 0; i < 60; i++) await ask('eth_blockNumber')
    expect(whoOf(w.asked).toSorted()).toEqual(['A', 'B'])
    w.set({ state: { A: 'down', B: 'down' } })
    expect([(await ask('eth_call', [CALL, 'latest'])).result !== undefined, whoOf(w.asked).includes('O')]).toEqual([true, true])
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

describe('each provider of the watch on its own (#652)', () => {
  const nodesOf = (w: ReturnType<typeof world>, operators = new Map<string, string>()) => {
    const { proxy, ask } = proxied(w)
    const providers = [A, B, P, Q].map((url, i) => ({ url, ours: i < 2 }))
    return { ask, nodes: watchNodes({ url: `${proxy.url}c/ethwatch`, providers, labelOf: proxy.labelOf, operators, timeoutMs: 10_000 }) }
  }
  const call = (c: { call(a: object): Promise<{ data?: string }> }) => c.call(CALL).then((r) => r.data, (e: Error) => e)
  const failed = (x: unknown) => x instanceof Error

  test('it answers or it does not: nobody else is asked in its place', async () => {
    const w = world()
    const { nodes } = nodesOf(w)
    for (const n of nodes) expect(await call(n.client)).toBe(`0x${'ab'.repeat(32)}`)
    expect(w.asked).toEqual(['A eth_call', 'B eth_call', 'P eth_call', 'Q eth_call'])
    w.set({ state: { B: 'down' } })
    w.asked.length = 0
    expect([failed(await call(nodes[1]!.client)), w.asked]).toEqual([true, []])
    // Out of its quota: not asked again with every read.
    w.set({ state: { P: 'no quota' } })
    for (let i = 0; i < 9; i++) expect(failed(await call(nodes[2]!.client))).toBe(true)
    expect([w.asked.length <= 2, whoOf(w.asked)]).toEqual([true, ['P']])
    // Of another chain: asked for nothing.
    const other = world({ chains: { Q: '0x2105' } })
    expect([failed(await call(nodesOf(other).nodes[3]!.client)), other.asked]).toEqual([true, []])
  })

  test('the one of the pass is asked first, and the others when it does not answer or lacks the block; a revert is an answer', async () => {
    const w = world()
    const { nodes } = nodesOf(w)
    const [, b] = nodes
    const who = async (f: () => Promise<unknown>) => ((w.asked.length = 0), await f().catch(() => null), whoOf(w.asked).join(''))
    expect(await who(() => call(b!.first))).toBe('B')
    w.set({ state: { B: 'spent', P: 'spent' } })
    expect(await who(() => call(b!.first))).toBe('BPQ')
    w.set({ state: { B: 'lacks' } })
    w.asked.length = 0
    expect([await nodesOf(w).nodes[1]!.first.getBlock().then((b) => b.hash, () => 'none'), whoOf(w.asked).join('')]).toEqual([`0x${'50'.repeat(32)}`, 'BP'])
    const reverts = world({ state: { B: 'reverts' } })
    expect([failed(await call(nodesOf(reverts).nodes[1]!.first)), whoOf(reverts.asked).join('')]).toEqual([true, 'B'])
    // An error with data that is not of the chain (a quota has some too) is no answer: the next one is asked. What a revert says is, by its data or its code.
    for (const [state, asked] of [[{ code: -32005, data: { see: 'the plans' } }, 'BP'], [{ code: -32005, data: 'see the plans' }, 'BP'], [{ code: -32000, data: '0x08c379a0' }, 'B'], [{ code: 3, data: undefined }, 'B']] as const) {
      const other = world({ state: { B: state } })
      await call(nodesOf(other).nodes[1]!.first)
      expect([state, whoOf(other.asked).join('')]).toEqual([state, asked])
    }
    const none = world({ state: { A: 'lacks', B: 'lacks', P: 'lacks', Q: 'down' } })
    expect(await nodesOf(none).nodes[0]!.first.getBlock().then(() => 'a block', () => 'none')).toBe('none')
  })

  test('who runs each: by the names of the operator, or its domain; the same endpoint twice is one', () => {
    const w = world()
    const { proxy } = proxied(w)
    const of = (urls: string[]) => watchNodes({ url: `${proxy.url}c/ethwatch`, providers: urls.map((url) => ({ url, ours: url === A })), labelOf: proxy.labelOf, operators: new Map([['a-node.example', 'one'], ['b-node.example', 'one']]), timeoutMs: 1_000 })
    expect(of([A, B, P, Q]).map((n) => [n.operator, n.domain, n.ours])).toEqual([['one', 'a-node.example', true], ['one', 'b-node.example', false], [null, 'example.org', false], [null, 'example.net', false]])
    // Said at each start; an alert when it can tell nobody apart.
    expect([watchLine(new WatchNodes(of([A, B, P, Q])), false), watchLine(new WatchNodes(of([P, Q])), false)]).toEqual([
      { none: false, line: 'the recovery watch of chain 1 has 4 providers and 1 named operator (one)' },
      { none: true, line: 'the recovery watch of chain 1 has 2 providers and no named operator: no new recovery there is told to its owner, only to ops' },
    ])
    expect(of([A, A.replace(/\/$/, '')]).length).toBe(1)
  })

  test('two votes and more than those who say another thing: one for each named operator, whatever its keys, and one for all those that nobody named', () => {
    const w = world()
    const { proxy } = proxied(w)
    const nodes = new WatchNodes(watchNodes({ url: `${proxy.url}c/ethwatch`, providers: [A, B, P, Q].map((url) => ({ url, ours: true })), labelOf: proxy.labelOf, operators: new Map([['a-node.example', 'a'], ['b-node.example', 'b']]), timeoutMs: 10_000 }))
    expect(nodes.witnesses.map((x) => [x.operator, nodes.named(x.operator)])).toEqual([['a', true], ['b', true], ['example.org', false], ['example.net', false]])
    // Who said yes and who said no, as they answered: two keys of `a` are one, and none when they differ.
    const said = (yes: string[], no: string[]) => {
      const { yes: y, no: n } = opinions([...yes.map((operator) => ({ operator, is: true })), ...no.map((operator) => ({ operator, is: false }))], (x) => x.is)
      return nodes.agreed(y, n)
    }
    const [p, q] = ['example.org', 'example.net']
    expect([said(['a', 'b'], []), said(['a', p], []), said(['a', 'b'], [p, q]), said(['a', 'b', p], ['c'])]).toEqual([true, true, true, true])
    expect([said(['a'], []), said(['a', 'a'], []), said([p, q], []), said(['a', p], [q, 'b']), said(['a', p, q], ['b', 'x']), said(['a', 'b'], ['a']), said([], [])]).toEqual([false, false, false, false, false, false, false])
    // The same by the list alone.
    expect([nodes.agreed([{ operator: 'a' }, { operator: 'a' }], []), nodes.agreed([{ operator: 'a' }, { operator: 'b' }], [{ operator: p }, { operator: q }])]).toEqual([false, true])
  })

  test('the next pass, and only that one, begins with another than the one that said too much', () => {
    const nodes = new WatchNodes([['a', true], ['b', false], ['c', false]].map(([operator, ours]) => ({ operator, domain: `${operator}.example`, ours, client: {}, first: {} }) as never))
    const who = () => nodes.order().map((n) => n.operator).join('')
    expect(who()).toBe('abc')
    nodes.use(nodes.all[0]!)
    nodes.notNext()
    expect([who(), who()]).toEqual(['cba', 'abc'])
  })

  test('ours come first and the public ones are told apart; a node of this machine is asked alone', () => {
    expect(watchProviders(A, [B], [P, Q])).toEqual([{ url: A, ours: true }, { url: B, ours: true }, { url: P, ours: false }, { url: Q, ours: false }])
    expect(watchProviders('http://127.0.0.1:8545', [B], [P, Q])).toEqual([{ url: 'http://127.0.0.1:8545', ours: true }])
  })

  test('the events go to the proxy, whoever the pass reads through', async () => {
    const w = world()
    const { nodes } = nodesOf(w)
    // Its order and its rules for who else has to have that block.
    for (const c of [nodes[2]!.first, nodes[2]!.client]) {
      w.asked.length = 0
      await c.getLogs({ fromBlock: 1n, toBlock: 2n }).catch(() => null)
      expect(w.asked[0]).toBe('A eth_getLogs')
    }
  })

  test('only a read of one block, and only of a provider of the list', async () => {
    const w = world()
    const { ask } = nodesOf(w)
    const refused = async (p: unknown) => (await ask(ONE_PROVIDER_METHOD, [p])).error?.message
    for (const method of ['eth_sendRawTransaction', 'eth_getLogs', 'eth_blockNumber', ONE_PROVIDER_METHOD]) expect(await refused({ provider: 'a-node.example', method, params: [] })).toBe('not a read of one provider')
    for (const provider of ['other.example', A, undefined]) expect(await refused({ provider, method: 'eth_call', params: [CALL, 'latest'] })).toBe('not a read of one provider')
    expect(await refused({ provider: 'a-node.example', method: 'eth_call', params: 'x' })).toBe('not a read of one provider')
    expect(w.asked).toEqual([])
  })
})
