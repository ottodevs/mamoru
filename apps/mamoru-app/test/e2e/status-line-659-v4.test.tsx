import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FundingView } from '@mamoru/domain'
import { statusLineAccount } from '../../src/web/fixtures/money.ts'
import { engineStatus } from '../../src/web/routes/home.tsx'

// otto/mamoru#659: an account whose Safe on Monad has another address than its Safe on Base (every live account with a Monad
// leg is one). The home asks the peer about the Monad Safe by its own address (it is in the owner's `ownerSafes` that
// `peerRead` also asks about), the Monad operator finds the account by `ctx.address` (`exposureFor`), and the reason it gives
// reaches the line. The peer is the real HTTP handler (`startServer`); only the lookup of the account is stood in for.
const op = (name: string) => import(join(import.meta.dir, '../../../mamoru-operator/src', name)) as Promise<any> // eslint-disable-line @typescript-eslint/no-explicit-any
const SECRET = 'test-operator-secret'
const BASE_SAFE = '0x5a7e000000000000000000000000000000000b01'
const MONAD_SAFE = '0x5a7e000000000000000000000000000000000143'
const U = 1_000_000n
const dirs: string[] = []
const servers: { stop(force: boolean): void }[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** The Monad operator: one account there, its Safe is MONAD_SAFE. As `exposureFor` does, an address no account has is read as a Safe nobody owns: no engine. */
async function monadOperator() {
  const { startServer } = await op('server.ts')
  const { RpcMetrics } = await op('metrics.ts')
  const { baseRegistry } = await import('@mamoru/registry')
  const d = mkdtempSync(join(tmpdir(), 'mamoru-v4-'))
  dirs.push(d)
  const asked: string[] = []
  const fake = {
    cfg: { chainId: 143, registry: baseRegistry, live: true, policy: { policyId: 'p' } },
    relayer: { address: '0x1111111111111111111111111111111111111111' },
    exposureFor: async (address: string) => {
      asked.push(address.toLowerCase())
      const owned = address.toLowerCase() === MONAD_SAFE
      return {
        chainId: 143, address: address.toLowerCase(), block: '7', idleUsdc: owned ? (5n * U).toString() : '0', placedUsdc: '0', active: owned,
        ...(owned ? { engine: { ageMs: 5_000, dueInMs: 15_000, waiting: [{ bucket: 'b', pool: 'pool:WMON/USDC/3000', code: 'DECIDE_WAIT_GAS', amountUsdc: (5n * U).toString() }] } } : {}),
      }
    },
  }
  const server = startServer(fake, { secret: SECRET, hostname: '127.0.0.1', port: 0, rpcMetrics: new RpcMetrics(d), gitSha: 'x', bootedAt: Date.now() })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, asked }
}

/** The account as the page gets it: 5.00 USDC idle on Monad, in the Safe at MONAD_SAFE, with what the home's money map holds for that leg. */
function pageView(engine: unknown): FundingView {
  const a = statusLineAccount('a', 0)
  const base = a.money!.chains[0]!
  const idle = [{ token: 'USDC', amount: (5n * U).toString(), decimals: 6, valueUsdc: (5n * U).toString() }]
  const monad = { ...base, chainId: 143, safe: MONAD_SAFE, positions: [], idle, totalUsdc: (5n * U).toString(), ...(engine ? { engine } : {}) }
  const placed = BigInt(base.totalUsdc) - BigInt(base.idle[0]?.valueUsdc ?? 0)
  return {
    ...a, active: true, usdc: (5n * U).toString(), idle, engine: { placing: false, nextReviewAt: '2026-12-30T11:53:00.000Z' },
    money: { ...a.money!, totalUsdc: (placed + 5n * U).toString(), chains: [{ ...base, safe: BASE_SAFE, idle: [], totalUsdc: placed.toString() }, monad] },
  } as unknown as FundingView
}

test('a V4 account (two different addresses), asked by the Monad Safe: the reason reaches the line', async () => {
  const { PeerExposure } = await op('exposure.ts')
  const peer = await monadOperator()
  const peers = new PeerExposure([{ chainId: 143, url: peer.url }], SECRET)
  // What `peerRead` asks: the account's own address, then the owner's other Safes (the Monad one is among them).
  expect((await peers.read(BASE_SAFE, 0)).ok).toBe(true)
  expect((await peers.read(MONAD_SAFE, 0)).ok).toBe(true)
  expect(peer.asked).toEqual([BASE_SAFE, MONAD_SAFE])
  // The Base address is nobody's Safe on Monad: no view under it. The Monad Safe's own address has one.
  expect(peers.engineOf(143, BASE_SAFE)).toBeUndefined()
  const engine = peers.engineOf(143, MONAD_SAFE)
  expect(engine?.waiting?.[0]?.code).toBe('DECIDE_WAIT_GAS')
  // The money map puts it on the leg by the leg's Safe; the line names it.
  expect(engineStatus(pageView(engine))!.line).toMatch(/^5\.00 USDC waits until moving it is worth the gas\. Next check at \d\d:\d\d\.$/)
})

test('the same account with no entry for its Monad Safe in `ownerSafes`: only the Base address is asked, no view, "not placed yet"', async () => {
  const { PeerExposure } = await op('exposure.ts')
  const peer = await monadOperator()
  const peers = new PeerExposure([{ chainId: 143, url: peer.url }], SECRET)
  expect((await peers.read(BASE_SAFE, 0)).ok).toBe(true)
  expect(peer.asked).toEqual([BASE_SAFE])
  expect(peers.engineOf(143, MONAD_SAFE)).toBeUndefined()
  expect(engineStatus(pageView(peers.engineOf(143, MONAD_SAFE)))!.line).toMatch(/^5\.00 USDC is not placed yet\. Next check at \d\d:\d\d\.$/)
})
