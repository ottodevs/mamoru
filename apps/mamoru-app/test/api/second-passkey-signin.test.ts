import { describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { zeroAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { recordRemoval, settleRemoval } from '../../src/api/accounts/owner-removal.ts'
import { ownerRpcUrls } from '../../src/api/accounts/safe-owners.ts'
import { heldOf, renewalEpoch, sessionsUnder } from '../../src/api/accounts/session-owners.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { linkHash } from '../../src/api/auth/support-link.ts'
import { bindRecovered, credentialFree, nameNewPasskey } from '../../src/api/recovery/binding.ts'
import { register } from './helpers.ts'
import { approval, K1, K2, K3, SHARED, world, type Key } from './second-passkey-world.ts'

// otto/mamoru#613 (spec 018 RC-08, RC-09), behind second_passkey_live: a passkey signs in when it is an owner of the home
// Safe now. Unknown, removed and wrong get one answer after the same work; a removal ends the account's sessions.

type W = ReturnType<typeof world>
const FAILED = { error: 'Sign-in failed.', code: 'AUTH_SIGNIN_FAILED' }
const AGAIN = { error: 'Mamoru could not read the account just now. Try again.', code: 'AUTH_SIGNIN_UNAVAILABLE' }

/** An account whose home has K1 and K2 as owners, both flags as given. */
async function both(o: { live?: boolean; any?: boolean; owners?: Address[]; providers?: number; env?: Record<string, string> } = {}): Promise<W> {
  const w = world(o)
  await w.open(o.owners ?? [K2.proxy, SHARED])
  w.second()
  if (o.live !== false) w.flag('second_passkey_live')
  if (o.any) w.flag('approve_any_passkey')
  return w
}
const removeK1 = (w: W) => (w.chain[8453] = { owners: [K2.proxy], nonce: 4n })
const DAY = 24 * 3600_000
const WALLET = '0x5a7e00000000000000000000000000000000aaaa' as Address
const lower = (...owners: string[]) => owners.map((o) => o.toLowerCase()).sort()
/** The query of the header of migration 0055, run before the flag: every credential id that is named twice. */
function auditQuery(): string {
  const file = readFileSync(join(import.meta.dir, '../../../../migrations/d1/0055_session_epoch_and_second_passkey_signin.sql'), 'utf8').split('\n')
  const from = file.findIndex((l) => l.startsWith('-- SELECT credential_id'))
  const to = file.findIndex((l, i) => i > from && l.endsWith('HAVING COUNT(*) > 1;'))
  return file.slice(from, to + 1).map((l) => l.slice(3)).join('\n')
}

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

  test('on without migration 0055, or with a part of it missing, is off: sign-in, sessions, approvals and the panel work as before', async () => {
    for (const [table, column] of [['accounts', 'session_epoch'], ['accounts', 'session_owners'], ['second_passkeys', 'sign_count'], ['second_passkeys', 'verified_at'], ['second_passkeys', 'backup_eligible'], ['second_passkeys', 'backed_up']]) {
      const w = await both({ any: true })
      w.h.db.raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
      const k1 = await w.signIn(K1)
      expect([column, k1.status, k1.cost.reads]).toEqual([column, 200, []])
      expect((await w.signIn(K2)).status).toBe(401)
      expect((await w.session(k1.cookie!)).status).toBe(200)
      const p = await w.post('/transfer/prepare', { to: WALLET, amountUsdc: '1' }, { hint: K2.credentialId })
      expect([p.status, 'credentialIds' in (p.body.ownerTx as object), 'approver' in w.calls.at(-1)!.ctx]).toEqual([200, false, false])
      expect([(await w.guardian()).body.passkeysOn, w.reads]).toEqual([undefined, []])
    }
  })

  test("a session opened with the flag off carries the user's highest epoch, so the check lets it in", async () => {
    const w = await both({ live: false })
    w.monad([SHARED])
    w.h.db.raw.query("UPDATE accounts SET session_epoch = 2 WHERE account_key LIKE '%@143'").run()
    for (const cookie of [(await w.signIn(K1)).cookie!, (await w.support(K1)).cookie!]) expect((await w.session(cookie)).status).toBe(200)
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

  test("a recovery's passkey that was removed and is named again by a second one: one row names it, so it signs in and the audit is clean", async () => {
    const w = world()
    await w.open([K3.proxy])
    w.recovery(K3)
    w.flag('second_passkey_live')
    const nonce = (w.h.db.raw.query('SELECT nonce FROM guardian_recovery_challenges').get() as { nonce: string }).nonce
    const [n2, n3] = ['2'.repeat(43), '3'.repeat(43)]
    const second = (n: string) => w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, guardian, issued_at, expires_at, used_at) VALUES (?, ?, ?, 'x', 0, ?)").run(n, w.id.accountKey, zeroAddress, w.now().getTime())
    const name = (k: Key, n: string) => nameNewPasskey(w.h.db, w.id.accountKey, n, { guardian: zeroAddress, newOwner: k.proxy, credentialId: k.credentialId, x: k.x, y: k.y, prepareId: 'p' })
    const named = () => w.h.db.raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL').values(K3.credentialId).flat()
    expect((await w.signIn(K3)).status).toBe(200)
    // Removed while that recovery is still the latest: a second one may not name it, and the table itself refuses two.
    w.chain[8453] = { owners: [SHARED], nonce: 5n }
    second(n2)
    expect([await credentialFree(w.h.db, w.id.accountKey, K3.credentialId, n2), await name(K3, n2), named()]).toEqual([false, false, [nonce]])
    // Another recovery finished in between, which unbinds it: the second one takes the name over from the first.
    second(n3)
    expect(await name(K2, n3)).toBe(true)
    await bindRecovered(w.h.db, w.id.accountKey, n3, false, w.now().toISOString())
    expect([await credentialFree(w.h.db, w.id.accountKey, K3.credentialId, n2), await name(K3, n2), named()]).toEqual([true, true, [n2]])
    w.chain[8453] = { owners: [K3.proxy], nonce: 6n }
    expect((await w.signIn(K3)).status).toBe(200)
    expect(w.h.db.raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE bound_at IS NOT NULL').values().flat()).toEqual([n2])
    expect(w.h.db.raw.query(auditQuery()).all()).toEqual([])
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

  test('RCS-62: when no two providers agree about a home, "try again" is for a passkey one of them lists; a removed one, a wrong assertion and an unknown one get one refusal', async () => {
    const w = await both()
    w.chain[8453] = { owners: [K2.proxy, WALLET], nonce: 4n }
    w.broken.set('base-rpc2', [K2.proxy])
    const owner = await w.signIn(K2, { signCount: 7 })
    expect([owner.status, owner.body, owner.cookie]).toEqual([503, AGAIN, null])
    // Nothing was decided, so nothing was written: the same counter signs in later.
    expect(w.h.db.raw.query('SELECT sign_count AS n FROM second_passkeys').get()).toEqual({ n: 0 })
    const unknown = await w.signIn(K3)
    expect([unknown.status, unknown.body]).toEqual([401, FAILED])
    // K1 is on no provider's list. K2 is, and this assertion is not its own.
    for (const r of [await w.signIn(K1), await w.signIn(K3, { as: K1.credentialId }), await w.signIn(K3, { as: K2.credentialId })]) expect([r.status, r.body, r.cost]).toEqual([401, FAILED, unknown.cost])
    // K1 back on one provider that is behind: it may be an owner, so it is told to try again too.
    w.broken.set('base-rpc2', [K2.proxy, SHARED])
    expect((await w.signIn(K1)).body).toEqual(AGAIN)
    expect([w.epoch(), w.kept()]).toEqual([0, null])
    w.broken.clear()
    expect((await w.signIn(K2, { signCount: 7 })).status).toBe(200)
  })

  test('with three providers, two equal answers win over the one that is behind, whichever it is', async () => {
    for (const behind of ['base-rpc1', 'base-rpc2', 'base-rpc3']) {
      const w = await both({ providers: 3 })
      removeK1(w)
      w.broken.set(behind, [K2.proxy, SHARED])
      expect([behind, (await w.signIn(K2)).status, (await w.signIn(K1)).body]).toEqual([behind, 200, FAILED])
      // And one that is behind by an owner more recent than its answer.
      w.broken.set(behind, [SHARED])
      expect([behind, (await w.signIn(K2)).status]).toEqual([behind, 200])
    }
  })

  test('one provider written twice is one provider: it does not agree with itself', async () => {
    const w = await both({ env: { BASE_RPC_URLS: 'https://base-rpc1.test/key,https://BASE-rpc1.test/key,https://base-rpc1.test:443/key' } })
    expect((await w.signIn(K1)).body).toEqual(AGAIN)
    const twice = { BASE_RPC_URLS: 'https://a.test,https://a.test/', MONAD_RPC_URLS: 'https://b.test,https://b.test/', ETHEREUM_RPC_URLS: 'https://c.test', ETH_RPC_URL: 'https://c.test/,https://d.test' }
    expect([8453, 143, 1].map((id) => ownerRpcUrls({ ...w.h.env, ...twice }, id).length)).toEqual([1, 1, 2])
    // What is not a URL is no provider, and stops nothing.
    const wrong = { BASE_RPC_URLS: 'https://,base-rpc,https://a.test, https://b.test', ETHEREUM_RPC_URLS: 'https://[', ETH_RPC_URL: 'https://c.test,://' }
    expect([8453, 1].map((id) => ownerRpcUrls({ ...w.h.env, ...wrong }, id))).toEqual([['https://a.test', 'https://b.test'], ['https://c.test']])
  })

  test('a third provider stands in for one that does not answer', async () => {
    const w = world({ providers: 3 })
    await w.open()
    w.flag('second_passkey_live')
    w.broken.set('base-rpc1', 'down')
    expect((await w.signIn(K1)).status).toBe(200)
  })
})

/** K2 removes K1 through the app, on Base. */
async function removal(w: W, cookie: string) {
  const p = await w.post('/signers/remove/prepare', { owner: SHARED }, { cookie, hint: K2.credentialId })
  expect([p.status, p.body.credentialIds]).toEqual([200, [K2.credentialId]])
  return w.post('/signers/remove', { owner: SHARED, ...approval(K2, p.body) }, { cookie })
}

describe('RCS-12: removing a signer ends its sessions', () => {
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

  test('another request saw the owner gone and ended the sessions first: the device that approved still keeps its own', async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const p = await w.post('/signers/remove/prepare', { owner: SHARED }, { cookie: k2, hint: K2.credentialId })
    // Once the removal ran, and before this request reads it: the panel of another device, whose read ends the sessions.
    let first: number | null = null
    w.onRead(async () => {
      if (first === null && w.chain[8453]!.owners.length === 1) first = await sessionsUnder(w.h.db, (await heldOf(w.h.db, w.id.accountKey))!, [K2.proxy], false)
    })
    const done = await w.post('/signers/remove', { owner: SHARED, ...approval(K2, p.body) }, { cookie: k2 })
    expect([first, done.status, w.epoch()]).toEqual([1, 200, 1])
    expect([(await w.session(k1)).status, (await w.session(k2)).status, (await w.session(done.cookie!)).status]).toEqual([401, 401, 200])
  })

  test('two requests that settle the same removal end the sessions once', async () => {
    const w = await both({ any: true })
    await removal(w, (await w.signIn(K2)).cookie!)
    const row = w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow
    // The other request read the removal before the first one settled it.
    expect(await recordRemoval(w.h.db, row, SHARED, [K2.proxy], w.now().toISOString())).toEqual({ sessionsEnded: false })
    expect(w.epoch()).toBe(1)
  })

  test('a flag that cannot be read once the removal ran: the answer stands, nothing is recorded, and the next read settles it', async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const state = () => w.h.db.raw.query('SELECT (SELECT state FROM account_owner_removals) AS removal, (SELECT owners_json FROM account_owner_sets) AS owners, (SELECT session_epoch FROM accounts) AS epoch').get()
    const before = { removal: 'named', owners: JSON.stringify([K2.proxy, SHARED]), epoch: 0 }
    w.answer((c) => (c.path === '/backup-owner' && w.fail(/ops_flag/), null))
    const done = await removal(w, k2)
    expect([done.status, done.body.state, state()]).toEqual([200, 'done', before])
    // The same for whoever settles it while the flag still cannot be read: not settled, and no error.
    const row = w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow
    expect(await settleRemoval(w.h.env, w.chainFetch, row, 'x')).toEqual({ state: 'unsettled', why: 'the removal could not be recorded' })
    expect(state()).toEqual(before)
    w.answer(null)
    w.fail(null)
    await w.guardian(k2)
    expect([w.epoch(), (await w.session(k1)).status]).toEqual([1, 401])
  })

  test('the owner that goes was never seen by a reader: its removal still ends the sessions, once', async () => {
    const w = await both({ any: true })
    const cookie = (await w.signIn(K1)).cookie!
    // The wallet was added and nobody read the owners since.
    w.h.db.raw.query('UPDATE accounts SET session_owners = ?').run(JSON.stringify(lower(K2.proxy, SHARED)))
    w.h.db.raw.query('UPDATE account_owner_sets SET owners_json = ?').run(JSON.stringify([WALLET, K2.proxy, SHARED]))
    w.chain[8453] = { owners: [WALLET, K2.proxy, SHARED], nonce: 4n }
    const p = await w.post('/signers/remove/prepare', { owner: WALLET }, { cookie, hint: K1.credentialId })
    expect([p.status, w.kept()?.sort()]).toEqual([200, lower(WALLET, K2.proxy, SHARED)])
    const done = await w.post('/signers/remove', { owner: WALLET, ...approval(K1, p.body) }, { cookie })
    expect([done.status, w.epoch(), w.kept(), (await w.session(done.cookie!)).status]).toEqual([200, 1, lower(K2.proxy, SHARED), 200])
  })

  test('flag off: a removal ends no session', async () => {
    const w = await both({ live: false, owners: [WALLET, K2.proxy, SHARED] })
    const p = await w.post('/signers/remove/prepare', { owner: WALLET })
    expect(p.status).toBe(200)
    const done = await w.post('/signers/remove', { owner: WALLET, ...approval(K1, p.body, null) })
    expect([done.status, done.body.state, done.cookie]).toEqual([200, 'done', null])
    expect([w.epoch(), w.kept()]).toEqual([0, null])
    expect(w.sql.filter((q) => /session_owners|SET session_epoch|support_signin_links/.test(q))).toEqual([])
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

describe('RCS-63: a signer that is gone, however it went, ends the sessions when the Worker next reads the owners', () => {
  /** K1 and K2 signed in, and a support link nobody used. */
  async function open(o: Parameters<typeof both>[0] = {}) {
    const w = await both({ any: true, ...o })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const created = Math.floor(w.now().getTime() / 1000)
    w.h.db.raw.query('INSERT INTO support_signin_links (token_hash, account_key, created_at, expires_at) VALUES (?, ?, ?, ?)').run(await linkHash('L'.repeat(43)), w.id.accountKey, created, created + 1800)
    expect([w.epoch(), w.kept()]).toEqual([0, lower(K2.proxy, SHARED)])
    return { w, k1, k2 }
  }
  const ended = (w: W) => [w.epoch(), w.kept(), w.links()]
  const ENDED = [1, lower(K2.proxy), [{ used: 0, attempts: 5 }]]

  test('removed outside Mamoru: at the next sign-in, whose own session is a new one', async () => {
    const { w, k1, k2 } = await open()
    removeK1(w)
    // A refused sign-in decides nothing about the account.
    expect([(await w.signIn(K1)).body, (await w.signIn(K3, { as: K2.credentialId })).body, w.epoch()]).toEqual([FAILED, FAILED, 0])
    const now = await w.signIn(K2)
    expect(ended(w)).toEqual(ENDED)
    expect([(await w.session(k1)).status, (await w.session(k2)).status, (await w.session(now.cookie!)).status]).toEqual([401, 401, 200])
    // Seen once: the next sign-in ends nothing.
    await w.signIn(K2)
    expect([w.epoch(), (await w.session(now.cookie!)).status]).toEqual([1, 200])
  })

  test('the same at a sign-in through a support link, which is not one of the links it ends', async () => {
    const { w, k2 } = await open()
    w.chain[8453] = { owners: [SHARED], nonce: 4n }
    const now = await w.support(K1)
    expect([now.status, w.epoch(), w.links()]).toEqual([200, 1, [{ used: 0, attempts: 5 }, { used: 1, attempts: 0 }]])
    expect([(await w.session(k2)).status, (await w.session(now.cookie!)).status]).toEqual([401, 200])
  })

  test('removed outside Mamoru: when the Security panel is opened', async () => {
    const { w, k1, k2 } = await open()
    removeK1(w)
    expect((await w.guardian(k2)).status).toBe(200)
    expect([ended(w), (await w.session(k1)).status]).toEqual([ENDED, 401])
  })

  test("nobody signs in or opens the panel: when K1's session is a day old", async () => {
    const { w, k1 } = await open()
    removeK1(w)
    w.pass(DAY - 1000)
    expect((await w.session(k1)).status).toBe(200)
    w.pass(2000)
    const s = await w.session(k1)
    expect([s.status, s.setCookie, ended(w)]).toEqual([401, null, ENDED])
  })

  test('a day-old session of an account nobody left is renewed, after one read of the owners', async () => {
    const { w, k1 } = await open()
    w.pass(DAY + 1000)
    const n = w.reads.length
    const s = await w.session(k1)
    expect([s.status, w.reads.slice(n)]).toEqual([200, ['base-rpc1.test eth_call', 'base-rpc2.test eth_call']])
    expect(s.setCookie).toContain('__Host-mamoru_session=')
    expect(w.epoch()).toBe(0)
  })

  test('owners that cannot be read: a day-old session goes on and is not renewed, up to its own end', async () => {
    const { w, k1 } = await open()
    removeK1(w)
    w.pass(2 * DAY)
    for (const how of ['down', [WALLET]] as const) {
      w.broken.set('base-rpc2', how as 'down')
      const s = await w.session(k1)
      expect([s.status, s.setCookie, w.epoch()]).toEqual([200, null, 0])
    }
    w.broken.clear()
    w.fail(/ops_flag/)
    expect(await renewalEpoch(w.h.env, w.chainFetch, 8453, w.id.userId, 0)).toBeNull()
    w.fail(null)
    w.pass(29 * DAY)
    expect((await w.session(k1)).status).toBe(401)
  })

  test('flag off: a day-old session is renewed with no chain read', async () => {
    const w = await both({ live: false })
    removeK1(w)
    w.pass(2 * DAY)
    expect((await w.session(w.id.cookie)).setCookie).toContain('__Host-mamoru_session=')
    expect(w.reads).toEqual([])
  })

  test('Mamoru never got the answer of its removal: the panel settles it, and the sessions end once', async () => {
    const { w, k1, k2 } = await open()
    expect((await w.post('/signers/remove/prepare', { owner: SHARED }, { cookie: k2, hint: K2.credentialId })).status).toBe(200)
    removeK1(w)
    expect((await w.session(k1)).status).toBe(200)
    expect((await w.guardian(k2)).status).toBe(200)
    expect(ended(w)).toEqual(ENDED)
    expect([(await w.session(k1)).status, (await w.session(k2)).status]).toEqual([401, 401])
  })

  test('the same, seen first by a sign-in: settling it later does not sign that device out', async () => {
    const { w, k1, k2 } = await open()
    await w.post('/signers/remove/prepare', { owner: SHARED }, { cookie: k2, hint: K2.credentialId })
    removeK1(w)
    const now = (await w.signIn(K2)).cookie!
    expect([w.epoch(), (await w.session(k1)).status]).toEqual([1, 401])
    await w.guardian(now)
    expect(w.h.db.raw.query('SELECT state FROM account_owner_removals').get()).toEqual({ state: 'done' })
    expect([w.epoch(), (await w.session(now)).status]).toEqual([1, 200])
  })

  test('providers that are both behind right after a removal let K1 in once: the next fresh read ends that session', async () => {
    const { w, k2 } = await open()
    const done = await removal(w, k2)
    expect(w.epoch()).toBe(1)
    for (const p of ['base-rpc1', 'base-rpc2']) w.broken.set(p, [K2.proxy, SHARED])
    const late = await w.signIn(K1)
    expect([late.status, w.kept()]).toEqual([200, lower(K2.proxy, SHARED)])
    w.broken.clear()
    await w.guardian(done.cookie!)
    expect([w.epoch(), (await w.session(late.cookie!)).status]).toEqual([2, 401])
  })

  test('a panel read that is behind right after a removal does not sign out the device that approved it', async () => {
    const { w, k2 } = await open()
    const done = await removal(w, k2)
    for (const p of ['base-rpc1', 'base-rpc2']) w.broken.set(p, [K2.proxy, SHARED])
    await w.guardian(done.cookie!)
    expect(w.kept()).toEqual(lower(K2.proxy))
    w.broken.clear()
    await w.guardian(done.cookie!)
    expect([w.epoch(), (await w.session(done.cookie!)).status]).toEqual([1, 200])
  })

  test('an added owner ends nothing, and is kept: once it goes too, the sessions end', async () => {
    const w = await both({ owners: [SHARED] })
    const k1 = (await w.signIn(K1)).cookie!
    expect(w.kept()).toBeNull()
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 4n }
    expect((await w.signIn(K2)).status).toBe(200)
    expect([w.epoch(), w.kept(), (await w.session(k1)).status]).toEqual([0, lower(K2.proxy, SHARED), 200])
    w.chain[8453] = { owners: [WALLET, K2.proxy, SHARED], nonce: 5n }
    await w.guardian(k1)
    expect([w.epoch(), w.kept(), (await w.session(k1)).status]).toEqual([0, lower(WALLET, K2.proxy, SHARED), 200])
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 6n }
    await w.guardian(k1)
    expect([w.epoch(), (await w.session(k1)).status]).toEqual([1, 401])
  })

  test('two requests at once raise it once, and both sign-ins stay in', async () => {
    const { w, k2 } = await open()
    removeK1(w)
    const [a, b] = await Promise.all([w.signIn(K2), w.signIn(K2), w.guardian(k2)])
    expect(ended(w)).toEqual(ENDED)
    expect([(await w.session(a.cookie!)).status, (await w.session(b.cookie!)).status]).toEqual([200, 200])
  })

  test('a removal that cannot be settled does not keep the panel from ending the sessions of the owner that is gone', async () => {
    const w = await both({ any: true, owners: [WALLET, K2.proxy, SHARED] })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    expect((await w.post('/signers/remove/prepare', { owner: WALLET }, { cookie: k2, hint: K2.credentialId })).status).toBe(200)
    // K1 went instead, outside Mamoru: the removal named can no longer run, and dropping it fails.
    w.chain[8453] = { owners: [WALLET, K2.proxy], nonce: 5n }
    w.fail(/DELETE FROM account_owner_removals/)
    expect((await w.guardian(k2)).status).toBe(200)
    w.fail(null)
    expect(w.h.db.raw.query('SELECT state FROM account_owner_removals').get()).toEqual({ state: 'named' })
    expect([w.epoch(), (await w.session(k1)).status]).toEqual([1, 401])
  })

  test('a sign-in whose reading is from before a removal another request saw does not take that owner back: "try again"', async () => {
    const { w } = await open()
    const held = (await heldOf(w.h.db, w.id.accountKey))!
    expect(await sessionsUnder(w.h.db, held, [K2.proxy], false)).toBe(1)
    // K1 is in this reading and was in the set it was compared with; a wallet added since is in it too.
    expect(await sessionsUnder(w.h.db, held, [WALLET, K2.proxy, SHARED], true)).toBeNull()
    expect([w.epoch(), w.kept()]).toEqual([1, lower(K2.proxy)])
  })

  test('the compare and set, on one reading of the row', async () => {
    const { w } = await open()
    const held = (await heldOf(w.h.db, w.id.accountKey))!
    expect(await sessionsUnder(w.h.db, held, [K2.proxy], true)).toBe(1)
    // Both late: a sign-in compares again with what is there, a reader answers it. Neither raises again.
    expect([await sessionsUnder(w.h.db, held, [K2.proxy], true), await sessionsUnder(w.h.db, held, [K2.proxy], false)]).toEqual([1, 1])
    // Two that add on one reading: the second compares with what the first one left, and finds the wallet gone.
    const at = (await heldOf(w.h.db, w.id.accountKey))!
    expect(await sessionsUnder(w.h.db, at, [K2.proxy, WALLET], true)).toBe(1)
    expect(await sessionsUnder(w.h.db, at, [K2.proxy, K3.proxy], true)).toBe(2)
    expect([w.epoch(), w.kept()]).toEqual([2, lower(K2.proxy, K3.proxy)])
  })
})

describe('the session cookie', () => {
  test('more than three parts is no session, even signed by Mamoru', async () => {
    const w = await both()
    const issued = Math.floor(w.now().getTime() / 1000)
    const cookie = (value: string) => `__Host-mamoru_session=${encodeURIComponent(`${value}.${createHmac('sha256', w.h.env.SESSION_SECRET!).update(value).digest('base64')}`)}`
    expect((await w.session(cookie(`${w.id.userId}:${issued}:0`))).status).toBe(200)
    expect((await w.session(cookie(`${w.id.userId}:${issued}:0:1`))).status).toBe(401)
  })
})

describe("a credential named anywhere is no other account's, whatever the flag says", () => {
  test('a sign-up with a second passkey is refused; one with a passkey nobody names is not', async () => {
    for (const live of [true, false]) {
      const w = await both({ live })
      expect((await register(w.h, { credentialId: K2.credentialId, x: K2.x, y: K2.y })).status).toBeGreaterThanOrEqual(400)
      expect((await register(w.h, { credentialId: K3.credentialId, x: K3.x, y: K3.y })).status).toBe(201)
    }
  })

  test('without the table of second passkeys, a sign-up works as before', async () => {
    const w = world()
    w.h.db.raw.exec('DROP TABLE second_passkeys')
    await w.open()
    expect(w.id.accountKey).not.toBe('')
  })

  test('the query in the header of migration 0055 finds an id that is named twice, and only that one', async () => {
    const w = await both({ live: false })
    const query = auditQuery()
    // The account's Monad row carries the same passkey: one account, named once.
    w.monad([SHARED])
    w.recovery(K3)
    const twice = () => (w.h.db.raw.query(query).all() as { credential_id: string }[]).map((r) => r.credential_id)
    expect(twice()).toEqual([])
    w.second(K1, 'other')
    expect(twice()).toEqual([K1.credentialId])
    w.second(K3, 'third')
    expect(twice().sort()).toEqual([K1.credentialId, K3.credentialId].sort())
    // An account whose home is not on Base is one too.
    w.h.db.raw.query("DELETE FROM second_passkeys").run()
    w.h.db.raw.query('UPDATE accounts SET chain_id = 1 WHERE remote_json IS NULL').run()
    w.second(K1, 'other')
    expect(twice().sort()).toEqual([K1.credentialId])
  })
})
