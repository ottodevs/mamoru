// otto/mamoru#642: the watch of the public nodes that the page asks before a recovery file signs.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, multicall3Abi, pad, toHex, type Hex } from 'viem'
import { address, registryFor, safeAbi } from '@mamoru/registry'
import type { Address } from '@mamoru/domain'
import { socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { PAGE_NODES } from '@mamoru/account/guardian/page-nodes'
import { HOME, REMOTE, stopServers, world } from './recovery-operators.ts'
import { PAGE_NODE_OLD_MS, PageNodes, pageNodesFor, type PageSafe } from '../src/page-nodes.ts'

const ORIGIN = 'https://beta.example'
const SAFE = getAddress(pad('0x5a7e01', { dir: 'right', size: 20 }))
const [A, B] = ['0x5a7e02', '0x5a7e03'].map((x) => getAddress(pad(x as Hex, { dir: 'right', size: 20 }))) as [Address, Address]
const NOW = 1_800_000_000_000
const HOSTS = { 8453: ['mainnet.base.org', 'base-rpc.publicnode.com', 'gateway.tenderly.co'], 143: ['rpc2.monad.xyz', 'monad-mainnet.drpc.org', 'gateway.tenderly.co'] } as const

/** What a node does: a fault, or the chain as it has it. */
type Does = { short?: boolean; fault?: 'down' | 'html' | 'error' | 'closed' | 'no-header' | 'silent' | 500 | 429; old?: number; guardians?: Address[]; nonce?: bigint; on?: boolean; threshold?: bigint; cors?: string; allows?: string }
const fetched = spyOn(globalThis, 'fetch')
afterEach(() => void fetched.mockReset())
afterAll(() => (fetched.mockRestore(), stopServers()))

/** The nodes, by their address, and what is asked of each. One that is not named is well. */
function nodes(does: Record<string, Does> = {}) {
  const asked: { url: string; method: string; headers: Headers; to?: Address; block?: string }[] = []
  fetched.mockImplementation((async (input: string, init: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init.headers)
    const d = does[url] ?? {}
    const call = { url, method: init.method!, headers } as (typeof asked)[number]
    asked.push(call)
    if (d.fault === 'down') throw new TypeError('fetch failed: http://key:secret@node')
    if (d.fault === 'silent') return new Promise((_, no) => init.signal!.addEventListener('abort', () => no(init.signal!.reason)))
    const cors = { 'access-control-allow-origin': d.cors ?? '*' }
    if (init.method === 'OPTIONS') return new Response(null, { status: d.fault === 'closed' ? 403 : 204, headers: { ...cors, 'access-control-allow-headers': d.allows ?? 'Accept, Content-Type' } })
    if (typeof d.fault === 'number') return new Response('a text of the node', { status: d.fault, headers: cors })
    if (d.fault === 'html') return new Response('<html>a text of the node', { headers: cors })
    if (d.fault === 'error') return Response.json({ error: { code: -32000, message: 'a text of the node' } }, { headers: cors })
    const [{ to, data }, block] = (JSON.parse(String(init.body)) as { params: [{ to: Address; data: Hex }, string] }).params
    Object.assign(call, { to, block })
    const calls = (decodeFunctionData({ abi: multicall3Abi, data }).args as unknown as [{ target: Address; callData: Hex }[]])[0]
    const result = (d.short ? calls.slice(0, -1) : calls).map(({ target, callData }, i) => {
      if (i === 0) return { success: true, returnData: toHex(BigInt(Math.floor((NOW - (d.old ?? 0)) / 1000)), { size: 32 }) }
      const abi = (isAddressEqual(target, SAFE) ? safeAbi : socialRecoveryModuleAbi) as typeof socialRecoveryModuleAbi
      const { functionName } = decodeFunctionData({ abi, data: callData })
      const value = { isModuleEnabled: d.on ?? true, getGuardians: d.guardians ?? [A], threshold: d.threshold ?? 1n, nonce: d.nonce ?? 0n }[functionName as string]
      return { success: true, returnData: encodeFunctionResult({ abi, functionName, result: value } as never) }
    })
    return Response.json({ result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) }, { headers: d.fault === 'no-header' ? {} : cors })
  }) as never)
  return asked
}

