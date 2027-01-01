// otto/mamoru#356, review r3: the Worker's check of a V4 home's pinned remote, against the REAL Monad operator. The app
// Worker (its own routes, its own signing) asks a Monad operator served in process by the operator's own HTTP server
// (startServer: route table, signature check, `POST remote-key` handler, Operator.remoteKey) for the account's remote
// key, and the Base operator's own RemotePeer client asks the same server: both get the same key. Only the Base
// operator's prepare answer is a stand-in (it is the party the check distrusts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { Address, MigrateV4Input } from '@mamoru/domain'
import { buildMigrateV4 } from '@mamoru/account/one-auth'
import { baseRegistry, ethereumRegistry, monadRegistry, registryFor } from '@mamoru/registry'
import { pinTestA1 } from '../../../packages/account/one-auth/pin-fixture.ts'
import { startServer } from '../src/server.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { Operator } from '../src/operator.ts'
import { world } from './owner-world.ts'
import { accountContext } from '../../mamoru-app/src/api/accounts/operator.ts'
import type { AccountRow } from '../../mamoru-app/src/api/accounts/store.ts'
import { harness, PASSKEY_A, register, sessionCookie } from '../../mamoru-app/test/api/helpers.ts'
import { modulesAnswer } from '../../mamoru-app/test/api/recovery-modules.ts'

const SECRET = 'operator-secret-for-tests-only-0123456789'
const ZERO = '0x0000000000000000000000000000000000000000' as const
const BASE_URL = 'https://operator.test'

const home = (b: AccountRow, sessionKey: Address): MigrateV4Input => ({ chainId: 8453, safe: b.address as Address, safeNonce: '0', step: 0, capUsdc: '1000000000', sessionKey: '0x000000000000000000000000000000000000dEaD', generation: '1', admit: [], oldPermissionIds: [], removeIds: [], noncesBefore: [], home: ZERO, homeDomain: 0, remote: { domain: 15, sessionKey } })
const offer = (input: MigrateV4Input) => ({ safe: input.safe, chainId: input.chainId, safeTxHash: buildMigrateV4(input, registryFor(input.chainId)).safeTxHash, summary: [], expiresAt: 'x', prepareId: 'p1', input })

/** The Monad operator, real: its Operator (a Monad config) behind its own HTTP server. */
function monadOperator(secret = SECRET) {
  const w = world(0n, { chainId: 143, registry: monadRegistry })
  const server = startServer(w.op as Operator, { secret, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({}) } as never, gitSha: 'abc', bootedAt: Date.now() })
  return { op: w.op, server, url: `http://127.0.0.1:${server.port}` }
}

/** The app Worker with its real routes: the Monad operator's calls go to `monadUrl` over HTTP, the Base prepare is `prepare`. */
async function worker(monadUrl: string, prepare: (b: AccountRow) => unknown) {
  let base!: AccountRow
  const seen: string[] = []
  const operatorFetch = async (url: string, init: RequestInit) => {
    seen.push(`${init.method} ${url}`)
    if (url.startsWith(monadUrl)) return fetch(url, init) // the real server
    if (init.method === 'POST' && url.endsWith('/prepare')) return new Response(JSON.stringify(prepare(base)), { headers: { 'content-type': 'application/json' } })
    return new Response(JSON.stringify({ state: 'none' }), { headers: { 'content-type': 'application/json' } })
  }
  // otto/mamoru#670: two nodes of Base have the Safe at the nonce that the prepare spends.
  const chainFetch = async (_: string, init: RequestInit) => {
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ data: `0x${string}` }] }
    return Response.json({ jsonrpc: '2.0', id, result: modulesAnswer(params[0].data, {}) })
  }
  const h = harness(undefined, { env: { LIVE_FUNDS: '1', OPERATOR_URL: BASE_URL, OPERATOR_URL_143: monadUrl, OPERATOR_SECRET: SECRET, BASE_RPC_URLS: 'https://one.test/rpc,https://two.test/rpc' }, operatorFetch, chainFetch })
  const res = await register(h, PASSKEY_A)
  const cookie = sessionCookie(res)
  const { accountKey } = (await res.json()) as { accountKey: string }
  base = h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(accountKey) as AccountRow
  const call = async (path: string) => {
    const r = await h.app.request(`https://app.mamoru.lol/api/accounts/${accountKey}${path}`, { method: 'POST', body: '{}', headers: { cookie, origin: 'https://app.mamoru.lol', 'content-type': 'application/json' } }, h.env)
    return { status: r.status, code: ((await r.json()) as { code?: string }).code }
  }
  return { call, seen, base: () => base }
}

