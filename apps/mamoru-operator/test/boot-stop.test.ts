// otto/mamoru#674: an operator that was stopped runs nothing any more. A timer that one test left went on asking while the next one counted.
import { expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAddress } from 'viem'
import { teamSafe, teamSafeConfig } from '@mamoru/account/team-safe'
import { bootOperator, type BootOptions } from '../src/boot.ts'

const SRC = join(import.meta.dir, '../src/')
const TEAM = teamSafe(['a1', 'a2'].map((b) => getAddress(`0x${b.repeat(20)}`)))

/** Every timer that the operator's own code starts from now on and that neither ran out nor was ended, by who started it. */
function watchTimers() {
  const open = new Map<unknown, string>()
  const by = () => (new Error().stack ?? '').split('\n').find((l) => l.includes('/') && !l.includes(import.meta.file))?.split(SRC)[1]?.replace(/:.*/, '') ?? null
  const note = <T>(timer: T, kind: string, who: string | null): T => {
    // The deadline of a read, which nobody ends when the read is over: nothing runs at its end.
    if (who && !who.startsWith('team-safe.ts')) open.set(timer, `${kind} ${who}`)
    return timer
  }
  const real = { every: globalThis.setInterval, after: globalThis.setTimeout, end: globalThis.clearTimeout }
  const spies = [
    spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms: number) => note(real.every(run, ms), `every ${ms}`, by())) as never),
    spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms: number) => {
      const timer: unknown = note(
        real.after(() => (open.delete(timer), run()), ms),
        `after ${ms}`,
        by(),
      )
      return timer
    }) as never),
    ...(['clearInterval', 'clearTimeout'] as const).map((name) => spyOn(globalThis, name).mockImplementation(((timer: never) => (open.delete(timer), real.end(timer))) as never)),
    ...(['log', 'error'] as const).map((name) => spyOn(console, name).mockImplementation(() => {})),
  ]
  return { left: () => [...open.values()].sort(), restore: () => spies.forEach((s) => void s.mockRestore()) }
}

/** A node that knows its chain and its head, and refuses the rest. Anything else that is asked over HTTP gets an empty answer. */
function node(chainId: number) {
  const answers: Record<string, unknown> = { eth_chainId: `0x${chainId.toString(16)}`, eth_getBalance: '0x0', eth_blockNumber: '0x64' }
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      type Call = { id: number; method: string }
      const body = (await req.json().catch(() => null)) as Call | Call[] | null
      const one = (r: Call) => ({ jsonrpc: '2.0', id: r.id, ...(answers[r.method] ? { result: answers[r.method] } : { error: { code: -32601, message: 'stub' } }) })
      return Response.json(Array.isArray(body) ? body.map(one) : body ? one(body) : {})
    },
  })
}

test.each([
  ['Base, with all that it can run', 8453, 19],
  ['Monad, with all that it can run', 143, 15],
] as const)('%s: once it is stopped no timer of it is left', async (_, chainId, least) => {
  const nodes = [node(8453), node(1), node(143)]
  const [base, ethereum, monad] = nodes.map((n) => `http://127.0.0.1:${n.port}/`) as [string, string, string]
  const env = { ...process.env }
  Object.assign(process.env, { MAMORU_TEAM_SAFE: teamSafeConfig(TEAM), MAMORU_PRINCIPAL_SCAN: 'on', MAMORU_FLEET_TICK: 'shadow', MAMORU_SNAPSHOT_MONAD: '1', MAMORU_HOME_RPC_URL: base, MAMORU_MONAD_RPC_FALLBACKS: monad })
  const there = chainId === 8453 ? { rpcUrl: base, l1RpcUrl: ethereum, monadRpcUrl: monad, peerOperators: `143=${monad}`, policyId: 'conservador-live-v2' } : { rpcUrl: monad, peerOperators: `8453=${base}`, policyId: 'lab-wmon-usdc-monad-v1' }
  const timers = watchTimers()
  try {
    const op = await bootOperator({ ...there, settingsUrl: base, secret: randomBytes(32).toString('hex'), stateDir: mkdtempSync(join(tmpdir(), 'mamoru-boot-stop-')), port: 0 } as BootOptions)
    // The snapshot of Monad starts its own once its first read is over.
    for (let i = 0; i < 200 && timers.left().length < least; i++) await Bun.sleep(20)
    expect(timers.left().length).toBeGreaterThanOrEqual(least)
    op.stop()
    // What was being read ends by itself.
    for (let i = 0; i < 200 && timers.left().length; i++) await Bun.sleep(20)
    expect(timers.left()).toEqual([])
  } finally {
    timers.restore()
    process.env = env
    for (const n of nodes) n.stop(true)
  }
}, 20_000)

test('the boot starts no timer that its stop does not know of', () => {
  expect(readFileSync(join(SRC, 'boot.ts'), 'utf8').match(/.*\bset(Interval|Timeout|Immediate)\(.*/g)).toBeNull()
})
