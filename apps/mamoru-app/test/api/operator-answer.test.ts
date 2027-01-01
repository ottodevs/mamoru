import { expect, spyOn, test } from 'bun:test'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { createApp } from '../../src/api/app.ts'
import { challenge, file, NEW, newAssertion, owner, world as recovery } from './recovery-world.ts'
import { K2, SHARED, world } from './second-passkey-world.ts'

// otto/mamoru#670: what an operator prepared is checked on a 200, and the page takes every 2xx. So any other answer under 400 stops where
// it enters the Worker, for every route there is: one that is new has to have its line here.

type W = ReturnType<typeof world>
const wallet = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const other = privateKeyToAccount('0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e').address as Address

/** What the key of `address` signs to be a signer, or the recovery file, of the account. */
const proved = async (w: W, path: string, kind: string) => {
  const c = (await w.post(`${path}/challenge`, { address: wallet.address, kind })).body as { nonce: string; message: string }
  return { nonce: c.nonce, proof: { kind, address: wallet.address, message: c.message, signature: await wallet.signMessage({ message: c.message }) } }
}
/** For each prepare, what has to be so for the operator to be asked, and the body that asks. None: nothing, with an empty one. */
const PREPARES: Record<string, ((w: W) => unknown) | null> = {
  '/activate/prepare': null,
  '/transfer/prepare': null,
  '/stop/prepare': null,
  '/renew/prepare': null,
  '/bridge-out/prepare': null,
  '/eth-convert/prepare': null,
  '/migrate-v4/prepare': null,
  '/ethereum-sibling/prepare': null,
  '/return-home/prepare': null,
  '/monad-sell/prepare': null,
  '/strategy-move/prepare': (w) => {
    w.flag('strategies')
    w.enabled([])
    return { policyId: 'conservador-live-v9' }
  },
  '/backup-owner/prepare': (w) => proved(w, '/backup-owner', 'wallet'),
  '/backup-owner/follow': (w) => {
    w.monad([SHARED])
    return { chainId: 143 }
  },
  '/signers/remove/prepare': () => ({ owner: K2.proxy }),
  '/guardian/prepare': (w) => proved(w, '/guardian', 'recovery-file'),
  '/guardian/safe/prepare': () => ({ address: other }),
  '/guardian/remote/prepare': null,
  '/guardian/cancel/prepare': () => ({}),
  '/guardian/close/prepare': (w) => ({ module: '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2', safe: w.address }),
  '/guardian/remove/prepare': (w) => {
    w.guardians.push(`0x5a7e${'f1'.repeat(18)}`)
    return { guardian: `0x5a7e${'f1'.repeat(18)}` }
  },
}
/** What would be signed if it were passed on. */
const PASSED = { prepareId: 'passed-on', safeTxHash: `0x${'ab'.repeat(32)}` }
const STATUSES = [201, 202, 204]

test('every prepare there is has its line here', () => {
  const routes = createApp().routes.filter((r) => r.method === 'POST' && /\/(prepare|follow)$/.test(r.path)).map((r) => r.path.replace('/api/accounts/:accountKey', ''))
  expect([...new Set(routes)].sort()).toEqual([...Object.keys(PREPARES), '/api/recovery/prepare'].sort())
})

for (const [path, set] of Object.entries(PREPARES)) {
  test(`${path}: a 2xx of the operator that is not a 200 is not passed on`, async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const status of STATUSES) {
        const w = world()
        await w.open([K2.proxy, SHARED])
        w.second()
        for (const f of ['guardian_recovery', 'recovery_alert_banner', 'second_passkey_live', 'approve_any_passkey']) w.flag(f)
        const body = (await set?.(w)) ?? {}
        const asked: string[] = []
        w.answer((c) => (c.path.endsWith('/prepare') ? (asked.push(c.path), { status, body: PASSED }) : c.path === '/funding' ? { status: 200, body: { approval: { policyId: 'conservador-live-v8' } } } : null))
        const r = await w.post(path, body)
        // One with no code of an operator's: a page that had sent something waits for it instead of taking it as refused.
        expect([status, r.status, r.body.code, asked.length, r.text.includes('passed-on')]).toEqual([status, 502, undefined, 1, false])
      }
      expect(log.mock.calls.filter(([l]) => /^\[alert\] an operator answered 20[124] to POST /.test(String(l)))).toHaveLength(STATUSES.length)
    } finally {
      log.mockRestore()
    }
  })
}

test('/api/recovery/prepare: a 2xx of the operator that is not a 200 is not passed on', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    for (const status of STATUSES) {
      const w = await recovery()
      const c = await challenge(w)
      const message = recoveryRequestMessage({ domain: c.domain, account: c.account, guardian: file.address, newOwner: owner, chainIds: c.chainIds, waitSeconds: c.waitSeconds, nonce: c.nonce, issuedAt: c.issuedAt })
      w.answers.prepare = () => ({ status, body: PASSED })
      const r = await w.post('/prepare', { account: c.account, nonce: c.nonce, guardian: file.address, newPasskey: { ...NEW, assertion: await newAssertion(c.nonce) }, proof: { message, signature: await file.signMessage({ message }) } })
      const text = await r.text()
      expect([status, r.status, (JSON.parse(text) as { code?: string }).code, w.seen.filter((s) => s.path.endsWith('/prepare')).length, text.includes('passed-on')]).toEqual([status, 502, undefined, 1, false])
    }
  } finally {
    log.mockRestore()
  }
})
