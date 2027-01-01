// otto/mamoru#642: the watch of the public nodes that the page asks before a recovery file signs.
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, multicall3Abi, pad, parseAbi, toHex, type Abi, type Hex } from 'viem'
import { address, registryFor, safeAbi } from '@mamoru/registry'
import type { Address } from '@mamoru/domain'
import { recoveryModules, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import type { SafeChainId } from '@mamoru/account/guardian/every-safe'
import { PAGE_NODES } from '@mamoru/account/guardian/page-nodes'
import { stopServers, world } from './recovery-operators.ts'
import { PAGE_NODE_AHEAD_MS, PAGE_NODE_MOST_BYTES, PAGE_NODE_OLD_MS, PAGE_NODES_FIRST_MS, PAGE_NODES_PASS_MS, PAGE_NODES_READ_MS, PageNodes, pageNodesFor } from '../src/page-nodes.ts'

const ORIGIN = 'https://beta.example'
const A = getAddress(pad('0x5a7e02', { dir: 'right', size: 20 })) as Address
const NOW = 1_800_000_000_000
const HOSTS = { 8453: ['mainnet.base.org', 'base-rpc.publicnode.com', 'gateway.tenderly.co'], 143: ['rpc2.monad.xyz', 'monad-mainnet.drpc.org', 'gateway.tenderly.co'] } as const

/** What a node does: a fault, or the chain as it has it. `refuses`: it does not run that function. `real`: that server answers in its place. */
type Does = { fault?: 'down' | 'html' | 'error' | 'closed' | 'no-header' | 'silent' | 500 | 502 | 503 | 504 | 429; before?: number; old?: number; says?: Record<string, unknown>; refuses?: string; code?: Hex | null; short?: boolean; cors?: string; allows?: string; real?: URL }
type Asked = { url: string; method: string; headers: Headers; redirect?: string; decompress?: boolean; rpc?: string; params?: unknown[]; of?: [Address, string, readonly unknown[], boolean][] }
const realFetch = globalThis.fetch
const fetched = spyOn(globalThis, 'fetch')
afterEach(() => void fetched.mockReset())
afterAll(() => (fetched.mockRestore(), stopServers()))

const ALL = [...safeAbi, ...socialRecoveryModuleAbi, ...multicall3Abi, ...parseAbi(['function getChainId() view returns (uint256)'])] as Abi
/** What a node with that chain answers to one body, and what it was asked; null: an error. */
function answered(url: string, d: Does, body: string): { result: Hex | null } & Pick<Asked, 'rpc' | 'params' | 'of'> {
  const { method, params } = JSON.parse(body) as { method: string; params: [{ to: Address; data: Hex }, string] }
  const asked = { rpc: method, params }
  if (method === 'eth_getCode') return { ...asked, result: d.code === null ? null : (d.code ?? '0x60') }
  const calls = (decodeFunctionData({ abi: multicall3Abi, data: params[0].data }).args as unknown as [{ target: Address; callData: Hex; allowFailure: boolean }[]])[0]
  const chainId = Number(Object.entries(PAGE_NODES).find(([, urls]) => (urls as readonly string[]).includes(url))![0])
  const of = calls.map(({ target, callData, allowFailure }): NonNullable<Asked['of']>[number] => {
    const { functionName, args } = decodeFunctionData({ abi: ALL, data: callData })
    return [target, functionName, args ?? [], allowFailure]
  })
  if (of.some(([, name, , fails]) => name === d.refuses && !fails)) return { ...asked, of, result: null }
  const result = (d.short ? of.slice(0, -1) : of).map(([, functionName]) => {
    const value = { getCurrentBlockTimestamp: BigInt(Math.floor((NOW - (d.old ?? 0)) / 1000)), getChainId: BigInt(chainId), getThreshold: 1n, isModuleEnabled: false, getGuardians: [], threshold: 0n, isGuardian: false, nonce: 0n, ...d.says }[functionName]
    const abi = ALL.filter((x) => 'name' in x && x.name === functionName) as Abi
    return functionName === d.refuses ? { success: false, returnData: '0x' as const } : { success: true, returnData: encodeFunctionResult({ abi, functionName, result: value }) }
  })
  return { ...asked, of, result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) }
}