describe('#356 r3: the Worker asks the real Monad operator for the pinned remote key', () => {
  const unpin: (() => void)[] = []
  beforeAll(() => unpin.push(...[baseRegistry, monadRegistry, ethereumRegistry].map(pinTestA1)))
  afterAll(() => unpin.splice(0).forEach((u) => u()))

  test("the Monad operator's own key passes; the Base operator's RemotePeer gets the same key from the same server", async () => {
    const m = monadOperator()
    try {
      // the key the Base operator pins is the one its own peer client is given by the Monad operator's server
      let pinned: Address | undefined
      const w = await worker(m.url, (b) => offer(home(b, pinned!)))
      const peer = new RemotePeer(143, m.url, SECRET)
      peer.guard = async () => null
      pinned = await peer.key(accountContext(w.base()))
      for (const route of ['activate', 'migrate-v4']) expect(await w.call(`/${route}/prepare`)).toMatchObject({ status: 200 })
      expect(w.seen.filter((s) => s === `POST ${m.url}/api/accounts/${w.base().account_key}/remote-key`)).toHaveLength(2)
      // stable: the server keeps the key it gave (Operator.remoteKey), whoever asks
      expect(await peer.key(accountContext(w.base()))).toBe(pinned)
    } finally {
      m.server.stop(true)
    }
  })

  test('a Base operator pinning a key of its own: refused (BUILD_MISMATCH)', async () => {
    const m = monadOperator()
    try {
      const w = await worker(m.url, (b) => offer(home(b, '0x000000000000000000000000000000000000bAD0')))
      for (const route of ['activate', 'migrate-v4']) expect(await w.call(`/${route}/prepare`)).toEqual({ status: 502, code: 'BUILD_MISMATCH' })
    } finally {
      m.server.stop(true)
    }
  })

  test('the Monad operator answers a zero key: never accepted as a pin (REMOTE_PIN_UNAVAILABLE)', async () => {
    const m = monadOperator()
    // the only stand-in: the key source; the route, the signature check and the JSON answer are the server's own
    ;(m.op as unknown as { remoteKey: () => { sessionKey: Address } }).remoteKey = () => ({ sessionKey: ZERO })
    try {
      const w = await worker(m.url, (b) => offer(home(b, '0x000000000000000000000000000000000000f00d')))
      expect(await w.call('/activate/prepare')).toEqual({ status: 503, code: 'REMOTE_PIN_UNAVAILABLE' })
    } finally {
      m.server.stop(true)
    }
  })

  test('no answer: the Monad operator refuses the signature (another secret), or is down: REMOTE_PIN_UNAVAILABLE, nothing to sign', async () => {
    const wrong = monadOperator('another-secret-than-the-workers-0123456')
    try {
      const w = await worker(wrong.url, (b) => offer(home(b, '0x000000000000000000000000000000000000f00d')))
      expect(await w.call('/migrate-v4/prepare')).toEqual({ status: 503, code: 'REMOTE_PIN_UNAVAILABLE' })
    } finally {
      wrong.server.stop(true)
    }
    const gone = monadOperator()
    const url = gone.url
    gone.server.stop(true)
    const w = await worker(url, (b) => offer(home(b, '0x000000000000000000000000000000000000f00d')))
    expect(await w.call('/activate/prepare')).toEqual({ status: 503, code: 'REMOTE_PIN_UNAVAILABLE' })
  })
})
