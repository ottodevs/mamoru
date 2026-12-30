// otto/mamoru#211: the Move to Base and ETH conversion routes reach BridgeOut. Before this, ROUTE did not list them,
// so the Worker's forwards for bridge-out (#133) always got the generic 404 and the app never offered a move.
import { describe, expect, test } from 'bun:test'
import type { AccountContext } from '@mamoru/domain'
import type { BridgeOut } from '../src/bridge-out.ts'
import type { Operator } from '../src/operator.ts'
import { operatorSignature, startServer } from '../src/server.ts'

const SECRET = 'test-operator-secret'
const CTX = { accountKey: 'acc-1', chainId: 8453, address: '0x1111111111111111111111111111111111111111', owners: ['0x2222222222222222222222222222222222222222'], passkey: { credentialId: 'cred', x: '0x1', y: '0x2' } } as unknown as AccountContext
const header = Buffer.from(JSON.stringify(CTX)).toString('base64url')

const calls: string[] = []
const bridge = {
  status: async () => (calls.push('status'), { route: null, enabled: true, convert: null }),
  prepare: async () => (calls.push('prepare'), { prepareId: 'p' }),
  submit: async () => (calls.push('submit'), { route: null, enabled: true }),
  prepareConvert: async () => (calls.push('prepareConvert'), { prepareId: 'c' }),
  submitConvert: async () => (calls.push('submitConvert'), { route: null, enabled: true }),
  prepareSibling: async () => (calls.push('prepareSibling'), { prepareId: 's' }),
  submitSibling: async () => (calls.push('submitSibling'), { state: 'done' }),
  siblingView: () => (calls.push('siblingView'), { state: 'none' }),
} as unknown as BridgeOut

async function call(base: string, method: string, path: string, body = '') {
  const ts = Math.floor(Date.now() / 1000).toString()
  const sig = operatorSignature(SECRET, method, path, header, body, ts)
  return fetch(`${base}${path}`, { method, headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, 'content-type': 'application/json' }, ...(method === 'POST' ? { body } : {}) })
}

describe('bridge-out and eth-convert routes (#133, #211)', () => {
  for (const withBridge of [true, false]) {
    test(withBridge ? 'each route reaches BridgeOut' : 'without an Ethereum RPC every route is BRIDGE_OFF, not the generic 404', async () => {
      const server = startServer({} as Operator, { secret: SECRET, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({ cumulative: {}, cuEstimateTotal: 0, last48h: [] }) } as never, gitSha: 'abc', bootedAt: Date.now(), bridgeOut: withBridge ? bridge : null })
      const base = `http://127.0.0.1:${server.port}`
      calls.length = 0
      try {
        const res = [
          await call(base, 'GET', '/api/accounts/acc-1/bridge-out'),
          await call(base, 'POST', '/api/accounts/acc-1/bridge-out/prepare'),
          await call(base, 'POST', '/api/accounts/acc-1/bridge-out', '{"prepareId":"p"}'),
          await call(base, 'POST', '/api/accounts/acc-1/eth-convert/prepare'),
          await call(base, 'POST', '/api/accounts/acc-1/eth-convert', '{"prepareId":"c"}'),
          // otto/mamoru#309 (b)
          await call(base, 'POST', '/api/accounts/acc-1/ethereum-sibling/prepare'),
          await call(base, 'POST', '/api/accounts/acc-1/ethereum-sibling', '{"prepareId":"s"}'),
          await call(base, 'GET', '/api/accounts/acc-1/ethereum-sibling'),
        ]
        if (withBridge) {
          expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200, 200, 200])
          expect(calls).toEqual(['status', 'prepare', 'submit', 'prepareConvert', 'submitConvert', 'prepareSibling', 'submitSibling', 'siblingView'])
        } else {
          for (const r of res) expect(((await r.json()) as { code?: string }).code).toBe('BRIDGE_OFF')
        }
      } finally {
        server.stop(true)
      }
    })
  }
})

// otto/mamoru#251: the Base operator reaches the Monad operator's remote-key and provision routes (remote-peer.ts), signed
// like the Worker's requests.
describe('remote-key and provision routes (#251)', () => {
  test('both reach the operator with the context of the request', async () => {
    const seen: string[] = []
    const bodies: unknown[] = []
    const op = {
      remoteKey: (c: AccountContext) => (seen.push(`key:${c.accountKey}`), { sessionKey: '0x00000000000000000000000000000000000000aa' }),
      provision: async (c: AccountContext, body: unknown) => (seen.push(`provision:${c.accountKey}`), bodies.push(body), { state: 'active', address: c.address }),
      prepareRemoteGuardianHere: async (_c: AccountContext, body: unknown) => (bodies.push(body), { step: 'none' }),
    } as unknown as Operator
    const server = startServer(op, { secret: SECRET, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({ cumulative: {}, cuEstimateTotal: 0, last48h: [] }) } as never, gitSha: 'abc', bootedAt: Date.now(), bridgeOut: null })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const key = await call(base, 'POST', '/api/accounts/acc-1/remote-key', '{}')
      expect(key.status).toBe(200)
      expect(await key.json()).toEqual({ sessionKey: '0x00000000000000000000000000000000000000aa' })
      const prov = await call(base, 'POST', '/api/accounts/acc-1/provision', '{}')
      expect(prov.status).toBe(200)
      expect(await prov.json()).toEqual({ state: 'active', address: CTX.address })
      expect(seen).toEqual(['key:acc-1', 'provision:acc-1'])
      // otto/mamoru#613: with what the home holds, as the home's operator says it.
      const named = { home: [CTX.address] }
      for (const route of ['provision', 'remote-guardian/prepare']) await call(base, 'POST', `/api/accounts/acc-1/${route}`, JSON.stringify(named))
      expect(bodies).toEqual([{}, named, named])
      seen.pop()
      // Unsigned: refused before the operator is reached.
      const bad = await fetch(`${base}/api/accounts/acc-1/provision`, { method: 'POST', headers: { 'x-mamoru-account': header, 'x-mamoru-ts': '1', 'x-mamoru-sig': 'nope' }, body: '{}' })
      expect(bad.status).toBeGreaterThanOrEqual(400)
      expect(seen).toHaveLength(2)
    } finally {
      server.stop(true)
    }
  })
})