/** The nodes, by their address, and what is asked of each. One that is not named is well. `during`: what happens while one is asked. */
function nodes(does: Record<string, Does> = {}, during: (call: Asked) => void | Promise<void> = () => {}) {
  const asked: Asked[] = []
  fetched.mockImplementation((async (input: string, init: RequestInit & { decompress?: boolean }) => {
    const url = String(input)
    const d = does[url] ?? {}
    const call: Asked = { url, method: init.method!, headers: new Headers(init.headers), redirect: init.redirect, decompress: init.decompress }
    asked.push(call)
    await during(call)
    if (d.real) return realFetch(d.real, init)
    if (d.fault === 'down') throw new TypeError('fetch failed: http://key:secret@node')
    if (d.fault === 'silent') return new Promise((_, no) => init.signal!.addEventListener('abort', () => no(init.signal!.reason)))
    const cors = { 'access-control-allow-origin': d.cors ?? '*' }
    if (init.method === 'OPTIONS') return new Response(null, { status: d.before ?? (d.fault === 'closed' ? 403 : 204), headers: { ...cors, 'access-control-allow-headers': d.allows ?? 'Accept, Content-Type' } })
    if (typeof d.fault === 'number') return new Response('a text of the node', { status: d.fault, headers: cors })
    if (d.fault === 'html') return new Response('<html>a text of the node', { headers: cors })
    const { result, ...was } = answered(url, d, String(init.body))
    Object.assign(call, was)
    if (!result || d.fault === 'error') return Response.json({ error: { code: -32000, message: 'a text of the node' } }, { headers: cors })
    return Response.json({ result }, { headers: d.fault === 'no-header' ? {} : cors })
  }) as never)
  return asked
}

function watch(networks: () => SafeChainId[] = () => [8453]) {
  const said: string[] = []
  const w = new PageNodes(ORIGIN, networks, (t) => t, (t) => void said.push(t), () => NOW)
  /** One pass, and what it told. */
  return { pass: async () => (said.splice(0), await w.read(), [...said]), w }
}
const [one, two, three] = PAGE_NODES[8453]
/** What each pass told, with what the nodes did in it. */
async function told(w: ReturnType<typeof watch>, passes: Record<string, Does>[]): Promise<string[][]> {
  const out: string[][] = []
  for (const does of passes) (nodes(does), out.push(await w.pass()))
  return out
}
const down: Does = { fault: 'down' }
const DOWN = 'does not answer, or with something else'

