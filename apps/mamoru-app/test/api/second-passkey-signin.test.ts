import { describe, expect, test } from 'bun:test'
import type { Address } from '@mamoru/domain'
import { recordRemoval } from '../../src/api/accounts/owner-removal.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { linkHash } from '../../src/api/auth/support-link.ts'
import { register } from './helpers.ts'
import { approval, K1, K2, K3, SHARED, world, type Key } from './second-passkey-world.ts'

// otto/mamoru#613 (spec 018 RC-08, RC-09), behind second_passkey_live: a passkey signs in when it is an owner of the home
// Safe now. Unknown, removed and wrong get one answer after the same work; a removal ends the account's sessions.

type W = ReturnType<typeof world>
const FAILED = { error: 'Sign-in failed.', code: 'AUTH_SIGNIN_FAILED' }
const AGAIN = { error: 'Mamoru could not read the account just now. Try again.', code: 'AUTH_SIGNIN_UNAVAILABLE' }

/** An account whose home has K1 and K2 as owners, both flags as given. */
async function both(o: { live?: boolean; any?: boolean; owners?: Address[] } = {}): Promise<W> {
  const w = world()
  await w.open(o.owners ?? [K2.proxy, SHARED])
  w.second()
  if (o.live !== false) w.flag('second_passkey_live')
  if (o.any) w.flag('approve_any_passkey')
  return w
}
const removeK1 = (w: W) => (w.chain[8453] = { owners: [K2.proxy], nonce: 4n })

describe('flag off: sign-in is what it was', () => {
  test('K1 signs in with no chain read, a second passkey is an unknown credential, and the cookie has the old format', async () => {
    const w = await both({ live: false })
    const k1 = await w.signIn(K1)
    expect([k1.status, Object.keys(k1.body).sort()]).toEqual([200, ['accountKey', 'address', 'passkey', 'userId']])
    expect(k1.cost.reads).toEqual([])
    expect(decodeURIComponent(k1.cookie!)).toMatch(/^__Host-mamoru_session=[0-9a-f-]{36}:\d+\.[^:]+$/)
    const k2 = await w.signIn(K2)
    expect([k2.status, k2.body, k2.cost.reads]).toEqual([401, FAILED, []])
  })

  test('a K1 the chain no longer has still signs in: nothing reads the owners', async () => {
    const w = await both({ live: false })
    removeK1(w)
    expect((await w.signIn(K1)).status).toBe(200)
  })

  test('on without migration 0055 is off: sign-in and sessions work as before', async () => {
    const w = await both()
    const raw = w.h.db.raw
    raw.exec('DROP INDEX second_passkeys_credential')
    raw.exec('ALTER TABLE accounts DROP COLUMN session_epoch')
    raw.exec('ALTER TABLE second_passkeys DROP COLUMN sign_count')
    const k1 = await w.signIn(K1)
    expect([k1.status, k1.cost.reads]).toEqual([200, []])
    expect((await w.signIn(K2)).status).toBe(401)
    expect((await w.session(k1.cookie!)).status).toBe(200)
  })
})

