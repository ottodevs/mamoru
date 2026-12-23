import { describe, expect, test } from 'bun:test'
import { zeroAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { accountSecurity, type SecurityStatus } from '@mamoru/account/security'
import { approval, K1, K2, K3, SHARED, world } from './second-passkey-world.ts'

// otto/mamoru#613 (spec 018 RC-02, RC-05, RC-07, RC-08), behind second_passkey_live and approve_any_passkey: an approval
// names its credential, the Worker turns it into that passkey's key, and a prompt asks only for the ones that can approve.

type W = ReturnType<typeof world>
const TO = '0x5a7e00000000000000000000000000000000bbbb'
const REFUSED = { error: 'This passkey cannot approve for your account. Nothing was sent. Approve with another one.', code: 'SIGNER_NOT_OWNER' }
const key = (k: typeof K2) => ({ x: k.x, y: k.y })

async function both(o: { live?: boolean; any?: boolean; owners?: Address[] } = {}): Promise<W> {
  const w = world()
  await w.open(o.owners ?? [K2.proxy, SHARED])
  w.second()
  if (o.live) w.flag('second_passkey_live')
  if (o.any) w.flag('approve_any_passkey')
  return w
}
const transfer = (w: W, hint?: string) => w.post('/transfer/prepare', { to: TO, amountUsdc: '1' }, { hint })
const txOf = (r: { body: Record<string, unknown> }) => r.body.ownerTx as { prepareId: string; safeTxHash: string; credentialIds?: string[] }
const posts = (w: W) => w.calls.filter((c) => c.path !== '/guardian')

describe('flags off: owner requests are what they were', () => {
  for (const [name, o] of [['both off', {}], ['approve_any_passkey alone', { any: true }]] as const)
    test(`${name}: one operator call per prepare, no credentials in the answer, no approver in the context, no chain read, the hint ignored`, async () => {
      const w = await both(o)
      const p = await transfer(w, K2.credentialId)
      expect([p.status, Object.keys(txOf(p)).sort()]).toEqual([200, ['chainId', 'expiresAt', 'prepareId', 'safe', 'safeTxHash', 'summary']])
      const c = await w.post('/guardian/cancel/prepare', {}, { hint: K2.credentialId })
      expect([c.status, 'credentialIds' in c.body]).toEqual([200, false])
      const sent = await w.post('/transfer', approval(K1, txOf(p), null))
      expect([sent.status, sent.body.by]).toEqual([200, SHARED])
      expect(posts(w).map((x) => [x.path, 'approver' in x.ctx])).toEqual([['/transfer/prepare', false], ['/guardian/cancel/prepare', false], ['/transfer', false]])
      expect(w.reads).toEqual([])
    })

  test("a body that names K2's credential is passed on as it came, for the operator to refuse", async () => {
    const w = await both()
    const p = await transfer(w)
    const r = await w.post('/transfer', approval(K2, txOf(p)))
    expect([r.status, r.body.code]).toEqual([400, 'BAD_SIGNATURE'])
    expect('approver' in posts(w).at(-1)!.ctx).toBe(false)
  })

  test('the status counts and names no second passkey, and a second passkey record can still be replaced', async () => {
    const w = await both()
    const st = (await w.guardian()).body
    expect(st).not.toHaveProperty('passkeysOn')
    expect(st.unusableOwners).toEqual([K2.proxy.toLowerCase()])
    expect(w.reads).toEqual([])
    expect((await w.post('/second-passkey', { credentialId: 'A'.repeat(22), ...key(K2) })).status).toBe(200)
  })
})

describe('RC-02: an approval names its credential', () => {
  test('K2 prepares and approves: the operator gets its key, never an address, and K1 still approves', async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w, K2.credentialId)
    expect(txOf(p).credentialIds).toEqual([K2.credentialId, K1.credentialId])
    const sent = await w.post('/transfer', approval(K2, txOf(p)))
    expect([sent.status, sent.body.by]).toEqual([200, K2.proxy])
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([key(K2), key(K2)])
    const q = await transfer(w, K1.credentialId)
    expect(txOf(q).credentialIds).toEqual([K1.credentialId, K2.credentialId])
    expect((await w.post('/transfer', approval(K1, txOf(q)))).body.by).toBe(SHARED)
    expect(posts(w).slice(2).map((x) => 'approver' in x.ctx)).toEqual([false, false])
  })

  test("RCS-07: an assertion by K1 presented as K2's is refused", async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w, K2.credentialId)
    const r = await w.post('/transfer', approval(K1, txOf(p), K2.credentialId))
    expect([r.status, r.body.code]).toEqual([400, 'BAD_SIGNATURE'])
    expect(posts(w).at(-1)!.ctx.approver).toEqual(key(K2))
  })

  test('RCS-08: an older app names none: K1 approves as before', async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w)
    const sent = await w.post('/transfer', approval(K1, txOf(p), null))
    expect([sent.status, sent.body.by]).toEqual([200, SHARED])
    expect(posts(w).every((x) => !('approver' in x.ctx))).toBe(true)
  })

  test('a credential that is not of the account never reaches the operator, on any owner route', async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w)
    const before = w.calls.length
    for (const path of ['/transfer', '/activate', '/stop', '/bridge-out', '/guardian/cancel'])
      for (const id of [K3.credentialId, '', 7, null, { a: 1 }]) {
        const r = await w.post(path, { ...approval(K3, txOf(p)), credentialId: id })
        // null reads as none named: the operator then refuses K3's signature.
        if (id === null) expect(r.status).toBe(400)
        else expect([path, r.status, r.body]).toEqual([path, 409, REFUSED])
      }
    expect(w.calls.length - before).toBe(5)
  })

  test("another account's passkey is refused the same", async () => {
    const w = await both({ live: true, any: true })
    const raw = w.h.db.raw
    raw.query(`INSERT INTO users (user_id, email, created_at) VALUES ('11111111-1111-4111-8111-111111111111', NULL, 'x')`).run()
    raw
      .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test)
        SELECT 'other', '11111111-1111-4111-8111-111111111111', chain_id, '0x5a7e000000000000000000000000000000000099', owners_json, ?, ?, ?, salt_nonce, preset, policy_version, created_at, env, is_test FROM accounts WHERE account_key = ?`)
      .run(K3.credentialId, K3.x, K3.y, w.id.accountKey)
    const p = await transfer(w)
    expect((await w.post('/transfer', approval(K3, txOf(p)))).body).toEqual(REFUSED)
  })
})

describe('the two flags', () => {
  test('second_passkey_live alone: K2 cancels a recovery and approves nothing else', async () => {
    const w = await both({ live: true })
    const c = await w.post('/guardian/cancel/prepare', {}, { hint: K2.credentialId })
    expect([c.status, c.body.credentialIds]).toEqual([200, [K2.credentialId, K1.credentialId]])
    await w.post('/guardian/cancel', approval(K2, c.body))
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([key(K2), key(K2)])
    const p = await transfer(w, K2.credentialId)
    expect(txOf(p).credentialIds).toEqual([K1.credentialId])
    expect((await w.post('/transfer', approval(K2, txOf(p)))).body).toEqual(REFUSED)
  })

  test('approve_any_passkey for a list: the account in it, by key or by address, and no other', async () => {
    for (const [list, n] of [[(w: W) => w.id.accountKey, 2], [(w: W) => w.address, 2], [() => 'someone-else', 1]] as const) {
      const w = await both({ live: true })
      w.flag('approve_any_passkey', true, list(w).toLowerCase())
      expect(txOf(await transfer(w, K1.credentialId)).credentialIds).toHaveLength(n)
    }
  })
})

describe('RC-07: the prompt asks only for passkeys that can approve on that Safe', () => {
  test('K1 removed: a prepare from an old device finds K2, and names K2 alone', async () => {
    const w = await both({ live: true, any: true, owners: [K2.proxy] })
    const p = await transfer(w, K1.credentialId)
    expect([p.status, txOf(p).credentialIds]).toEqual([200, [K2.credentialId]])
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([undefined, key(K2)])
  })

  test('no passkey approves there: the refusal is the first one, after asking for each', async () => {
    const w = await both({ live: true, any: true, owners: [zeroAddress] })
    const p = await transfer(w, K2.credentialId)
    expect([p.status, p.body.code, posts(w).length]).toEqual([409, 'SIGNER_NOT_OWNER', 2])
  })

  test('any other refusal is the answer at once', async () => {
    const w = await both({ live: true, any: true })
    w.answer(() => ({ status: 409, body: { error: 'x', code: 'STOPPED' } }))
    expect([(await transfer(w)).body.code, posts(w).length]).toEqual(['STOPPED', 1])
  })

  test('owners that cannot be read, or a factory that is not there: only the passkey the operator accepted', async () => {
    const w = await both({ live: true, any: true })
    w.broken.set('base-rpc', 'down')
    expect(txOf(await transfer(w, K1.credentialId)).credentialIds).toEqual([K1.credentialId])
    w.broken.clear()
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 3n, factory: false }
    expect(txOf(await transfer(w, K1.credentialId)).credentialIds).toEqual([K1.credentialId])
  })

  test('per network: the Safe on Monad names who can approve on Monad', async () => {
    const w = await both({ live: true, any: true })
    w.monad([SHARED])
    const p = await w.post('/transfer/prepare', { to: TO, amountUsdc: '1' }, { hint: K2.credentialId, key: `${w.id.accountKey}@143` })
    // The operator there refused K2 and took K1; the read of the Monad Safe adds nobody.
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([key(K2), undefined])
    expect([p.status, txOf(p).credentialIds]).toEqual([200, [K1.credentialId]])
  })
})

describe('RC-08: when a second passkey counts', () => {
  const security = (st: Record<string, unknown>) => {
    const s = accountSecurity(st as unknown as SecurityStatus, false)
    if (!s.known) throw new Error('unknown')
    return s
  }

  test('RCS-10: on Base and not on Ethereum it does not count, and the status says where it is missing; on both it does', async () => {
    const w = await both({ live: true, any: true })
    w.chain[1] = { owners: [SHARED], nonce: 0n }
    const st = (await w.guardian()).body as Record<string, unknown> & { passkeysOn: { chainId: number; passkeys: { owner: string; credentialId: string }[] }[] }
    expect(st.passkeysOn.map((s) => [s.chainId, s.passkeys.map((p) => p.credentialId)])).toEqual([[8453, [K1.credentialId, K2.credentialId]], [1, [K1.credentialId]]])
    expect(st.unusableOwners).toEqual([K2.proxy.toLowerCase()])
    expect([security(st).secondSigner, security(st).partial]).toEqual([false, [{ owner: K2.proxy.toLowerCase(), missing: [1] }]])
    w.chain[1] = { owners: [K2.proxy, SHARED], nonce: 1n }
    const now = (await w.guardian()).body
    expect(now.unusableOwners).toEqual([])
    expect([security(now).secondSigner, security(now).partial]).toEqual([true, undefined])
  })

  test('with no Safe on Ethereum, Base is enough; a Monad Safe without it is not', async () => {
    const w = await both({ live: true, any: true })
    expect((await w.guardian()).body.unusableOwners).toEqual([])
    w.monad([SHARED])
    expect((await w.guardian()).body.unusableOwners).toEqual([K2.proxy.toLowerCase()])
  })

  test('not counted on a guess: a network that cannot be read, or either flag off', async () => {
    const w = await both({ live: true, any: true })
    w.broken.set('eth-rpc', 'down')
    expect((await w.guardian()).body.unusableOwners).toEqual([K2.proxy.toLowerCase()])
    w.broken.clear()
    w.flag('approve_any_passkey', false)
    expect((await w.guardian()).body.unusableOwners).toEqual([K2.proxy.toLowerCase()])
  })
})

describe('recording a second passkey once it signs in', () => {
  test('its id is never replaced, and one named anywhere else is refused with the answer of a passkey that is no signer', async () => {
    const w = await both({ live: true })
    expect((await w.post('/second-passkey', { credentialId: K2.credentialId, ...key(K2) })).status).toBe(200)
    expect((await w.post('/second-passkey', { credentialId: 'A'.repeat(22), ...key(K2) })).status).toBe(409)
    w.h.db.raw.query('DELETE FROM second_passkeys').run()
    const taken = await w.post('/second-passkey', { credentialId: K1.credentialId, ...key(K2) })
    const stranger = await w.post('/second-passkey', { credentialId: K3.credentialId, ...key(K3) })
    expect([taken.status, taken.body]).toEqual([409, stranger.body])
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM second_passkeys').get()).toEqual({ n: 0 })
  })
})

describe('removing the passkey the account was created with', () => {
  test('K2 removes K1 on Base; K1 cannot remove itself; flag off nobody can', async () => {
    const w = await both({ live: true, any: true })
    expect((await w.post('/signers/remove/prepare', { owner: SHARED }, { hint: K1.credentialId })).body.code).toBe('SIGNER_REMOVE_SELF')
    expect((await w.post('/signers/remove/prepare', { owner: K2.proxy }, { hint: K2.credentialId })).body.code).toBe('SIGNER_REMOVE_SELF')
    const p = await w.post('/signers/remove/prepare', { owner: SHARED }, { hint: K2.credentialId })
    expect([p.status, p.body.credentialIds]).toEqual([200, [K2.credentialId]])
    const off = await both()
    expect((await off.post('/signers/remove/prepare', { owner: SHARED }, { hint: K2.credentialId })).body.code).toBe('SIGNER_REMOVE_SELF')
  })

  test('its approval names a credential of the account, or nothing is sent', async () => {
    const w = await both({ live: true, any: true })
    const p = await w.post('/signers/remove/prepare', { owner: SHARED }, { hint: K2.credentialId })
    const n = w.calls.length
    expect((await w.post('/signers/remove', { owner: SHARED, ...approval(K3, p.body) })).body).toEqual(REFUSED)
    expect(w.calls.length).toBe(n)
    expect(w.epoch()).toBe(0)
  })
})