describe('the public nodes that the page asks (#642)', () => {
  test('they are asked as the page does: whether it may, then in one call, now, by the contract that the registry pins, and for a code', async () => {
    const asked = nodes()
    expect(await watch(() => [8453, 143]).pass()).toEqual([])
    for (const chainId of [8453, 143] as const) {
      const multicall = address('Multicall3', registryFor(chainId)!)
      for (const url of PAGE_NODES[chainId]) {
        const its = asked.filter((a) => a.url === url)
        expect(its.map((a) => [a.method, a.headers.get('origin'), a.rpc])).toEqual([['OPTIONS', ORIGIN, undefined], ['POST', ORIGIN, 'eth_call'], ['POST', ORIGIN, 'eth_getCode']])
        expect([its[0]!.headers.get('access-control-request-method'), its[0]!.headers.get('access-control-request-headers'), its[1]!.headers.get('content-type')]).toEqual(['POST', 'content-type', 'application/json'])
        expect([(its[1]!.params![0] as { to: Address }).to, its[1]!.params![1], its[2]!.params]).toEqual([multicall, 'latest', [multicall, 'latest']])
      }
    }
    expect([asked.length, new Set(asked.map((a) => `${a.headers.get('accept-encoding')} ${a.decompress} ${a.redirect}`))]).toEqual([18, new Set(['identity false error'])])
  })

  test('about Safe\'s own contract and no Safe of a person, all that the page asks of one on each module, and none of it may fail', async () => {
    const asked = nodes()
    await watch(() => [8453, 143]).pass()
    for (const { url, of } of asked.filter((a) => a.of)) {
      const registry = registryFor((PAGE_NODES[143] as readonly string[]).includes(url) ? 143 : 8453)!
      const [safe, multicall] = [address('SafeL2_141', registry), address('Multicall3', registry)]
      expect(of).toEqual([
        [multicall, 'getCurrentBlockTimestamp', [], false],
        [multicall, 'getChainId', [], false],
        [safe, 'getThreshold', [], false],
        ...recoveryModules(registry).flatMap(({ address: m }): NonNullable<Asked['of']> => [[safe, 'isModuleEnabled', [m], false], [m, 'getGuardians', [safe], false], [m, 'threshold', [safe], false], [m, 'isGuardian', [safe, multicall], false], [m, 'nonce', [safe], false]]),
      ])
    }
  })

  test('one that is of no use to the page is told at the second time in a row, once, and once when it was well twice', async () => {
    const cases: [Does, string][] = [
      [down, DOWN],
      [{ fault: 'html' }, DOWN],
      [{ fault: 'error' }, 'answers with an error'],
      [{ fault: 500 }, 'answers 500'],
      [{ fault: 429 }, 'answers 429'],
      [{ fault: 503 }, 'answers 502, 503 or 504'],
      [{ before: 502 }, 'answers 502, 503 or 504'],
      [{ fault: 'closed' }, 'does not let our page ask (403)'],
      [{ cors: 'https://other.example' }, 'does not let our page ask (204)'],
      [{ allows: 'accept' }, 'does not let our page ask (204)'],
      [{ fault: 'no-header' }, 'does not let our page read its answer'],
      [{ old: PAGE_NODE_OLD_MS }, 'is 10 minutes behind or more'],
      [{ old: -PAGE_NODE_AHEAD_MS - 1000 }, 'has a block of the future'],
      [{ refuses: 'isGuardian' }, 'answers with an error'],
      [{ code: null }, 'answers with an error'],
      [{ code: '0x' }, 'is wrong about code'],
      [{ says: { getChainId: 1n } }, 'is wrong about network'],
      [{ says: { getThreshold: 0n } }, 'is wrong about Safe'],
      [{ says: { isModuleEnabled: true } }, 'is wrong about Safe'],
      [{ says: { getGuardians: [A] } }, 'is wrong about guardians'],
      [{ says: { threshold: 1n } }, 'is wrong about guardians'],
      [{ says: { isGuardian: true } }, 'is wrong about guardians'],
      [{ says: { nonce: 1n } }, 'is wrong about nonce'],
      [{ short: true }, 'is wrong about nonce'],
    ]
    for (const [does, why] of cases)
      expect([why, ...(await told(watch(), [{ [two]: does }, { [two]: does }, { [two]: does }, {}, {}, {}]))]).toEqual([
        why,
        [],
        [`recovery page, Base: ${HOSTS[8453][1]} ${why}: 2 of 3 are well`],
        [],
        [],
        [`recovery page, Base: ${HOSTS[8453][1]} is well again: 3 of 3 are well`],
        [],
      ])
    // What is well: a page named by itself, every header allowed, a block of a moment ago, and one of a clock that is ahead of ours.
    expect(await told(watch(), [0, 1].map(() => ({ [one]: { cors: ORIGIN, old: -PAGE_NODE_AHEAD_MS }, [two]: { allows: '*' }, [three]: { old: PAGE_NODE_OLD_MS - 1000 } })))).toEqual([[], []])
  })

  test('the three of them wrong in the same way are three that are wrong', async () => {
    for (const does of [{ refuses: 'isGuardian' }, { refuses: 'getGuardians' }, { says: { getGuardians: [A], threshold: 1n } }] as Does[]) {
      const all = { [one]: does, [two]: does, [three]: does }
      expect((await told(watch(), [all, all]))[1]!.map((t) => /: no recovery starts on Base, 0 of 3|: 0 of 3 are well$/.test(t))).toEqual([true, true, true, true])
    }
  })

  test('one that never answers is waited for as long as the page does, and not longer', async () => {
    const limits: number[] = []
    const timeout = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      limits.push(ms)
      const c = new AbortController()
      setTimeout(() => c.abort(new DOMException('late', 'TimeoutError')), 5)
      return c.signal
    })
    const w = watch()
    nodes({ [one]: { fault: 'silent' } })
    const late = async () => (await Bun.sleep(1000), 'still there')
    const all = [await Promise.race([w.pass(), late()]), await Promise.race([w.pass(), late()])]
    timeout.mockRestore()
    expect([all, new Set(limits)]).toEqual([[[], [`recovery page, Base: ${HOSTS[8453][0]} does not answer in 10 s: 2 of 3 are well`]], new Set([10_000])])
  })

  test('two of the last three are told, also with a good one between them, and two good ones in a row end it', async () => {
    // x: of no use, and o: well. What is told after each: b(ad), w(ell) or nothing.
    for (const [passes, says] of [['xoxx', '--b-'], ['xooxoo', '------'], ['xxoxoo', '-b---w'], ['xxooxx', '-b-w-b'], ['oxox', '---b'], ['xoxoxoo', '--b---w']]) {
      const all = await told(watch(), [...passes!].map((p) => (p === 'x' ? { [one]: down } : {})))
      expect([passes, all.map((t) => (!t.length ? '-' : / is well again: 3 of 3/.test(t.join()) ? 'w' : 'b')).join('')]).toEqual([passes, says])
    }
  })

  test('a network with fewer than two is told by itself, also when it is never the same ones, and when it has two again', async () => {
    // The first is down all the time, and the other two by turns: each pass has one that is well.
    const [b, c] = [{ [one]: down, [two]: down }, { [one]: down, [three]: down }]
    const [x, y, z] = HOSTS[8453]
    const of = (text: string, well: number) => `recovery page, Base: ${text}: ${well} of 3 are well`
    expect(await told(watch(), [b, c, b, c, { [one]: down }, b, { [one]: down }, { [one]: down }, {}])).toEqual([
      [],
      [`recovery page: no recovery starts on Base, 1 of 3 nodes are well: not ${x}, ${z}`, of(`${x} ${DOWN}`, 1)],
      [of(`${y} ${DOWN}`, 1)],
      [of(`${z} ${DOWN}`, 1)],
      // One good pass is the end for a node that was well in the one before, and not for the network.
      [of(`${y} is well again`, 2)],
      [of(`${z} is well again`, 1)],
      [],
      ['recovery page: recoveries start on Base again, 2 of 3 nodes are well'],
      [],
    ])
    // Once is nothing, and two that are well are enough.
    expect(await told(watch(), [b, {}, {}, b])).toEqual([[], [], [], []])
  })

  test('another reason is told when it lasts, and not each time that it changes', async () => {
    const [d, e] = [{ [one]: down }, { [one]: { fault: 500 } }] as Record<string, Does>[]
    const line = (why: string) => [`recovery page, Base: ${HOSTS[8453][0]} ${why}: 2 of 3 are well`]
    // What is before a node says now one and now another.
    expect(await told(watch(), [502, 503, 504, 504, 502].map((fault) => ({ [one]: { fault } as Does })))).toEqual([[], line('answers 502, 503 or 504'), [], [], []])
    expect(await told(watch(), [d!, d!, e!, e!, e!, d!, e!, d!, d!])).toEqual([[], line(DOWN), [], line('answers 500'), [], [], [], [], line(DOWN)])
  })

  test('each network by itself, only while somebody can recover there, and with a last word when nobody can while one is open', async () => {
    let on: SafeChainId[] = []
    const w = watch(() => on)
    const does = { [PAGE_NODES[143][0]]: down }
    const asked = nodes(does)
    expect([await w.pass(), await w.pass(), asked.length]).toEqual([[], [], 0])
    on = [8453, 143]
    await w.pass()
    const line = [`recovery page, Monad: ${HOSTS[143][0]} ${DOWN}: 2 of 3 are well`]
    expect(await w.pass()).toEqual(line)
    on = [8453]
    const over = ['recovery page, Monad: nobody can recover there now, so its nodes are not asked any more']
    expect([await w.pass(), await w.pass()]).toEqual([over, []])
    // What was known of it is over: it begins again.
    on = [8453, 143]
    expect([await w.pass(), await w.pass()]).toEqual([[], line])
    on = []
    expect([await w.pass(), await w.pass()]).toEqual([over, []])
    // Nothing was open.
    on = [143]
    await w.pass()
    on = []
    expect(await w.pass()).toEqual([])
    // Turned off while its nodes are asked whether the page may: nothing more goes out. And while they answer: that counts for nothing.
    const at = async (last: number) => {
      on = [8453]
      const w = watch(() => on)
      await told(w, [{ [one]: down }])
      const asked = nodes({ [one]: { before: 403 } }, () => void (asked.length === last && (on = [])))
      const first = await w.pass()
      const posts = asked.filter((a) => a.method === 'POST').length
      on = [8453]
      return [first, posts, await told(w, [{}])]
    }
    expect([await at(3), await at(7)]).toEqual([[[], 0, [[]]], [[], 4, [[]]]])
    // Off for an instant, so that one of the three was not asked: two are not a pass.
    let off = false
    const blink = watch(() => (off ? ((off = false), []) : [8453]))
    for (let i = 0; i < 2; i++) {
      const asked = nodes({}, () => void (asked.length === 1 && (off = true)))
      expect([await blink.pass(), asked.filter((a) => a.method === 'POST').length]).toEqual([[], 4])
    }
    // What was known of the network itself too: with its alert open when that ended, it is told again.
    on = [8453]
    const all = watch(() => on)
    const open = async () => (await told(all, [0, 1].map(() => ({ [one]: down, [two]: down })))).map((t) => t.filter((l) => l.startsWith('recovery page: no recovery starts on Base')).length)
    expect(await open()).toEqual([0, 1])
    on = []
    expect((await all.pass()).length).toBe(1)
    on = [8453]
    expect(await open()).toEqual([0, 1])
  })

  test('never two passes at once, and one that fails is not the end of them: its error is told without the secrets of a provider', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    let fails = true
    const w = new PageNodes(ORIGIN, () => {
      if (fails) throw new Error('the store of somehost')
      return [8453]
    }, (t) => t.replace('somehost', '<hidden>'), () => {}, () => NOW)
    expect(await w.read().then(() => 'ended', String)).toBe('ended')
    expect(error.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[page-nodes]'))).toEqual(['[page-nodes] a pass did not end: the store of <hidden>'])
    error.mockRestore()
    fails = false
    const asked = nodes()
    await Promise.all([w.read(), w.read()])
    expect(asked.length).toBe(9)
    await w.read()
    expect(asked.length).toBe(18)
  })

  test('one that does not end is over after a minute, with a line, and what it finds later counts for nothing', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const limits: number[] = []
    const real = globalThis.setTimeout
    const w = watch()
    // A node whose request takes no end, also when it is told to.
    let answers = () => {}
    nodes({ [one]: down }, ({ url }) => (url === one ? new Promise<void>((r) => (answers = r)) : undefined))
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void, ms: number) => (limits.push(ms), real(f, ms === PAGE_NODES_PASS_MS ? 20 : ms))) as never)
    expect(await Promise.race([w.pass(), Bun.sleep(3000).then(() => 'still there')])).toEqual([])
    timer.mockRestore()
    const lines = error.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[page-nodes]'))
    error.mockRestore()
    expect([lines, limits.includes(60_000)]).toEqual([['[page-nodes] a pass did not end: it took more than 60 s'], true])
    nodes()
    expect(await w.pass()).toEqual([])
    answers()
    await Bun.sleep(20)
    expect(await told(w, [{ [one]: down }])).toEqual([[]])
  })

  test('what is told is whole in the log, also the longest, and has nothing that a node wrote', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const all = [1, 8453, 143] as const
    const w = new PageNodes(ORIGIN, () => all, (t) => t, undefined, () => NOW)
    const twice = async (does: Does) => {
      nodes(Object.fromEntries(all.flatMap((chainId) => PAGE_NODES[chainId].map((url) => [url, does]))))
      await w.read()
      await w.read()
    }
    await twice({ says: { getChainId: 5n, getThreshold: 0n, getGuardians: [A], nonce: 1n }, code: '0x' })
    await twice({})
    await twice(down)
    const lines = error.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[alert] recovery page'))
    error.mockRestore()
    expect(lines.length).toBe(3 * (3 + 9))
    for (const l of lines) expect(l).toMatch(/^\[alert\] recovery page(: no recovery starts on \w+, 0 of 3 nodes are well: not \S+, \S+, \S+(\.co|\.org|\.com)|: recoveries start on \w+ again, 3 of 3 nodes are well|, \w+: \S+ (is well again: 3 of 3 are well|(is wrong about network, Safe, guardians, nonce, code|does not answer, or with something else): 0 of 3 are well))$/)
    expect(lines.join(' ')).not.toMatch(/text of the node|secret|redacted/i)
  })

  test('only in the operator of the home that is live, and by the page that its settings come from', async () => {
    const o = { home: true, live: true, shadow: false, forked: false, settingsUrl: `${ORIGIN}/api/operator/settings` }
    const made = (x: Partial<typeof o> & { settingsUrl?: string | undefined }) => pageNodesFor({ ...o, ...x } as typeof o, () => [8453], (t) => t)
    expect(made({})).toBeInstanceOf(PageNodes)
    for (const off of [{ home: false }, { live: false }, { shadow: true }, { forked: true }, { settingsUrl: undefined }, { settingsUrl: 'http://127.0.0.1:8787/x' }]) expect([off, made(off as never)]).toEqual([off, null])
    const asked = nodes()
    await made({})!.read()
    expect(new Set(asked.map((a) => a.headers.get('origin')))).toEqual(new Set([ORIGIN]))
  })

  test('the first one is two minutes after the start, and then each half an hour', () => {
    const timers: [string, number][] = []
    const [out, every] = [spyOn(globalThis, 'setTimeout').mockImplementation(((_: unknown, ms: number) => (timers.push(['once', ms]), {})) as never), spyOn(globalThis, 'setInterval').mockImplementation(((_: unknown, ms: number) => (timers.push(['every', ms]), {})) as never)]
    watch().w.start()
    for (const t of [out, every]) t.mockRestore()
    expect([timers, PAGE_NODES_FIRST_MS, PAGE_NODES_READ_MS]).toEqual([[['once', 120_000], ['every', 1_800_000]], 120_000, 1_800_000])
  })
})

