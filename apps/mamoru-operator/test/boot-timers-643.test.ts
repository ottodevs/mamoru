// otto/mamoru#643: stop() leaves none of the operator's timers running. One left over called its RPC proxy a minute later, in
// whatever test file ran by then.
import { afterAll, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bootOperator, type BootOptions } from '../src/boot.ts'
import { quiet } from './owner-world.ts'

/** A node of this chain as far as boot can tell. */
const node = (chainId: number) => Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  const one = (r: { id: number; method: string }) => ({ jsonrpc: '2.0', id: r.id, result: r.method === 'eth_chainId' ? `0x${chainId.toString(16)}` : '0x0' })
  const b = (await req.json()) as { id: number; method: string } | { id: number; method: string }[]
  return Response.json(Array.isArray(b) ? b.map(one) : one(b))
} })
const nodes = { base: node(8453), monad: node(143), ethereum: node(1) }
afterAll(() => Object.values(nodes).forEach((n) => void n.stop(true)))
const url = (n: keyof typeof nodes) => `http://127.0.0.1:${nodes[n].port}/`

/** Boots and stops one: the timers that boot.ts set, and those left. */
async function timers(over: Partial<BootOptions>) {
  const real = { setInterval, setTimeout, clearTimeout }
  const set = new Set<unknown>()
  const left = new Set<unknown>()
  const watched = (f: typeof setTimeout) => ((...a: Parameters<typeof setTimeout>) => {
    const t = f(...a)
    if (/\/src\/boot\.ts/.test(new Error().stack?.split('\n')[2] ?? '')) set.add(t), left.add(t)
    return t
  }) as never
  Object.assign(globalThis, { setInterval: watched(real.setInterval as never), setTimeout: watched(real.setTimeout), clearTimeout: (t: never) => (left.delete(t), real.clearTimeout(t)) })
  try {
    await quiet(async () => (await bootOperator({ rpcUrl: url('base'), secret: randomBytes(32).toString('hex'), stateDir: mkdtempSync(join(tmpdir(), 'timers-643-')), port: 0, ...over })).stop())
  } finally {
    Object.assign(globalThis, real)
  }
  return { set: set.size, left: left.size }
}

test('stop() clears every timer that the boot set', async () => {
  const peer = (chainId: number) => `${chainId}=http://127.0.0.1:9`
  const boots: [string, Partial<BootOptions>][] = [
    ['Base alone', {}],
    ['Base with the others', { l1RpcUrl: url('ethereum'), monadRpcUrl: url('monad'), peerOperators: peer(143) }],
    ['Monad', { rpcUrl: url('monad'), policyId: 'lab-wmon-usdc-monad-v1', peerOperators: peer(8453) }],
  ]
  for (const [name, over] of boots) {
    const { set, left } = await timers(over)
    expect(set).toBeGreaterThan(0)
    expect([name, left]).toEqual([name, 0])
  }
})

// The team's Safe and a shadow set one each, which these boots do not reach.
test('and every one it can set is on the list that stop() clears', () => {
  const source = readFileSync(join(import.meta.dir, '../src/boot.ts'), 'utf8')
  const all = source.match(/set(Interval|Timeout)\(/g)!
  expect(source.match(/timers\.push\(set(Interval|Timeout)\(/g)).toHaveLength(all.length)
})