describe('who signs in', () => {
  test('RCS-10: K2 signs in when it is an owner of the home, whatever the other networks have', async () => {
    const w = await both()
    w.chain[1] = { owners: [SHARED], nonce: 0n }
    const k2 = await w.signIn(K2)
    expect(k2.status).toBe(200)
    expect(k2.body.accountKey).toBe(w.id.accountKey)
    expect((await w.session(k2.cookie!)).body.accountKey).toBe(w.id.accountKey)
    expect(w.h.db.raw.query('SELECT verified_at, backup_eligible, backed_up FROM second_passkeys').get()).toEqual({ verified_at: w.now().toISOString(), backup_eligible: 1, backed_up: 1 })
  })

  test('a second passkey that is not an owner of the home yet does not', async () => {
    const w = await both({ owners: [SHARED] })
    expect([(await w.signIn(K2)).status, (await w.signIn(K1)).status]).toEqual([401, 200])
  })

  test('a home not deployed yet has its creation owners', async () => {
    const w = world()
    await w.open(null)
    w.second()
    w.flag('second_passkey_live')
    expect([(await w.signIn(K1)).status, (await w.signIn(K2)).status]).toEqual([200, 401])
  })

  test("what another passkey's key signs under this credential id is refused", async () => {
    const w = await both()
    for (const [k, as] of [[K1, K2], [K2, K1], [K3, K1]] as [Key, Key][]) {
      const r = await w.signIn(k, { as: as.credentialId })
      expect([r.status, r.body, r.cookie]).toEqual([401, FAILED, null])
    }
  })

  test('RCS-13: a credential two accounts name signs in to neither', async () => {
    const w = await both()
    // K1 is the creation passkey of this account; a second account keeps it as its second passkey.
    const raw = w.h.db.raw
    raw.query(`INSERT INTO users (user_id, email, created_at) VALUES ('11111111-1111-4111-8111-111111111111', NULL, 'x')`).run()
    raw
      .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test)
        SELECT 'other', '11111111-1111-4111-8111-111111111111', chain_id, '0x5a7e000000000000000000000000000000000099', owners_json, ?, ?, ?, salt_nonce, preset, policy_version, created_at, env, is_test FROM accounts WHERE account_key = ?`)
      .run(K3.credentialId, K3.x, K3.y, w.id.accountKey)
    expect((await w.signIn(K1)).status).toBe(200)
    w.second(K1, 'other')
    const r = await w.signIn(K1)
    expect([r.status, r.body]).toEqual([401, FAILED])
    // K2, named once, is not touched by it.
    expect((await w.signIn(K2)).status).toBe(200)
    w.second(K2, 'other')
    expect((await w.signIn(K2)).status).toBe(401)
  })

  test("RCS-14: each passkey has its own counter, and one that goes back is refused for its own", async () => {
    const w = await both()
    for (const [k, n] of [[K1, 40], [K2, 3], [K1, 41], [K2, 4]] as [Key, number][]) expect((await w.signIn(k, { signCount: n })).status).toBe(200)
    for (const [k, n] of [[K2, 4], [K1, 41], [K2, 0]] as [Key, number][]) expect((await w.signIn(k, { signCount: n })).body).toEqual(FAILED)
  })

  test('a recovery that finished: its passkey signs in and is bound, the one it replaced does not; not while another owner is there', async () => {
    const w = world()
    await w.open([SHARED, K3.proxy])
    w.recovery(K3)
    w.flag('second_passkey_live')
    expect((await w.signIn(K3)).status).toBe(401)
    w.chain[8453] = { owners: [K3.proxy], nonce: 4n }
    expect((await w.signIn(K3)).status).toBe(200)
    expect(w.h.db.raw.query('SELECT bound_at FROM guardian_recovery_challenges').get()).toEqual({ bound_at: w.now().toISOString() })
    expect((await w.signIn(K1)).body).toEqual(FAILED)
  })
})

describe('RC-09: unknown, removed and wrong are one answer after one amount of work', () => {
  test('same status, body, statements and chain reads', async () => {
    const w = await both()
    removeK1(w)
    const removed = await w.signIn(K1)
    const unknown = await w.signIn(K3)
    const wrong = await w.signIn(K3, { as: K2.credentialId })
    for (const r of [removed, unknown, wrong]) {
      expect([r.status, r.body, r.cookie]).toEqual([401, FAILED, null])
      expect(r.cost).toEqual(unknown.cost)
    }
    expect(unknown.cost.reads).toEqual(['base-rpc1.test eth_call', 'base-rpc2.test eth_call'])
  })

  test('RCS-15: with one provider or none answering, everyone gets the same "try again" and nobody is counted', async () => {
    const w = await both()
    for (const down of ['base-rpc', 'base-rpc2']) {
      w.broken.clear()
      w.broken.set(down, 'down')
      const answers = [await w.signIn(K1), await w.signIn(K3), await w.signIn(K3, { as: K1.credentialId })]
      for (const r of answers) expect([r.status, r.body, r.cookie, r.cost]).toEqual([503, AGAIN, null, answers[1]!.cost])
      removeK1(w)
      const removed = await w.signIn(K1)
      expect([removed.status, removed.body, removed.cost]).toEqual([503, AGAIN, answers[1]!.cost])
      w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 3n }
    }
    expect(w.h.db.raw.query("SELECT COUNT(*) AS n FROM auth_rate WHERE key LIKE 'cred:%'").get()).toEqual({ n: 0 })
    w.broken.clear()
    expect((await w.signIn(K1)).status).toBe(200)
  })

  test('RCS-15: when the providers differ about one home, who holds its passkey gets "try again" and anyone else what an unknown credential gets', async () => {
    const w = await both()
    w.broken.set('base-rpc2', [K2.proxy])
    for (const k of [K1, K2]) {
      const r = await w.signIn(k, { signCount: 7 })
      expect([r.status, r.body, r.cookie]).toEqual([503, AGAIN, null])
    }
    // Nothing was decided, so nothing was written: the same counter signs in later.
    expect(w.h.db.raw.query('SELECT passkey_sign_count AS n FROM accounts').get()).toEqual({ n: 0 })
    const unknown = await w.signIn(K3)
    for (const as of [K1, K2]) {
      const wrong = await w.signIn(K3, { as: as.credentialId })
      expect([wrong.status, wrong.body, wrong.cost]).toEqual([401, FAILED, unknown.cost])
    }
    expect([unknown.status, unknown.body]).toEqual([401, FAILED])
    w.broken.clear()
    expect((await w.signIn(K2, { signCount: 7 })).status).toBe(200)
  })

  test('a third provider stands in for one that does not answer', async () => {
    const w = world({ providers: 3 })
    await w.open()
    w.flag('second_passkey_live')
    w.broken.set('base-rpc1', 'down')
    expect((await w.signIn(K1)).status).toBe(200)
  })
})

describe('RCS-12: removing a signer ends its sessions', () => {
  /** K2 removes K1 through the app, on Base. */
  async function removal(w: W, cookie: string) {
    const p = await w.post('/signers/remove/prepare', { owner: SHARED }, { cookie, hint: K2.credentialId })
    expect([p.status, p.body.credentialIds]).toEqual([200, [K2.credentialId]])
    return w.post('/signers/remove', { owner: SHARED, ...approval(K2, p.body) }, { cookie })
  }

  test("K1's open session and its next sign-in are refused; the device that approved keeps its session", async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const done = await removal(w, k2)
    expect([done.status, done.body.state]).toEqual([200, 'done'])
    expect(w.epoch()).toBe(1)
    expect((await w.session(k1)).status).toBe(401)
    expect((await w.session(k2)).status).toBe(401)
    expect(decodeURIComponent(done.cookie!)).toMatch(/:\d+:1\./)
    expect((await w.session(done.cookie!)).body.accountKey).toBe(w.id.accountKey)
    const again = await w.signIn(K1)
    const unknown = await w.signIn(K3)
    expect([again.status, again.body, again.cost]).toEqual([unknown.status, unknown.body, unknown.cost])
    // A new sign-in by the signer that stays opens a session at the new epoch.
    expect((await w.session((await w.signIn(K2)).cookie!)).status).toBe(200)
  })

  test('a session older than a day is not renewed once its epoch is behind', async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    w.pass(2 * 24 * 3600_000)
    expect((await w.session(k1)).setCookie).toContain('__Host-mamoru_session=')
    await removal(w, (await w.signIn(K2)).cookie!)
    const s = await w.session(k1)
    expect([s.status, s.setCookie]).toEqual([401, null])
  })

  test('open support links end with it, and the epoch goes up once however often the removal is read back', async () => {
    const w = await both({ any: true })
    const created = Math.floor(w.now().getTime() / 1000)
    const link = 'L'.repeat(43)
    w.h.db.raw.query('INSERT INTO support_signin_links (token_hash, account_key, created_at, expires_at) VALUES (?, ?, ?, ?)').run(await linkHash(link), w.id.accountKey, created, created + 1800)
    const done = await removal(w, (await w.signIn(K2)).cookie!)
    expect(w.h.db.raw.query('SELECT used_at, attempts FROM support_signin_links').get()).toEqual({ used_at: null, attempts: 5 })
    await w.guardian(done.cookie!)
    await w.guardian(done.cookie!)
    expect(w.epoch()).toBe(1)
  })

  test('two requests that settle the same removal end the sessions once', async () => {
    const w = await both({ any: true })
    await removal(w, (await w.signIn(K2)).cookie!)
    const row = w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow
    // The other request read the removal before the first one settled it.
    await recordRemoval(w.h.db, row, SHARED, [K2.proxy], w.now().toISOString())
    expect(w.epoch()).toBe(1)
  })

  test('flag off: a removal ends no session', async () => {
    const w = world()
    const wallet = '0x5a7e00000000000000000000000000000000aaaa' as Address
    await w.open([wallet, K2.proxy, SHARED])
    w.second()
    const p = await w.post('/signers/remove/prepare', { owner: wallet })
    expect(p.status).toBe(200)
    const done = await w.post('/signers/remove', { owner: wallet, ...approval(K1, p.body, null) })
    expect([done.status, done.body.state, done.cookie]).toEqual([200, 'done', null])
    expect(w.epoch()).toBe(0)
    expect((await w.session(w.id.cookie)).status).toBe(200)
  })

  test('a cookie whose epoch was edited, or is not a number, is no session', async () => {
    const w = await both()
    w.h.db.raw.query('UPDATE accounts SET session_epoch = 2').run()
    expect((await w.session(w.id.cookie)).status).toBe(401)
    const k2 = decodeURIComponent((await w.signIn(K2)).cookie!)
    expect(k2).toMatch(/:2\./)
    expect((await w.session(k2.replace(/:2\./, ':3.').replace(/=(.*)$/, (_, v: string) => `=${encodeURIComponent(v)}`))).status).toBe(401)
  })
})

describe('support links follow the same rule', () => {
  test('flag off: K1 signs in with no chain read, whatever the chain has', async () => {
    const w = await both({ live: false })
    removeK1(w)
    expect((await w.support(K1)).status).toBe(200)
    expect(w.reads).toEqual([])
  })

  test('on: only an owner of the home; a removed K1 and a wrong passkey get one answer and spend one attempt each', async () => {
    const w = await both()
    const ok = await w.support(K1)
    expect([ok.status, (await w.session(ok.cookie!)).status]).toEqual([200, 200])
    removeK1(w)
    const removed = await w.support(K1)
    const wrong = await w.support(K3, { as: K1.credentialId })
    for (const r of [removed, wrong]) expect([r.status, r.body, r.cookie]).toEqual([401, FAILED, null])
    expect(w.links()).toEqual([{ used: 1, attempts: 0 }, { used: 0, attempts: 1 }, { used: 0, attempts: 1 }])
  })

  test('owners that cannot be read: "try again", and the link keeps its attempts', async () => {
    const w = await both()
    w.broken.set('base-rpc', 'down')
    const down = await w.support(K1)
    expect([down.status, down.body]).toEqual([503, AGAIN])
    w.broken.clear()
    w.broken.set('base-rpc2', [K2.proxy])
    expect((await w.support(K1, { link: down.link })).body).toEqual(AGAIN)
    expect((await w.support(K3, { as: K1.credentialId, link: down.link })).body).toEqual(FAILED)
    w.broken.clear()
    expect((await w.support(K1, { link: down.link })).status).toBe(200)
    expect(w.links()).toEqual([{ used: 1, attempts: 1 }])
  })
})

describe('a removal whose answer was lost', () => {
  test('is settled by the next read of the status: sessions end then', async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const p = await w.post('/signers/remove/prepare', { owner: SHARED }, { cookie: k2, hint: K2.credentialId })
    expect(p.status).toBe(200)
    // It ran on chain; the app never heard.
    w.chain[8453] = { owners: [K2.proxy], nonce: 4n }
    expect((await w.session(k1)).status).toBe(200)
    expect((await w.guardian(k2)).status).toBe(200)
    expect(w.epoch()).toBe(1)
    expect([(await w.session(k1)).status, (await w.session(k2)).status]).toEqual([401, 401])
  })
})

describe('a credential that is a second passkey is no other account\'s', () => {
  test('on: a sign-up with it is refused; off: as before', async () => {
    for (const live of [true, false]) {
      const w = await both({ live })
      const res = await register(w.h, { credentialId: K2.credentialId, x: K2.x, y: K2.y })
      expect(res.status < 300).toBe(!live)
    }
  })
})