describe('a node that is not honest (#642)', () => {
  /** A server that answers in the place of one node. `sent`: how much of an answer without end, and whether the reader left. */
  let path: string[] = []
  let sent = { bytes: 0, left: false }
  let way: 'sends the question away' | 'sends the call away' | 'no end' | 'refuses without end' | 'packs when it may' | 'packs always' = 'no end'
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
  const endless = () =>
    new ReadableStream({
      async pull(c) {
        await Bun.sleep(1)
        sent.bytes += 16_384
        // It ends at last, so that a reader that takes it all ends too.
        if (sent.bytes > 8_000_000) return c.close()
        c.enqueue(new Uint8Array(16_384).fill(32))
      },
      cancel: () => void (sent.left = true),
    })
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const at = new URL(req.url).pathname
      path.push(`${req.method} ${at}`)
      const away = new Response(null, { status: 307, headers: { ...cors, location: '/other' } })
      if (at === '/other') return new Response(null, { status: 204, headers: cors })
      if (req.method === 'OPTIONS') return way === 'sends the question away' ? away : way === 'refuses without end' ? new Response(endless(), { status: 403, headers: cors }) : new Response(null, { status: 204, headers: cors })
      if (way.startsWith('packs')) {
        const text = JSON.stringify({ result: answered(one, {}, await req.text()).result })
        if (way === 'packs when it may' && !/gzip/.test(req.headers.get('accept-encoding') ?? '')) return new Response(text, { headers: cors })
        const body = Bun.gzipSync(text)
        return new Response(body, { headers: { ...cors, 'content-encoding': 'gzip', 'content-length': String(body.length) } })
      }
      return way === 'sends the call away' ? away : new Response(endless(), { headers: cors })
    },
  })
  afterAll(() => void server.stop(true))
  beforeEach(() => ((path = []), (sent = { bytes: 0, left: false })))
  const pass = async () => (await told(watch(), [0, 1].map(() => ({ [one]: { real: new URL('/', server.url) } }))))[1]

  test('nobody else is asked when it sends us there', async () => {
    for (way of ['sends the question away', 'sends the call away'] as const) {
      expect(await pass()).toEqual([`recovery page, Base: ${HOSTS[8453][0]} ${DOWN}: 2 of 3 are well`])
      expect([way, path.filter((p) => p.endsWith('/other'))]).toEqual([way, []])
    }
  })

  test('none is asked to pack its answer, and one that does it all the same is not opened: a few KB can be many MB', async () => {
    way = 'packs when it may'
    expect(await pass()).toEqual([])
    way = 'packs always'
    expect(await pass()).toEqual([`recovery page, Base: ${HOSTS[8453][0]} ${DOWN}: 2 of 3 are well`])
  })

  test('an answer is read to 64 KB and no further, and one that is not read at all is dropped', async () => {
    expect(PAGE_NODE_MOST_BYTES).toBe(65_536)
    way = 'no end'
    expect(await pass()).toEqual([`recovery page, Base: ${HOSTS[8453][0]} answers with more than it was asked: 2 of 3 are well`])
    expect(sent.bytes).toBeLessThan(4_000_000)
    way = 'refuses without end'
    sent = { bytes: 0, left: false }
    expect(await pass()).toEqual([`recovery page, Base: ${HOSTS[8453][0]} does not let our page ask (403): 2 of 3 are well`])
    await Bun.sleep(100)
    expect([sent.left, sent.bytes < 4_000_000]).toEqual([true, true])
  })
})