const home: PageSafe = { chainId: 8453, safe: SAFE }
function watch(safes: () => PageSafe[] = () => [home]) {
  const said: string[] = []
  const w = new PageNodes(ORIGIN, safes, (t) => void said.push(t), () => NOW)
  /** One pass, and what it told. */
  return { pass: async () => (said.splice(0), await w.read(), [...said]), w }
}
const [one, two, three] = PAGE_NODES[8453]

describe('the public nodes that the page asks (#642)', () => {
  test('they are asked as the page does: whether it may, and then about that Safe, now, by the contract that the registry pins', async () => {
    const asked = nodes()
    const both: PageSafe[] = [home, { chainId: 143, safe: SAFE }]
    expect(await watch(() => both).pass()).toEqual([])
    for (const { chainId } of both)
      for (const url of PAGE_NODES[chainId]) {
        const its = asked.filter((a) => a.url === url)
        expect(its.map((a) => [a.method, a.headers.get('origin'), a.to, a.block])).toEqual([['OPTIONS', ORIGIN, undefined, undefined], ['POST', ORIGIN, address('Multicall3', registryFor(chainId)!), 'latest']])
        expect([its[0]!.headers.get('access-control-request-method'), its[0]!.headers.get('access-control-request-headers'), its[1]!.headers.get('content-type')]).toEqual(['POST', 'content-type', 'application/json'])
      }
    expect(asked.length).toBe(12)
  })

  test('one that is of no use to the page is told at the second time in a row, once, and once when it is back', async () => {
    const cases: [Does, string][] = [
      [{ fault: 'down' }, 'does not answer, or with something else'],
      [{ fault: 'html' }, 'does not answer, or with something else'],
      [{ fault: 'error' }, 'answers with an error'],
      [{ fault: 500 }, 'answers 500'],
      [{ fault: 429 }, 'answers 429'],
      [{ fault: 'closed' }, 'does not let our page ask (403)'],
      [{ cors: 'https://other.example' }, 'does not let our page ask (204)'],
      [{ allows: 'accept' }, 'does not let our page ask (204)'],
      [{ fault: 'no-header' }, 'does not let our page read its answer'],
      [{ short: true }, 'answers with less than it was asked'],
      [{ old: PAGE_NODE_OLD_MS }, 'is 10 minutes behind'],
    ]
    for (const [does, why] of cases) {
      const w = watch()
      nodes({ [two]: does })
      const told = [await w.pass(), await w.pass(), await w.pass()]
      nodes()
      expect([why, ...told, await w.pass(), await w.pass()]).toEqual([
        why,
        [],
        [`recovery page, Base: ${HOSTS[8453][1]} ${why}: 2 of 3 are well`],
        [],
        [`recovery page, Base: ${HOSTS[8453][1]} is well again, 3 of 3 are`],
        [],
      ])
    }
    // What is well: a page named by itself, every header allowed, and a block of a moment ago.
    const w = watch()
    nodes({ [one]: { cors: ORIGIN }, [two]: { allows: '*' }, [three]: { old: PAGE_NODE_OLD_MS - 1000 } })
    expect([await w.pass(), await w.pass()]).toEqual([[], []])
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
    const told = [await Promise.race([w.pass(), late()]), await Promise.race([w.pass(), late()])]
    timeout.mockRestore()
    expect([told, new Set(limits)]).toEqual([[[], [`recovery page, Base: ${HOSTS[8453][0]} does not answer in 10 s: 2 of 3 are well`]], new Set([10_000])])
  })

  test('once, and once more after it was well, is not told', async () => {
    const w = watch()
    const told: string[][] = []
    for (const does of [{ fault: 'down' }, {}, { fault: 'down' }, {}] as Does[]) (nodes({ [one]: does }), told.push(await w.pass()))
    expect(told).toEqual([[], [], [], []])
  })

  test('with less than two that are well it says what that does to a recovery', async () => {
    const w = watch()
    nodes({ [one]: { fault: 'down' }, [three]: { fault: 500 } })
    await w.pass()
    expect(await w.pass()).toEqual([
      `recovery page, Base: ${HOSTS[8453][0]} does not answer, or with something else: 1 of 3 are well, no recovery starts there`,
      `recovery page, Base: ${HOSTS[8453][2]} answers 500: 1 of 3 are well, no recovery starts there`,
    ])
  })

  test('the one that says otherwise than two that agree is told, and on what', async () => {
    for (const [does, what] of [[{ guardians: [A, B] }, 'guardians'], [{ nonce: 1n }, 'nonce'], [{ on: false }, 'module'], [{ threshold: 2n }, 'threshold']] as [Does, string][]) {
      const w = watch()
      nodes({ [three]: does })
      await w.pass()
      expect([what, await w.pass()]).toEqual([what, [`recovery page, Base: ${HOSTS[8453][2]} differs on ${what}: 2 of 3 are well`]])
    }
  })

  test('when no two agree each of them is told, and one that is alone to answer is not', async () => {
    const w = watch()
    nodes({ [one]: { nonce: 1n }, [two]: { nonce: 2n } })
    await w.pass()
    expect((await w.pass()).map((t) => [t.split(' ')[3], /0 of 3 are well/.test(t), /differs on nonce/.test(t)])).toEqual(HOSTS[8453].map((h) => [h, true, true]))

    const v = watch()
    nodes({ [one]: { nonce: 1n }, [two]: { fault: 'down' } })
    await v.pass()
    expect((await v.pass()).map((t) => [t.split(' ')[3], /0 of 3 are well/.test(t), /differs on nonce/.test(t)])).toEqual(HOSTS[8453].map((h, i) => [h, true, i !== 1]))

    const u = watch()
    nodes({ [one]: { nonce: 1n }, [two]: { fault: 'down' }, [three]: { fault: 'down' } })
    await u.pass()
    expect((await u.pass()).map((t) => t.split(' ')[3])).toEqual(HOSTS[8453].slice(1))
  })

  test('each network by itself, and only while somebody can recover there', async () => {
    let on: PageSafe[] = []
    const w = watch(() => on)
    const does = { [PAGE_NODES[143][0]]: { fault: 'down' } } as const
    const asked = nodes(does)
    expect([await w.pass(), await w.pass(), asked.length]).toEqual([[], [], 0])
    on = [home, { chainId: 143, safe: SAFE }]
    await w.pass()
    expect(await w.pass()).toEqual([`recovery page, Monad: ${HOSTS[143][0]} does not answer, or with something else: 2 of 3 are well`])
    // Nobody there any more: what was known of it is over, and it does not come back as news.
    on = [home]
    await w.pass()
    on = [home, { chainId: 143, safe: SAFE }]
    nodes()
    expect(await w.pass()).toEqual([])
    nodes(does)
    expect([await w.pass(), (await w.pass()).length]).toEqual([[], 1])
  })

  test('never two passes at once, and one that fails is not the end of them', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    let fails = true
    const w = watch(() => {
      if (fails) throw new Error('the store')
      return [home]
    })
    expect(await w.w.read().then(() => 'ended', String)).toBe('ended')
    expect(error.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[page-nodes]'))).toEqual(['[page-nodes] a pass did not end: the store'])
    error.mockRestore()
    fails = false
    const asked = nodes()
    await Promise.all([w.w.read(), w.w.read()])
    expect(asked.length).toBe(6)
    await w.w.read()
    expect(asked.length).toBe(12)
  })

  test('what is told is whole in the log, also the longest, and has nothing that a node wrote', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    const all: PageSafe[] = ([1, 8453, 143] as const).map((chainId) => ({ chainId, safe: SAFE }))
    const w = new PageNodes(ORIGIN, () => all, undefined, () => NOW)
    const twice = async (does: (i: number) => Does) => {
      nodes(Object.fromEntries(all.flatMap((s) => PAGE_NODES[s.chainId].map((url, i) => [url, does(i)]))))
      await w.read()
      await w.read()
    }
    const odd = (n: number): Does => ({ on: n === 1, guardians: n ? [B] : [A], threshold: BigInt(n + 2), nonce: BigInt(n + 7) })
    await twice((i) => ({ ...odd(i), on: i === 1 }))
    await twice(() => ({}))
    await twice((i) => (i ? { fault: i === 1 ? 'down' : 'html' } : {}))
    const lines = error.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[alert] recovery page, '))
    error.mockRestore()
    expect(lines.length).toBe(9 + 9 + 6)
    for (const l of lines) expect(l).toMatch(/: \S+ (differs on (\w+, ){3}\w+: 0 of 3 are well, no recovery starts there|is well again, 3 of 3 are|does not answer, or with something else: 1 of 3 are well, no recovery starts there)$/)
    expect(lines.join(' ')).not.toMatch(/text of the node|secret|redacted/i)
  })

  test('only in the operator of the home that is live, and by the page that its settings come from', async () => {
    const o = { home: true, live: true, shadow: false, forked: false, settingsUrl: `${ORIGIN}/api/operator/settings` }
    expect(pageNodesFor(o, () => [])).toBeInstanceOf(PageNodes)
    for (const off of [{ home: false }, { live: false }, { shadow: true }, { forked: true }, { settingsUrl: undefined }, { settingsUrl: 'http://127.0.0.1:8787/x' }]) expect([off, pageNodesFor({ ...o, ...off }, () => [])]).toEqual([off, null])
    const asked = nodes()
    await pageNodesFor(o, () => [home])!.read()
    expect(new Set(asked.map((a) => a.headers.get('origin')))).toEqual(new Set([ORIGIN]))
  })
})

