import { describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { recoveryHash } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { harness, ORIGIN, PASSKEY_A, PASSKEY_B, register } from './helpers.ts'

// otto/mamoru#497: the Worker side of a recovery with the recovery file. No session: an account in scope of the /ops flag
// guardian_recovery is named by its address; a nonce is single use and bound to it; the file's signed request text is
// checked before the operator is asked; the operator's prepare is rebuilt and passed on only when it is the request for
// this Safe, this file and this passkey; a started recovery is recorded with the new passkey's credential.

const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const NEW = { credentialId: 'bmV3LXBhc3NrZXktb24tbmV3LWRldmljZQ', x: PASSKEY_B.x, y: PASSKEY_B.y }
const owner = recoveryPasskeyOwner(BigInt(NEW.x), BigInt(NEW.y)).address

type Answer = (safe: Address, body: Record<string, unknown>) => { status: number; body: unknown }
const honestPrepare: Answer = (safe, body) => ({
  status: 200,
  body: { prepareId: 'ab'.repeat(16), chainId: 8453, safe, guardian: body.guardian, newOwner: owner, newPasskey: body.newPasskey, recoveryNonce: '0', recoveryHash: recoveryHash({ chainId: 8453, safe, newOwners: [owner], nonce: 0n }), expiresAt: 'x' },
})
const honestRequest: Answer = (safe) => ({ status: 200, body: { state: 'requested', chainId: 8453, safe, newOwner: owner, executeAfter: '1765447200', txHash: `0x${'cd'.repeat(32)}` } })

async function world(opts: { flag?: 'scoped' | 'everyone' | 'off'; guardian?: Address | null } = {}) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const answers = { prepare: honestPrepare, request: honestRequest }
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const path = url.slice(url.indexOf('/api/accounts/'))
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    seen.push({ path, body })
    const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    const a = (path.endsWith('/guardian-recovery/prepare') ? answers.prepare : answers.request)(ctx.address, body)
    return Response.json(a.body, { status: a.status })
  }
  const at = { t: Date.parse('2026-12-04T10:00:00Z') }
  const h = harness(() => new Date(at.t), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET }, operatorFetch })
  const res = await register(h, PASSKEY_A)
  const acc = (await res.json()) as { accountKey: string; address: Address }
  const guardian = opts.guardian === undefined ? file.address : opts.guardian
  if (guardian) h.db.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(guardian, acc.accountKey)
  const flag = opts.flag ?? 'scoped'
  if (flag !== 'off') h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('guardian_recovery', 1, 'ot', 'test', '2026-12-04T00:00:00Z', ?)`).run(flag === 'everyone' ? '*' : acc.address.toLowerCase())
  // No cookie anywhere below: whoever recovers has no session.
  const post = (path: string, body: unknown, ip = '203.0.113.7') => h.app.request(`${ORIGIN}/api/recovery${path}`, { method: 'POST', body: JSON.stringify(body), headers: { origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': ip } }, h.env)
  return { h, seen, at, answers, acc, post }
}

type Challenge = { account: Address; chainIds: number[]; domain: string; nonce: string; issuedAt: string }
async function challenge(w: Awaited<ReturnType<typeof world>>): Promise<Challenge> {
  const res = await w.post('/challenge', { account: w.acc.address })
  expect(res.status).toBe(200)
  return (await res.json()) as Challenge
}
async function prepareBody(c: Challenge, signer = file, over: Partial<{ newOwner: Address; domain: string }> = {}) {
  const message = recoveryRequestMessage({ domain: over.domain ?? c.domain, account: c.account, guardian: file.address, newOwner: over.newOwner ?? owner, chainIds: c.chainIds, nonce: c.nonce, issuedAt: c.issuedAt })
  return { account: c.account, nonce: c.nonce, guardian: file.address, newPasskey: NEW, proof: { message, signature: await signer.signMessage({ message }) } }
}

describe('recovery with the recovery file, Worker side (#497)', () => {
  test('flag off, or an unknown account: the same 404, nothing issued', async () => {
    const w = await world({ flag: 'off' })
    const res = await w.post('/challenge', { account: w.acc.address })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { code: string }).code).toBe('RECOVERY_NOT_OFFERED')
    const w2 = await world()
    const other = await w2.post('/challenge', { account: stranger.address })
    expect(other.status).toBe(404)
    expect(((await other.json()) as { code: string }).code).toBe('RECOVERY_NOT_OFFERED')
  })

  test('challenge -> prepare -> request, without a session; recorded with the new passkey', async () => {
    const w = await world()
    const c = await challenge(w)
    expect(c).toMatchObject({ account: getAddress(w.acc.address), chainIds: [8453], domain: 'app.mamoru.lol' })
    expect(c.nonce).toHaveLength(43)
    const prep = await w.post('/prepare', await prepareBody(c))
    expect(prep.status).toBe(200)
    const t = (await prep.json()) as { prepareId: string; recoveryHash: Hex }
    expect(t.recoveryHash).toBe(recoveryHash({ chainId: 8453, safe: getAddress(w.acc.address), newOwners: [owner], nonce: 0n }))
    expect(w.seen[0]!.path).toBe(`/api/accounts/${w.acc.accountKey}/guardian-recovery/prepare`)
    expect(w.seen[0]!.body).toMatchObject({ guardian: file.address, newPasskey: { x: NEW.x, y: NEW.y }, nonce: c.nonce, issuedAt: c.issuedAt, domain: 'app.mamoru.lol' })
    const sig = `0x${'11'.repeat(65)}` as Hex
    const req = await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: t.prepareId, signature: sig })
    expect(req.status).toBe(200)
    expect(w.seen[1]!.body).toEqual({ prepareId: t.prepareId, signature: sig })
    const row = w.h.db.raw.query('SELECT * FROM guardian_recoveries').get() as Record<string, unknown>
    expect(row).toMatchObject({ account_key: w.acc.accountKey, chain_id: 8453, guardian: file.address, new_owner: owner, credential_id: NEW.credentialId, execute_after: 1765447200 })
  })

  test('the nonce is single use and bound to the account; an old one is refused', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    const again = await w.post('/prepare', await prepareBody(c))
    expect(again.status).toBe(404)
    const c2 = await challenge(w)
    w.at.t += 11 * 60_000
    const late = await w.post('/prepare', await prepareBody(c2))
    expect(late.status).toBe(410)
    expect(w.seen).toHaveLength(1)
  })

  test('refused before the operator is asked: another signer, another site, another file than the account names', async () => {
    const w = await world()
    for (const [body, code] of [
      [await prepareBody(await challenge(w), stranger), 'RECOVERY_PROOF_REFUSED'],
      [await prepareBody(await challenge(w), file, { domain: 'beta.mamoru.lol' }), 'RECOVERY_PROOF_REFUSED'],
      [await prepareBody(await challenge(w), file, { newOwner: stranger.address }), 'RECOVERY_PROOF_REFUSED'],
    ] as const) {
      const res = await w.post('/prepare', body)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { code: string }).code).toBe(code)
    }
    const c = await challenge(w)
    const otherFile = { ...(await prepareBody(c)), guardian: stranger.address }
    expect((await w.post('/prepare', otherFile)).status).toBe(400)
    expect(w.seen).toHaveLength(0)
  })

  test('an operator prepare that is not this request is refused (502); a request answer for another owner is not recorded', async () => {
    const w = await world()
    w.answers.prepare = (safe, body) => {
      const a = honestPrepare(safe, body)
      return { ...a, body: { ...(a.body as object), recoveryHash: recoveryHash({ chainId: 8453, safe, newOwners: [stranger.address], nonce: 0n }) } }
    }
    const bad = await w.post('/prepare', await prepareBody(await challenge(w)))
    expect(bad.status).toBe(502)
    expect(((await bad.json()) as { code: string }).code).toBe('BUILD_MISMATCH')
    w.answers.prepare = honestPrepare
    w.answers.request = (safe) => ({ status: 200, body: { ...(honestRequest(safe, {}).body as object), newOwner: stranger.address } })
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(200)
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM guardian_recoveries').get()).toEqual({ n: 0 })
    // A request with a nonce no prepare spent is refused before the operator.
    const fresh = await challenge(w)
    expect((await w.post('/request', { account: fresh.account, nonce: fresh.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(404)
  })

  test('scoped to one account: another registered account out of scope gets the 404', async () => {
    const w = await world()
    const res = await register(w.h, PASSKEY_B)
    const other = (await res.json()) as { address: Address }
    const r = await w.post('/challenge', { account: other.address })
    expect(r.status).toBe(404)
    expect((await w.post('/challenge', { account: w.acc.address })).status).toBe(200)
  })

  test('the request must name the prepare its nonce answered; no answer from the operator is not "nothing was sent"', async () => {
    const w = await world()
    const c = await challenge(w)
    expect((await w.post('/prepare', await prepareBody(c))).status).toBe(200)
    expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'cd'.repeat(16), signature: '0x00' })).status).toBe(404)
    w.answers.request = () => {
      throw new Error('timeout')
    }
    const lost = await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })
    expect(lost.status).toBe(504)
    expect(((await lost.json()) as { code: string }).code).toBe('RECOVERY_UNKNOWN')
    // A gateway that gave up (502/504/52x) is the same unknown, never passed on as a refusal.
    for (const status of [524, 500]) {
      w.answers.request = () => ({ status, body: { error: 'timeout' } })
      expect((await w.post('/request', { account: c.account, nonce: c.nonce, prepareId: 'ab'.repeat(16), signature: '0x00' })).status).toBe(504)
    }
    // The new passkey is still on the spent challenge for the sign-in after the recovery.
    expect(w.h.db.raw.query('SELECT credential_id, new_owner FROM guardian_recovery_challenges WHERE nonce = ?').get(c.nonce)).toEqual({ credential_id: NEW.credentialId, new_owner: owner })
  })

  test('bounded per IP bucket, never per account (a stranger cannot lock the owner out)', async () => {
    const w = await world({ flag: 'everyone', guardian: null })
    for (let i = 0; i < 8; i++) expect((await w.post('/challenge', { account: w.acc.address }, '192.0.2.1')).status).toBe(200)
    expect((await w.post('/challenge', { account: w.acc.address }, '192.0.2.200')).status).toBe(200)
    const w2 = await world({ flag: 'everyone' })
    let last = 0
    for (let i = 0; i < 21; i++) last = (await w2.post('/challenge', { account: stranger.address }, '198.51.100.9')).status
    expect(last).toBe(429)
  })
})