describe('which networks the page would ask about', () => {
  const nets = (w: ReturnType<typeof world>) => w.baseOp.op.pageNetworks()

  test('the ones of the Safes that a recovery of that account would be about, and none when it is off for everybody', () => {
    expect(nets(world())).toEqual([8453, 1, 143])
    expect(nets(world({ sibling: false, monad: false }))).toEqual([8453])
    // Before the operators recover every Safe, the page asks about the home alone.
    expect(nets(world({ every: false }))).toEqual([8453])
    const w = world()
    w.flags.base = false
    expect(nets(w)).toEqual([])
  })

  test('each once, of every account that can, and of no other', () => {
    const w = world({ sibling: false, monad: false })
    const add = (key: string, remote?: boolean) =>
      (w.baseOp.state.accounts[key] = { ...w.baseOp.acc, accountKey: key, ctx: { ...w.baseOp.acc.ctx, accountKey: key }, ...(remote && { remote: world().baseOp.acc.remote! }) } as never)
    add('second', true)
    add('third')
    expect(nets(w)).toEqual([8453, 143])
    const cfg = w.baseOp.op.cfg as { opsScopedFlags: () => unknown }
    cfg.opsScopedFlags = () => ({ guardian_recovery: ['third'], approve_any_passkey: null })
    expect(nets(w)).toEqual([8453])
  })
})