describe('which Safes they are asked about', () => {
  const ids = (w: ReturnType<typeof world>): [number, string][] => w.baseOp.op.pageSafes().map((s) => [s.chainId, s.safe.toLowerCase()])
  const [home, remote] = [HOME, REMOTE].map((a) => a.toLowerCase()) as [string, string]

  test('the ones that a recovery of that account would be about, by network, and none when it is off for everybody', () => {
    expect(ids(world())).toEqual([[8453, home], [1, home], [143, remote]])
    expect(ids(world({ sibling: false, monad: false }))).toEqual([[8453, home]])
    // Before the operators recover every Safe, only the home is.
    expect(ids(world({ every: false }))).toEqual([[8453, home]])
    const w = world()
    w.flags.base = false
    expect(ids(w)).toEqual([])
  })

  test('one for each network, of any account that can: one that cannot is not asked about', () => {
    const w = world({ monad: false })
    const at = (a: string) => getAddress(pad(a as Hex, { dir: 'right', size: 20 }))
    const add = (key: string, address: Address, remote?: Address) =>
      (w.baseOp.state.accounts[key] = { ...w.baseOp.acc, accountKey: key, ctx: { ...w.baseOp.acc.ctx, accountKey: key, address }, ...(remote && { remote: { ...world().baseOp.acc.remote!, address: remote } }) } as never)
    add('second', at('0x5a7e11'), at('0x5a7e12'))
    add('third', at('0x5a7e13'), at('0x5a7e14'))
    expect(ids(w)).toEqual([[8453, home], [1, home], [143, at('0x5a7e12').toLowerCase()]])
    const cfg = w.baseOp.op.cfg as { opsScopedFlags: () => unknown }
    cfg.opsScopedFlags = () => ({ guardian_recovery: ['third'], approve_any_passkey: null })
    expect(ids(w)).toEqual([[8453, at('0x5a7e13').toLowerCase()], [1, at('0x5a7e13').toLowerCase()], [143, at('0x5a7e14').toLowerCase()]])
  })
})
