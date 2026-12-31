import { describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { zeroAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { metricsSignature } from '@mamoru/operator-auth'
import { secondPasskeyLive } from '../../src/api/accounts/approver.ts'
import { recordRemoval, settleRemoval } from '../../src/api/accounts/owner-removal.ts'
import { ownerRpcUrls } from '../../src/api/accounts/safe-owners.ts'
import { heldOf, renewalEpoch, sessionsUnder } from '../../src/api/accounts/session-owners.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { linkHash } from '../../src/api/auth/support-link.ts'
import { ENGINE_SETTINGS_PATH, type EngineSettingsPayload } from '../../src/api/engine-settings.ts'
import { accountFlagsFor, guardianRecoveryOffered, readOpsFlagState } from '../../src/api/ops-flags.ts'
import { credentialFree, nameNewPasskey } from '../../src/api/recovery/binding.ts'
import { register } from './helpers.ts'
import { approval, K1, K2, K3, SHARED, world, type Key } from './second-passkey-world.ts'

const guardianRecoveryFor = async (db: Parameters<typeof guardianRecoveryOffered>[0], account: Parameters<typeof accountFlagsFor>[2]) => (await guardianRecoveryOffered(db, account.env === 'beta' ? 'beta' : 'prod'))?.(account) ?? false

// otto/mamoru#613 (spec 018 RC-08, RC-09), behind second_passkey_live: a passkey signs in when it is an owner of the home
// Safe now. Unknown, removed and wrong get one answer; a removal ends the account's sessions. An account whose signers never
// changed signs in with no chain read (otto/mamoru#660).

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
const removeK2 = (w: W) => (w.chain[8453] = { owners: [SHARED], nonce: 4n })
const DAY = 24 * 3600_000
const WALLET = '0x5a7e00000000000000000000000000000000aaaa' as Address
/** One read of the owners, by the two providers. */
const TWO = ['base-rpc1.test eth_call', 'base-rpc2.test eth_call']
const lower = (...owners: string[]) => owners.map((o) => o.toLowerCase()).sort()
const m0056 = () => readFileSync(join(import.meta.dir, '../../../../migrations/d1/0056_credential_once_and_session_owners_block.sql'), 'utf8').split('\n')
/** The query of the header of migration 0056, run before the file: every credential id that is named twice. */
function auditQuery(): string {
  const file = m0056()
  const from = file.findIndex((l) => l.startsWith('-- SELECT credential_id'))
  const to = file.findIndex((l, i) => i > from && l.endsWith('HAVING COUNT(DISTINCT who) > 1;'))
  return file.slice(from, to + 1).map((l) => l.slice(3)).join('\n')
}

/** second_passkey_live is on in D1 and read as off: sign-in, sessions, approvals and the panel work as before it. */
async function isOff(w: W, why: string) {
  const k1 = await w.signIn(K1)
  expect([why, k1.status, k1.cost.reads]).toEqual([why, 200, []])
  expect((await w.signIn(K2)).status).toBe(401)
  expect((await w.session(k1.cookie!)).status).toBe(200)
  const p = await w.post('/transfer/prepare', { to: WALLET, amountUsdc: '1' }, { hint: K2.credentialId })
  expect([p.status, 'credentialIds' in (p.body.ownerTx as object), 'approver' in w.calls.at(-1)!.ctx]).toEqual([200, false, false])
  expect([(await w.guardian()).body.passkeysOn, w.reads]).toEqual([undefined, []])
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

  test('on without migrations 0055 and 0056, or with a part of them missing, is off: sign-in, sessions, approvals and the panel work as before', async () => {
    for (const [table, column] of [['accounts', 'session_epoch'], ['accounts', 'session_owners'], ['accounts', 'session_owners_block'], ['second_passkeys', 'sign_count'], ['second_passkeys', 'verified_at'], ['second_passkeys', 'backup_eligible'], ['second_passkeys', 'backed_up']]) {
      const w = await both({ any: true })
      // One of the triggers reads a column of these, and D1 would keep the column for it. They and the view are there after,
      // so what is off is off for the column.
      w.unguarded(() => w.h.db.raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`))
      await isOff(w, column!)
    }
  })

  test('on without one of the triggers of 0056 is off too, whichever is missing, with accounts in D1 or none', async () => {
    const triggers = m0056().flatMap((l) => /^CREATE TRIGGER IF NOT EXISTS (\w+)/.exec(l)?.[1] ?? [])
    expect(triggers).toHaveLength(9)
    expect((await (await both({ any: true })).signIn(K2)).status).toBe(200)
    for (const name of triggers) {
      const w = await both({ any: true })
      w.h.db.raw.exec(`DROP TRIGGER ${name}`)
      await isOff(w, name)
    }
    const none = world()
    none.flag('second_passkey_live')
    expect(await secondPasskeyLive(none.h.env.DB)).toBe(true)
    none.h.db.raw.exec(`DROP TRIGGER ${triggers[0]}`)
    expect(await secondPasskeyLive(none.h.env.DB)).toBe(false)
  })

  test('on without a part of them is one reading for everyone: no recovery with a file is offered, and the operators are sent it off', async () => {
    const w = await both({ any: true })
    w.flag('guardian_recovery')
    const ref = { accountKey: w.id.accountKey, address: w.address, env: 'prod' }
    const served = async () => {
      const sig = await metricsSignature(w.h.env.OPERATOR_SECRET!, 'GET', ENGINE_SETTINGS_PATH, Math.floor(w.now().getTime() / 60_000))
      return ((await (await w.h.request(ENGINE_SETTINGS_PATH, { headers: { 'x-mamoru-sig': sig } })).json()) as EngineSettingsPayload).flags
    }
    const all = async () => [await secondPasskeyLive(w.h.env.DB), await guardianRecoveryFor(w.h.env.DB, ref), (await accountFlagsFor(w.h.env.DB, ['guardian_recovery'], ref)).guardian_recovery, (await served())!.second_passkey_live]
    expect(await all()).toEqual([true, true, true, true])
    w.h.db.raw.exec('DROP TRIGGER guardian_recovery_credential_once')
    expect(await all()).toEqual([false, false, false, false])
    // Not every failure is a missing migration: one that cannot be read is not said to be off.
    w.fail(/FROM \(SELECT 1\) LEFT JOIN accounts/)
    await expect(readOpsFlagState(w.h.env.DB)).rejects.toThrow()
  })

  test('after the way back in the header of 0056, which leaves its column, it is off too; the file again without its ALTER, as the header says, brings it back', async () => {
    const w = await both({ any: true })
    const raw = w.h.db.raw
    const ours = () => raw.query("SELECT type, COUNT(*) AS n FROM sqlite_schema WHERE type IN ('trigger', 'view') GROUP BY type ORDER BY type").all()
    const all = ours()
    expect(all).toEqual([{ type: 'trigger', n: 9 }, { type: 'view', n: 1 }])
    raw.exec(m0056().filter((l) => l.startsWith('-- DROP ')).map((l) => l.slice(3)).join('\n'))
    expect(ours()).toEqual([])
    expect(raw.query("SELECT name FROM pragma_table_info('accounts') WHERE name = 'session_owners_block'").all()).toHaveLength(1)
    await isOff(w, 'the way back')
    // Nothing of the file is left, so what is there after the filtered run is what that run brought.
    expect(ours()).toEqual([])
    raw.exec(m0056().filter((l) => !/^ALTER TABLE/.test(l)).join('\n'))
    expect(ours()).toEqual(all)
    expect((await w.signIn(K2)).status).toBe(200)
    // Whole, it fails on its last statement and on no other. Last here: bun keeps what ran before the failure, D1 nothing.
    expect(() => raw.exec(m0056().join('\n'))).toThrow('duplicate column name: session_owners_block')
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
    // Rows from before D1 refused it (migration 0056).
    w.unguarded(() => w.second(K1, 'other'))
    const r = await w.signIn(K1)
    expect([r.status, r.body]).toEqual([401, FAILED])
    // K2, named once, is not touched by it.
    expect((await w.signIn(K2)).status).toBe(200)
    w.unguarded(() => w.second(K2, 'other'))
    expect((await w.signIn(K2)).status).toBe(401)
  })

  test("RCS-14: each passkey has its own counter, and one that goes back is refused for its own", async () => {
    const w = await both()
    for (const [k, n] of [[K1, 40], [K2, 3], [K1, 41], [K2, 4]] as [Key, number][]) expect((await w.signIn(k, { signCount: n })).status).toBe(200)
    for (const [k, n] of [[K2, 4], [K1, 41], [K2, 0]] as [Key, number][]) expect((await w.signIn(k, { signCount: n })).body).toEqual(FAILED)
  })

  test('a recovery that finished: its passkey signs in once the operator says so, the one it replaced does not', async () => {
    const w = world()
    await w.open([SHARED, K3.proxy])
    w.recovery(K3)
    w.flag('second_passkey_live')
    expect((await w.signIn(K3)).status).toBe(401)
    w.chain[8453] = { owners: [K3.proxy], nonce: 4n }
    expect((await w.signIn(K3)).status).toBe(401)
    expect(w.h.db.raw.query('SELECT bound_at FROM guardian_recovery_challenges').get()).toEqual({ bound_at: null })
    expect((await w.told(K3)).status).toBe(200)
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
    expect([(await w.told(K3)).status, (await w.signIn(K3)).status]).toEqual([200, 200])
    // Removed while that recovery is still the latest: a second one may not name it, and the table itself refuses two.
    w.chain[8453] = { owners: [SHARED], nonce: 5n }
    second(n2)
    expect([await credentialFree(w.h.db, w.id.accountKey, K3.credentialId, n2), await name(K3, n2), named()]).toEqual([false, false, [nonce]])
    // Another recovery finished in between, which unbinds it: the second one takes the name over from the first.
    second(n3)
    expect(await name(K2, n3)).toBe(true)
    expect((await w.told(K2)).status).toBe(200)
    expect([await credentialFree(w.h.db, w.id.accountKey, K3.credentialId, n2), await name(K3, n2), named()]).toEqual([true, true, [n2]])
    w.chain[8453] = { owners: [K3.proxy], nonce: 6n }
    expect([(await w.told(K3)).status, (await w.signIn(K3)).status]).toEqual([200, 200])
    expect(w.h.db.raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE bound_at IS NOT NULL').values().flat()).toEqual([n2])
    expect(w.h.db.raw.query(auditQuery()).all()).toEqual([])
  })
})

describe('a recovery asked for twice with the same new passkey', () => {
  test('the first was sent and cancelled: the second takes the name over, one row names it, and it signs in', async () => {
    const w = world()
    await w.open([SHARED])
    w.flag('second_passkey_live')
    // Sent and cancelled: it named K3, never finished, and nothing told the Worker.
    w.recovery(K3)
    const n2 = '2'.repeat(43)
    w.h.db.raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, guardian, issued_at, expires_at, used_at) VALUES (?, ?, ?, 'x', 0, ?)").run(n2, w.id.accountKey, zeroAddress, w.now().getTime())
    expect(await credentialFree(w.h.db, w.id.accountKey, K3.credentialId, n2)).toBe(true)
    expect(await nameNewPasskey(w.h.db, w.id.accountKey, n2, { guardian: zeroAddress, newOwner: K3.proxy, credentialId: K3.credentialId, x: K3.x, y: K3.y, prepareId: 'p' })).toBe(true)
    expect(w.h.db.raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL').values(K3.credentialId).flat()).toEqual([n2])
    // The table refuses a second name whoever writes it.
    expect(() => w.h.db.raw.query('UPDATE guardian_recovery_challenges SET new_owner = ? WHERE nonce != ?').run(K3.proxy, n2)).toThrow('UNIQUE constraint failed')
    w.chain[8453] = { owners: [K3.proxy], nonce: 5n }
    expect([(await w.told(K3)).status, (await w.signIn(K3)).status, (await w.signIn(K1)).status]).toEqual([200, 200, 401])
  })
})

describe('RC-09: unknown, removed and wrong are one answer', () => {
  test('same status, body and statements; the owners are read for the two that name an account whose signers changed', async () => {
    const w = await both()
    removeK1(w)
    const removed = await w.signIn(K1)
    const unknown = await w.signIn(K3)
    const wrong = await w.signIn(K3, { as: K2.credentialId })
    for (const r of [removed, unknown, wrong]) {
      expect([r.status, r.body, r.cookie]).toEqual([401, FAILED, null])
      expect(r.cost.statements).toBe(unknown.cost.statements)
    }
    expect([removed.cost.reads, wrong.cost.reads, unknown.cost.reads]).toEqual([TWO, TWO, []])
  })

  test('RCS-15: with one provider or none answering, whoever holds a passkey of the account is told to try again, removed or not; a wrong assertion and an unknown one get one refusal', async () => {
    const w = await both()
    const counters = () => w.h.db.raw.query('SELECT (SELECT passkey_sign_count FROM accounts) AS k1, (SELECT sign_count FROM second_passkeys) AS k2').get()
    const before = counters()
    for (const down of ['base-rpc', 'base-rpc2']) {
      w.broken.clear()
      w.broken.set(down, 'down')
      for (const r of [await w.signIn(K1, { signCount: 9 }), await w.signIn(K2, { signCount: 9 })]) expect([r.status, r.body, r.cookie]).toEqual([503, AGAIN, null])
      for (const r of [await w.signIn(K3), await w.signIn(K3, { as: K1.credentialId }), await w.signIn(K3, { as: K2.credentialId })]) expect([r.status, r.body, r.cookie]).toEqual([401, FAILED, null])
      removeK1(w)
      const removed = await w.signIn(K1)
      expect([removed.status, removed.body, removed.cookie]).toEqual([503, AGAIN, null])
      w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 3n }
    }
    // Nothing was decided, so nothing is kept; a wrong assertion is counted for the log, as with the providers up.
    expect([counters(), w.epoch(), w.kept()]).toEqual([before, 0, null])
    expect(w.h.db.raw.query("SELECT count FROM auth_rate WHERE key LIKE 'cred:%'").all()).toEqual([{ count: 2 }, { count: 2 }])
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
    for (const r of [await w.signIn(K1), await w.signIn(K3, { as: K1.credentialId }), await w.signIn(K3, { as: K2.credentialId })]) expect([r.status, r.body, r.cost.statements]).toEqual([401, FAILED, unknown.cost.statements])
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

describe('RCS-72: an account whose signers never changed signs in as it did before the flag', () => {
  /** An account Mamoru never changed a signer of, with no provider answering. */
  async function plain(down = true): Promise<W> {
    const w = world()
    await w.open()
    w.flag('second_passkey_live')
    w.flag('approve_any_passkey')
    if (down) w.broken.set('base-rpc', 'down')
    return w
  }
  const run = (w: W, sql: string, ...args: (string | number)[]) => w.h.db.raw.query(sql).run(...args)
  const ownerSet = (w: W, backup: string, owners: string[] | null, accountKey = w.id.accountKey) =>
    w.h.db.raw.query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at, owners_json) VALUES (?, ?, 'wallet', 'x', 'x', ?)").run(accountKey, backup, owners && JSON.stringify(owners))

  test('with no provider answering: by a sign-in, by a support link, and at the renewal of a day-old session', async () => {
    const w = await plain()
    const k1 = await w.signIn(K1)
    expect([k1.status, (await w.session(k1.cookie!)).body.accountKey]).toEqual([200, w.id.accountKey])
    const link = await w.support(K1)
    expect([link.status, (await w.session(link.cookie!)).status]).toEqual([200, 200])
    await w.settled()
    w.pass(DAY + 1000)
    const s = await w.session(k1.cookie!)
    expect([s.status, w.epoch(), w.kept(), s.setCookie?.split('=')[0]]).toEqual([200, 0, null, '__Host-mamoru_session'])
  })

  test('nobody waits for a provider that never answers', async () => {
    const w = await plain(false)
    w.onRead(() => new Promise(() => {}))
    expect([(await w.signIn(K1)).status, (await w.support(K1)).status]).toEqual([200, 200])
  })

  test('an unknown passkey, and a wrong one under its credential id, get the refusal of always after the same work, and no provider is asked', async () => {
    const w = await plain()
    const [unknown, wrong] = [await w.signIn(K3), await w.signIn(K3, { as: K1.credentialId })]
    for (const r of [unknown, wrong]) expect([r.status, r.body, r.cookie, r.cost]).toEqual([401, FAILED, null, unknown.cost])
    expect((await w.support(K3, { as: K1.credentialId })).body).toEqual(FAILED)
    await w.settled()
    expect(w.reads).toEqual([])
  })

  test('its owners read, after a sign-in, at a renewal and for the Security panel, and the same as ever: no record, and still nobody waits', async () => {
    const w = await plain(false)
    const k1 = await w.signIn(K1)
    await w.settled()
    expect(w.reads.sort()).toEqual(TWO)
    w.pass(DAY + 1000)
    expect([(await w.session(k1.cookie!)).status, (await w.guardian(k1.cookie!)).status, (await w.support(K1)).status]).toEqual([200, 200, 200])
    await w.settled()
    expect([w.epoch(), w.kept(), w.keptAt()]).toEqual([0, null, null])
    w.broken.set('base-rpc', 'down')
    expect((await w.signIn(K1)).status).toBe(200)
  })

  test('its set as it was created, with a second owner too, is no change', async () => {
    const w = await plain()
    // However its addresses are written.
    run(w, 'UPDATE accounts SET owners_json = ?', JSON.stringify([K2.proxy, SHARED]))
    ownerSet(w, K2.proxy.toLowerCase(), [K2.proxy.toLowerCase(), SHARED.toLowerCase()])
    expect((await w.signIn(K1)).status).toBe(200)
  })

  test("another account's changes are not its own", async () => {
    const w = await plain()
    const other = '5a7e'.repeat(16)
    run(w, "INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, '[]', 'done', 'x', 'x')", other, WALLET)
    ownerSet(w, WALLET, null, other)
    w.second(K2, other)
    w.recovery(K3, other)
    run(w, "INSERT INTO recovery_requests (chain_id, safe, execute_after, account_key, started_at, new_owners, status, first_seen_at, updated_at) VALUES (8453, ?, 1, ?, 1, '[]', 'pending', 'x', 'x')", WALLET, other)
    run(w, "INSERT INTO recovery_requests_by_module (chain_id, safe, module, execute_after, account_key, started_at, new_owners, status, first_seen_at, updated_at) VALUES (8453, ?, '0x01', 1, ?, 1, '[]', 'pending', 'x', 'x')", WALLET, other)
    expect((await w.signIn(K1)).status).toBe(200)
  })

  const CHANGES: Record<string, (w: W) => unknown> = {
    'an add that was prepared': (w) => ownerSet(w, WALLET, null),
    'an add over the set it was created with': (w) => ownerSet(w, K2.proxy, [SHARED]),
    'an owner set other than the one it was created with': (w) => ownerSet(w, SHARED, [SHARED, WALLET]),
    'an owner set nobody confirmed': (w) => ownerSet(w, SHARED, null),
    'a second passkey': (w) => w.second(),
    'a second passkey alone': (w) => (w.second(), run(w, 'DELETE FROM account_owner_sets')),
    'a removal that was prepared': (w) => run(w, "INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, '[]', 'named', 'x', 'x')", w.id.accountKey, WALLET),
    'a recovery that named its new passkey': (w) => w.recovery(K2),
    'a recovery that an earlier Worker saw on chain': (w) => run(w, "INSERT INTO recovery_requests (chain_id, safe, execute_after, account_key, started_at, new_owners, status, first_seen_at, updated_at) VALUES (8453, ?, 1, ?, 1, '[]', 'pending', 'x', 'x')", w.address.toLowerCase(), w.id.accountKey),
    'a recovery seen on chain': (w) => run(w, "INSERT INTO recovery_requests_by_module (chain_id, safe, module, execute_after, account_key, started_at, new_owners, status, first_seen_at, updated_at) VALUES (8453, ?, '0x01', 1, ?, 1, '[]', 'pending', 'x', 'x')", w.address.toLowerCase(), w.id.accountKey),
    'owners that a reader saw change': (w) => run(w, 'UPDATE accounts SET session_owners = ?', JSON.stringify(lower(SHARED, WALLET))),
  }
  for (const [what, change] of Object.entries(CHANGES))
    test(`RCS-73: from ${what} on, the chain decides: "try again" while it cannot be read, no renewal, and a first passkey that is gone stays out`, async () => {
      const w = await plain()
      const cookie = (await w.signIn(K1)).cookie!
      await w.settled()
      change(w)
      expect([(await w.signIn(K1)).body, (await w.support(K1)).body]).toEqual([AGAIN, AGAIN])
      w.pass(DAY + 1000)
      const s = await w.session(cookie)
      expect([s.status, s.setCookie]).toEqual([200, null])
      w.broken.clear()
      expect((await w.signIn(K1)).status).toBe(200)
      w.chain[8453] = { owners: [WALLET], nonce: 9n }
      expect((await w.signIn(K1)).body).toEqual(FAILED)
    })

  test('the add of an owner through the app is on record before its passkey can sign it', async () => {
    const w = await plain(false)
    const wallet = privateKeyToAccount(`0x${'5a7e'.repeat(16)}`)
    const c = (await w.post('/backup-owner/challenge', { address: wallet.address, kind: 'wallet' })).body as { nonce: string; message: string }
    const down = async () => {
      w.broken.set('base-rpc', 'down')
      const r = await w.signIn(K1)
      await w.settled()
      w.broken.clear()
      return r.status
    }
    expect(await down()).toBe(200)
    const p = await w.post('/backup-owner/prepare', { nonce: c.nonce, proof: { kind: 'wallet', address: wallet.address, message: c.message, signature: await wallet.signMessage({ message: c.message }) } })
    expect([p.status, await down()]).toEqual([200, 503])
  })

  test('and so is the removal of one it was created with', async () => {
    const w = await plain(false)
    run(w, 'UPDATE accounts SET owners_json = ?', JSON.stringify([WALLET, SHARED]))
    w.chain[8453] = { owners: [WALLET, SHARED], nonce: 3n }
    expect((await w.signIn(K1)).status).toBe(200)
    await w.settled()
    expect((await w.post('/signers/remove/prepare', { owner: WALLET })).status).toBe(200)
    w.broken.set('base-rpc', 'down')
    expect((await w.signIn(K1)).body).toEqual(AGAIN)
  })

  test('a challenge of a recovery that names nobody yet is no change', async () => {
    const w = await plain()
    run(w, "INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at) VALUES (?, ?, 'x', 1)", 'n'.repeat(43), w.id.accountKey)
    expect((await w.signIn(K1)).status).toBe(200)
  })

  test('an owner added and removed through Mamoru, back to the set it was created with: the chain goes on deciding', async () => {
    const w = await both({ any: true })
    expect((await removal(w, (await w.signIn(K1)).cookie!)).status).toBe(200)
    expect(w.h.db.raw.query('SELECT (SELECT COUNT(*) FROM account_owner_sets) AS sets, (SELECT COUNT(*) FROM second_passkeys) AS keys').get()).toEqual({ sets: 0, keys: 0 })
    run(w, 'UPDATE accounts SET session_owners = NULL')
    w.broken.set('base-rpc', 'down')
    expect((await w.signIn(K1)).body).toEqual(AGAIN)
  })

  test('a removal that can no longer run, because the home changed outside Mamoru, leaves that change on record when it is dropped', async () => {
    const w = await plain(false)
    run(w, 'UPDATE accounts SET owners_json = ?', JSON.stringify([SHARED, WALLET]))
    w.chain[8453] = { owners: [SHARED, WALLET], nonce: 3n }
    const k1 = (await w.signIn(K1)).cookie!
    await w.settled()
    expect((await w.post('/signers/remove/prepare', { owner: WALLET })).status).toBe(200)
    // WALLET, which was to go, put K2 in the place of K1.
    w.chain[8453] = { owners: [WALLET, K2.proxy], nonce: 9n }
    const settle = () => settleRemoval(w.h.env, w.chainFetch, w.h.db.raw.query('SELECT * FROM accounts').get() as AccountRow, 'x')
    const named = () => (w.h.db.raw.query('SELECT COUNT(*) AS n FROM account_owner_removals').get() as { n: number }).n
    w.fail(/session_epoch = \(SELECT/)
    expect([(await settle()).state, named(), w.epoch()]).toEqual(['unsettled', 1, 0])
    w.fail(null)
    expect([(await settle()).state, named(), w.epoch(), w.kept()]).toEqual(['none', 0, 1, lower(WALLET, K2.proxy)])
    expect([(await w.session(k1)).status, (await w.signIn(K1)).body]).toEqual([401, FAILED])
  })

  test('a home with a record that is not deployed yet is read once, not again after the sign-in', async () => {
    const w = await plain(false)
    w.chain[8453] = null
    w.second()
    expect((await w.signIn(K1)).status).toBe(200)
    await w.settled()
    expect(w.reads.sort()).toEqual(TWO)
  })

  for (const [by, enter] of Object.entries({ 'a sign-in': (w: W) => w.signIn(K1), 'a support link': (w: W) => w.support(K1) }))
    test(`RCS-74: its passkey removed outside Mamoru, which has no record of it: ${by} is its last, and the session it opened ends`, async () => {
      const w = await plain(false)
      w.chain[8453] = { owners: [WALLET], nonce: 9n }
      const k1 = await enter(w)
      expect(k1.status).toBe(200)
      await w.settled()
      expect([(await w.session(k1.cookie!)).status, w.epoch(), w.kept()]).toEqual([401, 1, lower(WALLET)])
      expect((await w.signIn(K1)).body).toEqual(FAILED)
    })

  test('another owner removed outside Mamoru: whoever is still one is signed out once, and the next session stays', async () => {
    const w = await plain(false)
    run(w, 'UPDATE accounts SET owners_json = ?', JSON.stringify([SHARED, WALLET]))
    const first = await w.signIn(K1)
    await w.settled()
    const again = await w.signIn(K1)
    await w.settled()
    expect([first.status, (await w.session(first.cookie!)).status, w.epoch(), again.status, (await w.session(again.cookie!)).status]).toEqual([200, 401, 1, 200, 200])
  })

  test('creation owners that do not have its passkey: the chain decides, as it did', async () => {
    const w = await plain(false)
    run(w, 'UPDATE accounts SET owners_json = ?', JSON.stringify([WALLET]))
    expect((await w.signIn(K1)).status).toBe(200)
    w.chain[8453] = { owners: [WALLET], nonce: 9n }
    expect((await w.signIn(K1)).body).toEqual(FAILED)
  })

  test("a removal dropped on one provider's word, the flag being off, ends no session", async () => {
    const w = await plain(false)
    run(w, 'UPDATE accounts SET owners_json = ?', JSON.stringify([SHARED, WALLET]))
    run(w, "INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, ?, 'named', 'x', 'x')", w.id.accountKey, WALLET, JSON.stringify([SHARED, WALLET]))
    w.chain[8453] = { owners: [WALLET, K2.proxy], nonce: 9n }
    // Off when the owners are read, on right after.
    w.flag('second_passkey_live', false)
    w.onRead(async () => w.flag('second_passkey_live'))
    const row = w.h.db.raw.query('SELECT * FROM accounts').get() as AccountRow
    expect([(await settleRemoval(w.h.env, w.chainFetch, row, 'x')).state, w.epoch(), w.kept()]).toEqual(['none', 0, null])
  })

  test('the same while the chain cannot be read: its session ends at its first renewal after that, and not before', async () => {
    const w = await plain()
    w.chain[8453] = { owners: [WALLET], nonce: 9n }
    const k1 = (await w.signIn(K1)).cookie!
    await w.settled()
    w.pass(DAY + 1000)
    // One provider still has it as an owner and the other one does not: nothing is renewed on a guess.
    w.broken.clear()
    w.broken.set('base-rpc2', [SHARED])
    const s = await w.session(k1)
    expect([s.status, s.setCookie, w.epoch()]).toEqual([200, null, 0])
    w.broken.clear()
    expect([(await w.session(k1)).status, w.epoch(), (await w.signIn(K1)).body]).toEqual([401, 1, FAILED])
  })

  test('a database that fails after the answer changes nothing of it', async () => {
    const w = await plain(false)
    w.chain[8453] = { owners: [WALLET], nonce: 9n }
    w.fail(/session_epoch = \(SELECT/)
    const k1 = await w.signIn(K1)
    await w.settled()
    expect([k1.status, w.epoch()]).toEqual([200, 0])
    w.fail(null)
    await w.signIn(K1)
    await w.settled()
    expect([w.epoch(), (await w.session(k1.cookie!)).status]).toEqual([1, 401])
  })
})

/** K1 removes K2 through the app, on Base. */
async function removal(w: W, cookie: string) {
  const p = await w.post('/signers/remove/prepare', { owner: K2.proxy }, { cookie, hint: K1.credentialId })
  expect([p.status, p.body.credentialIds]).toEqual([200, [K1.credentialId]])
  return w.post('/signers/remove', { owner: K2.proxy, ...approval(K1, p.body) }, { cookie })
}
/** Both of the home's providers are ten blocks behind, where it had `owners`. */
const late = (w: W, owners: Address[]) => ['base-rpc1', 'base-rpc2'].forEach((p) => w.broken.set(p, { owners, behind: 10 }))
/** The home's owners as a reader had them at `block`. */
const seen = (block: number, ...owners: Address[]) => ({ owners, block })

describe('RCS-12: removing a signer ends its sessions', () => {
  test("K2's open session and its next sign-in are refused; the device that approved keeps its session", async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const done = await removal(w, k1)
    expect([done.status, done.body.state]).toEqual([200, 'done'])
    expect(w.epoch()).toBe(1)
    expect((await w.session(k1)).status).toBe(401)
    expect((await w.session(k2)).status).toBe(401)
    expect(decodeURIComponent(done.cookie!)).toMatch(/:\d+:1\./)
    expect((await w.session(done.cookie!)).body.accountKey).toBe(w.id.accountKey)
    const again = await w.signIn(K2)
    const unknown = await w.signIn(K3)
    expect([again.status, again.body, again.cost]).toEqual([unknown.status, unknown.body, unknown.cost])
    // A new sign-in by the signer that stays opens a session at the new epoch.
    expect((await w.session((await w.signIn(K1)).cookie!)).status).toBe(200)
  })

  test('a session older than a day is not renewed once its epoch is behind', async () => {
    const w = await both({ any: true })
    const k2 = (await w.signIn(K2)).cookie!
    w.pass(2 * 24 * 3600_000)
    expect((await w.session(k2)).setCookie).toContain('__Host-mamoru_session=')
    await removal(w, (await w.signIn(K1)).cookie!)
    const s = await w.session(k2)
    expect([s.status, s.setCookie]).toEqual([401, null])
  })

  test('open support links end with it, and the epoch goes up once however often the removal is read back', async () => {
    const w = await both({ any: true })
    const created = Math.floor(w.now().getTime() / 1000)
    const link = 'L'.repeat(43)
    w.h.db.raw.query('INSERT INTO support_signin_links (token_hash, account_key, created_at, expires_at) VALUES (?, ?, ?, ?)').run(await linkHash(link), w.id.accountKey, created, created + 1800)
    const done = await removal(w, (await w.signIn(K1)).cookie!)
    expect(w.h.db.raw.query('SELECT used_at, attempts FROM support_signin_links').get()).toEqual({ used_at: null, attempts: 5 })
    await w.guardian(done.cookie!)
    await w.guardian(done.cookie!)
    expect(w.epoch()).toBe(1)
  })

  test('another request saw the owner gone and ended the sessions first: the device that approved still keeps its own', async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const p = await w.post('/signers/remove/prepare', { owner: K2.proxy }, { cookie: k1, hint: K1.credentialId })
    // Once the removal ran, and before this request reads it: the panel of another device, whose read ends the sessions.
    let first: number | null = null
    w.onRead(async () => {
      if (first === null && w.chain[8453]!.owners.length === 1) first = await sessionsUnder(w.h.db, (await heldOf(w.h.db, w.id.accountKey))!, seen(110, SHARED), false)
    })
    const done = await w.post('/signers/remove', { owner: K2.proxy, ...approval(K1, p.body) }, { cookie: k1 })
    expect([first, done.status, w.epoch()]).toEqual([1, 200, 1])
    expect([(await w.session(k1)).status, (await w.session(k2)).status, (await w.session(done.cookie!)).status]).toEqual([401, 401, 200])
  })

  for (const when of ['before', 'after'] as const)
    test(`the passkey that approved went too, and another request saw that right ${when} this one recorded its removal: its device keeps no session`, async () => {
      const w = await both({ any: true, owners: [WALLET, K2.proxy, SHARED] })
      const k2 = (await w.signIn(K2)).cookie!
      const p = await w.post('/signers/remove/prepare', { owner: WALLET }, { cookie: k2, hint: K2.credentialId })
      expect(p.status).toBe(200)
      const batch = w.h.db.batch.bind(w.h.db)
      let other: (() => Promise<unknown>) | null = null
      const race = async () => {
        const go = other
        other = null
        await go?.()
      }
      w.h.db.batch = async (statements) => {
        if (when === 'before') await race()
        const r = await batch(statements)
        await race()
        return r
      }
      // Once the operator has the approval: another device's read, of a block where the home has K1 alone.
      w.answer((c) => {
        if (c.path === '/backup-owner') other = async () => sessionsUnder(w.h.db, (await heldOf(w.h.db, w.id.accountKey))!, seen(130, SHARED), false)
        return null
      })
      const done = await w.post('/signers/remove', { owner: WALLET, ...approval(K2, p.body) }, { cookie: k2 })
      expect([done.status, done.body.state, w.kept(), w.epoch()]).toEqual([200, 'done', lower(SHARED), when === 'before' ? 1 : 2])
      expect((await w.session(k2)).status).toBe(401)
      if (done.cookie) expect((await w.session(done.cookie)).status).toBe(401)
    })

  test('two requests that settle the same removal end the sessions once', async () => {
    const w = await both({ any: true })
    await removal(w, (await w.signIn(K1)).cookie!)
    const row = w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow
    // The other request read the removal before the first one settled it.
    expect(await recordRemoval(w.h.db, row, K2.proxy, seen(w.keptAt()!, SHARED), w.now().toISOString())).toEqual({ epoch: null })
    expect(w.epoch()).toBe(1)
  })

  test('a flag that cannot be read once the removal ran: the answer stands, nothing is recorded, and the next read settles it', async () => {
    const w = await both({ any: true })
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const state = () => w.h.db.raw.query('SELECT (SELECT state FROM account_owner_removals) AS removal, (SELECT owners_json FROM account_owner_sets) AS owners, (SELECT session_epoch FROM accounts) AS epoch').get()
    const before = { removal: 'named', owners: JSON.stringify([K2.proxy, SHARED]), epoch: 0 }
    w.answer((c) => (c.path === '/backup-owner' && w.fail(/ops_flag/), null))
    const done = await removal(w, k1)
    expect([done.status, done.body.state, done.cookie, state()]).toEqual([200, 'done', null, before])
    // The same for whoever settles it while the flag still cannot be read: not settled, and no error.
    const row = w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow
    expect(await settleRemoval(w.h.env, w.chainFetch, row, 'x')).toEqual({ state: 'unsettled', why: 'the home Safe could not be read' })
    expect(state()).toEqual(before)
    w.answer(null)
    w.fail(null)
    await w.guardian(k1)
    expect([w.epoch(), (await w.session(k2)).status]).toEqual([1, 401])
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

  for (const ended of [false, true])
    test(`the owners changed once it was spent, ${ended ? 'and the sessions and links ended with them: it stays spent' : 'and nobody went: no session was opened, so it works again'}`, async () => {
      const w = await both()
      const prepare = w.h.db.prepare.bind(w.h.db)
      let other: (() => Promise<unknown>) | null = async () => sessionsUnder(w.h.db, (await heldOf(w.h.db, w.id.accountKey))!, ended ? seen(105, K2.proxy) : seen(105, WALLET, K2.proxy, SHARED), false)
      // Another device's read of a later block than the one this request got, right after the link was marked used.
      w.h.db.prepare = (sql) => {
        const st = prepare(sql)
        if (!sql.startsWith('UPDATE support_signin_links SET used_at = ?')) return st
        return { bind: (...v: Parameters<typeof st.bind>) => ({ first: async <T>() => {
          const r = await st.bind(...v).first<T>()
          const go = other
          other = null
          await go?.()
          return r
        } }) } as unknown as typeof st
      }
      const r = await w.support(K1)
      expect([other, r.status, r.body, r.cookie]).toEqual([null, 503, AGAIN, null])
      expect(w.links()).toEqual([{ used: ended ? 1 : 0, attempts: 0 }])
      w.chain[8453] = { owners: [WALLET, K2.proxy, SHARED], nonce: 9n }
      expect((await w.support(K1, { link: r.link })).status === 200).toBe(!ended)
    })

  for (const ended of [false, true])
    test(`the same for a user with another account whose epoch is higher: ${ended ? 'ended meanwhile, it stays spent' : 'it works again'}`, async () => {
      const w = await both()
      const raw = w.h.db.raw
      raw.query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, session_epoch)
        SELECT 'second-home', user_id, 1, '0x5a7e0000000000000000000000000000000000aa', owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test, 7 FROM accounts WHERE account_key = ?`).run(w.id.accountKey)
      const prepare = w.h.db.prepare.bind(w.h.db)
      let other = true
      w.h.db.prepare = (sql) => {
        const st = prepare(sql)
        if (!other || !sql.startsWith('UPDATE support_signin_links SET used_at = ?')) return st
        other = false
        return { bind: (...v: Parameters<typeof st.bind>) => ({ first: async <T>() => {
          const r = await st.bind(...v).first<T>()
          await sessionsUnder(w.h.db, (await heldOf(w.h.db, w.id.accountKey))!, ended ? seen(105, K2.proxy) : seen(105, WALLET, K2.proxy, SHARED), false)
          return r
        } }) } as unknown as typeof st
      }
      const r = await w.support(K1)
      expect([other, r.status, r.body]).toEqual([false, 503, AGAIN])
      expect(w.links()).toEqual([{ used: ended ? 1 : 0, attempts: 0 }])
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
    expect((await w.post('/signers/remove/prepare', { owner: K2.proxy }, { cookie: k1, hint: K1.credentialId })).status).toBe(200)
    removeK2(w)
    expect((await w.session(k2)).status).toBe(200)
    expect((await w.guardian(k1)).status).toBe(200)
    expect([w.epoch(), w.kept(), w.links()]).toEqual([1, lower(SHARED), [{ used: 0, attempts: 5 }]])
    expect([(await w.session(k1)).status, (await w.session(k2)).status]).toEqual([401, 401])
  })

  test('the same, seen first by a sign-in: settling it later does not sign that device out', async () => {
    const { w, k1, k2 } = await open()
    await w.post('/signers/remove/prepare', { owner: K2.proxy }, { cookie: k1, hint: K1.credentialId })
    removeK2(w)
    const now = (await w.signIn(K1)).cookie!
    expect([w.epoch(), (await w.session(k2)).status]).toEqual([1, 401])
    await w.guardian(now)
    expect(w.h.db.raw.query('SELECT state FROM account_owner_removals').get()).toEqual({ state: 'done' })
    expect([w.epoch(), (await w.session(now)).status]).toEqual([1, 200])
  })

  test('providers that are both behind right after a removal: K1 is not let back in, by a sign-in or by a support link', async () => {
    const { w } = await open()
    removeK1(w)
    await w.signIn(K2)
    expect([w.epoch(), w.keptAt()]).toEqual([1, 110])
    late(w, [K2.proxy, SHARED])
    for (const r of [await w.signIn(K1), await w.support(K1)]) expect([r.status, r.body, r.cookie]).toEqual([503, AGAIN, null])
    // One that is up to date and one that is behind is not two that say so.
    w.broken.delete('base-rpc1')
    expect((await w.signIn(K1)).body).toEqual(AGAIN)
    expect([w.epoch(), w.kept(), w.keptAt()]).toEqual([1, lower(K2.proxy), 110])
    w.broken.clear()
    expect((await w.signIn(K1)).body).toEqual(FAILED)
  })

  test('providers that are both behind right after an add: nobody is signed out, by a sign-in, the panel or a renewal', async () => {
    const w = await both({ owners: [SHARED] })
    const k1 = (await w.signIn(K1)).cookie!
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 4n }
    const k2 = (await w.signIn(K2)).cookie!
    expect([w.kept(), w.keptAt()]).toEqual([lower(K2.proxy, SHARED), 110])
    late(w, [SHARED])
    expect((await w.signIn(K1)).body).toEqual(AGAIN)
    await w.guardian(k1)
    w.pass(DAY + 1000)
    for (const cookie of [k1, k2]) expect([(await w.session(cookie)).status, (await w.session(cookie)).setCookie]).toEqual([200, null])
    expect([w.epoch(), w.kept()]).toEqual([0, lower(K2.proxy, SHARED)])
    w.broken.clear()
    expect((await w.session(k1)).setCookie).toContain('__Host-mamoru_session=')
  })

  test('two that agree at different blocks: the owners are kept at the lower one', async () => {
    const w = await both()
    w.broken.set('base-rpc2', { owners: [K2.proxy, SHARED], behind: 5 })
    await w.signIn(K1)
    expect([w.kept(), w.keptAt()]).toEqual([lower(K2.proxy, SHARED), 95])
  })

  test('providers behind from before a signer was added show the set its removal would leave: nothing is settled, nobody is signed out', async () => {
    const w = await both({ any: true })
    await w.signIn(K1)
    w.chain[8453] = { owners: [WALLET, K2.proxy, SHARED], nonce: 4n }
    const k1 = (await w.signIn(K1)).cookie!
    expect(w.keptAt()).toBe(110)
    w.h.db.raw.query('UPDATE account_owner_sets SET owners_json = ?').run(JSON.stringify([WALLET, K2.proxy, SHARED]))
    expect((await w.post('/signers/remove/prepare', { owner: WALLET }, { cookie: k1, hint: K1.credentialId })).status).toBe(200)
    late(w, [K2.proxy, SHARED])
    await w.guardian(k1)
    expect([w.epoch(), w.kept(), w.h.db.raw.query('SELECT state FROM account_owner_removals').get()]).toEqual([0, lower(WALLET, K2.proxy, SHARED), { state: 'named' }])
  })

  test('the kept set came back to what it was while a reader held an older answer: that answer ends nothing', async () => {
    const { w } = await open()
    const held = (await heldOf(w.h.db, w.id.accountKey))!
    // K1 went at 105 and was added again at 120, both seen by others; this one read at 110.
    await sessionsUnder(w.h.db, held, seen(105, K2.proxy), false)
    await sessionsUnder(w.h.db, (await heldOf(w.h.db, w.id.accountKey))!, seen(120, K2.proxy, SHARED), false)
    expect([await sessionsUnder(w.h.db, held, seen(110, K2.proxy), false), w.epoch(), w.kept(), w.keptAt()]).toEqual([1, 1, lower(K2.proxy, SHARED), 120])
  })

  test('two up to date win over one that is behind, whichever it is', async () => {
    for (const lagging of [1, 2, 3]) {
      const w = await both({ providers: 3 })
      await w.signIn(K2)
      removeK1(w)
      await w.signIn(K2)
      w.broken.set(`base-rpc${lagging}`, { owners: [K2.proxy, SHARED], behind: 10 })
      expect([(await w.signIn(K1)).body, (await w.signIn(K2)).status, w.epoch()]).toEqual([FAILED, 200, 1])
    }
  })

  test('a removal through Mamoru is settled only by two providers that are up to date', async () => {
    const { w, k1, k2 } = await open()
    const p = await w.post('/signers/remove/prepare', { owner: K2.proxy }, { cookie: k1, hint: K1.credentialId })
    // One of the two still shows K2 after the operator's receipt.
    w.answer((c) => (c.path === '/backup-owner' && w.broken.set('base-rpc2', { owners: [K2.proxy, SHARED], behind: 5 }), null))
    const done = await w.post('/signers/remove', { owner: K2.proxy, ...approval(K1, p.body) }, { cookie: k1 })
    expect([done.status, done.cookie, w.epoch()]).toEqual([200, null, 0])
    w.answer(null)
    w.broken.clear()
    await w.guardian(k1)
    expect([w.epoch(), w.kept(), w.keptAt(), (await w.session(k2)).status]).toEqual([1, lower(SHARED), 110, 401])
  })

  test('a panel read that is behind right after a removal does not sign out the device that approved it', async () => {
    const { w, k1 } = await open()
    const done = await removal(w, k1)
    late(w, [K2.proxy, SHARED])
    await w.guardian(done.cookie!)
    expect(w.kept()).toEqual(lower(SHARED))
    w.broken.clear()
    await w.guardian(done.cookie!)
    expect([w.epoch(), (await w.session(done.cookie!)).status]).toEqual([1, 200])
  })

  test('a signer removed through Mamoru and added again is kept by the next reader: removing it outside Mamoru ends the sessions', async () => {
    const w = await both({ any: true, owners: [WALLET, K2.proxy, SHARED] })
    const k1 = (await w.signIn(K1)).cookie!
    const p = await w.post('/signers/remove/prepare', { owner: WALLET }, { cookie: k1, hint: K1.credentialId })
    const cookie = (await w.post('/signers/remove', { owner: WALLET, ...approval(K1, p.body) }, { cookie: k1 })).cookie!
    expect([w.epoch(), w.kept()]).toEqual([1, lower(K2.proxy, SHARED)])
    w.chain[8453] = { owners: [WALLET, K2.proxy, SHARED], nonce: 5n }
    await w.guardian(cookie)
    expect(w.kept()).toEqual(lower(WALLET, K2.proxy, SHARED))
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 6n }
    await w.guardian(cookie)
    expect([w.epoch(), (await w.session(cookie)).status]).toEqual([2, 401])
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
    expect(await sessionsUnder(w.h.db, held, seen(120, K2.proxy), false)).toBe(1)
    // K1 is in this reading and was in the set it was compared with; a wallet added before it went is in it too.
    expect(await sessionsUnder(w.h.db, held, seen(119, WALLET, K2.proxy, SHARED), true)).toBeNull()
    // A reader decides nothing by it either: what the later one left.
    expect(await sessionsUnder(w.h.db, held, seen(119, WALLET, K2.proxy, SHARED), false)).toBe(1)
    expect([w.epoch(), w.kept(), w.keptAt()]).toEqual([1, lower(K2.proxy), 120])
  })

  test('the compare and set, on one reading of the row', async () => {
    const { w } = await open()
    const held = (await heldOf(w.h.db, w.id.accountKey))!
    expect(await sessionsUnder(w.h.db, held, seen(110, K2.proxy), true)).toBe(1)
    // Both late: a sign-in compares again with what is there, a reader answers it. Neither raises again.
    expect([await sessionsUnder(w.h.db, held, seen(109, K2.proxy), true), await sessionsUnder(w.h.db, held, seen(111, K2.proxy), false)]).toEqual([1, 1])
    // Two that add on one reading: the second compares with what the first one left, and finds the wallet gone.
    const at = (await heldOf(w.h.db, w.id.accountKey))!
    expect(await sessionsUnder(w.h.db, at, seen(120, K2.proxy, WALLET), true)).toBe(1)
    expect(await sessionsUnder(w.h.db, at, seen(130, K2.proxy, K3.proxy), true)).toBe(2)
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

  test('D1 refuses a second name in each of the four places, whatever the Worker in front checked; the same one again is no second name', async () => {
    const w = await both({ live: false })
    w.recovery(K3)
    const raw = w.h.db.raw
    const user = (raw.query('SELECT user_id FROM accounts').get() as { user_id: string }).user_id
    const other = '11111111-1111-4111-8111-111111111111'
    raw.query("INSERT INTO users (user_id, email, created_at) VALUES (?, NULL, 'x')").run(other)
    const NEW = 'bmV3LWNyZWRlbnRpYWwtaWQtMQ'
    const account = (key: string, userId: string, credentialId: string, chainId = 8453) =>
      raw
        .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test)
          SELECT ?, ?, ?, ?, owners_json, ?, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test FROM accounts WHERE account_key = ?`)
        .run(key, userId, chainId, `0x5a7e${key.length.toString(16).padStart(36, '0')}`, credentialId, w.id.accountKey)
    const pending = (userId: string, credentialId: string) =>
      raw
        .query("INSERT INTO onboarding_pending (user_id, account_key, passkey_credential_id, passkey_x, passkey_y, env, verified_at, expires_at) VALUES (?, 'k', ?, 'x', 'y', 'beta', 'x', 'x') ON CONFLICT DO NOTHING RETURNING user_id")
        .all(userId, credentialId)
    const second = (key: string, proxy: string, credentialId: string) =>
      raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, 'x', 'y', 'x') ON CONFLICT(account_key, proxy) DO UPDATE SET credential_id = excluded.credential_id").run(key, proxy, credentialId)
    const recovery = (credentialId: string) => {
      const nonce = crypto.randomUUID().replaceAll('-', '').padEnd(43, 'n')
      raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at) VALUES (?, 'other', 'x', 0)").run(nonce)
      return () => raw.query("UPDATE guardian_recovery_challenges SET new_owner = '0x5a7e', credential_id = ? WHERE nonce = ?").run(credentialId, nonce)
    }
    const TAKEN = 'UNIQUE constraint failed'
    for (const id of [K1.credentialId, K2.credentialId, K3.credentialId]) {
      expect(() => account('other', other, id)).toThrow(TAKEN)
      expect(pending(other, id)).toEqual([])
      expect(() => second('other', '0x5a7e01', id)).toThrow(TAKEN)
      expect(recovery(id)).toThrow(TAKEN)
      // Nor by a change of a row that is there.
      if (id !== K1.credentialId) expect(() => raw.query('UPDATE accounts SET passkey_credential_id = ? WHERE account_key = ?').run(id, w.id.accountKey)).toThrow(TAKEN)
      if (id !== K2.credentialId) {
        expect(() => second(w.id.accountKey, K2.proxy.toLowerCase(), id)).toThrow(TAKEN)
        expect(() => raw.query('UPDATE second_passkeys SET credential_id = ?').run(id)).toThrow(TAKEN)
      }
    }
    expect(raw.query('SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM onboarding_pending) AS pending, (SELECT COUNT(*) FROM second_passkeys) AS second').get()).toEqual({ accounts: 1, pending: 0, second: 1 })
    // What the Workers write every day: the account's row on another network, its second passkey recorded again or with the
    // id corrected, a sign-up that proves its second method, a recovery that names someone new.
    account(`${w.id.accountKey}@143`, user, K1.credentialId, 143)
    second(w.id.accountKey, K2.proxy.toLowerCase(), K2.credentialId)
    second(w.id.accountKey, K2.proxy.toLowerCase(), 'Y29ycmVjdGVkLWNyZWRlbnRpYWw')
    expect(pending(other, NEW)).toEqual([{ user_id: other }])
    account('other', other, NEW)
    expect(recovery('YW5vdGhlci1uZXctb25lLWlk')).not.toThrow()
    expect(raw.query(auditQuery()).all()).toEqual([])
  })

  test('the id of a second passkey that has signed in never changes, even to one nobody names; until then it can be corrected', async () => {
    const w = await both()
    const raw = w.h.db.raw
    const FREE = 'bm9ib2R5LW5hbWVzLXRoaXMtb25l'
    const upsert = (credentialId: string) =>
      raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, 'x', 'y', 'x') ON CONFLICT(account_key, proxy) DO UPDATE SET credential_id = excluded.credential_id").run(w.id.accountKey, K2.proxy.toLowerCase(), credentialId)
    upsert(FREE)
    upsert(K2.credentialId)
    expect((await w.signIn(K2)).status).toBe(200)
    expect(raw.query('SELECT verified_at IS NOT NULL AS v FROM second_passkeys').get()).toEqual({ v: 1 })
    expect(() => upsert(FREE)).toThrow('UNIQUE constraint failed')
    expect(() => raw.query('UPDATE second_passkeys SET credential_id = ?').run(FREE)).toThrow('UNIQUE constraint failed')
    // The same id again, its counter and its next sign-in are no change of the id.
    upsert(K2.credentialId)
    const again = await w.signIn(K2, { signCount: 9 })
    expect([again.status, raw.query('SELECT credential_id, sign_count FROM second_passkeys').get()]).toEqual([200, { credential_id: K2.credentialId, sign_count: 9 }])
    // Over HTTP, as before: recorded already.
    expect((await w.post('/second-passkey', { credentialId: FREE, x: K2.x, y: K2.y }, { cookie: again.cookie! })).body.code).toBe('SECOND_PASSKEY_NOT_CONFIRMED')
  })

  test('recorded by someone else between the look and the write: the same refusal, and nothing kept; the first passkey added as its own owner is no second name', async () => {
    const w = await both({ live: false })
    w.h.db.raw.exec('DELETE FROM second_passkeys')
    const cookie = (await w.signIn(K1)).cookie!
    const record = (k: typeof K2) => w.post('/second-passkey', { credentialId: k.credentialId, x: k.x, y: k.y }, { cookie })
    // The write D1 will refuse: the look before it found nobody.
    const prepare = w.h.db.prepare.bind(w.h.db)
    w.h.db.prepare = (sql) => {
      if (sql.startsWith('INSERT INTO second_passkeys')) {
        w.h.db.prepare = prepare
        w.second(K2, 'other')
      }
      return prepare(sql)
    }
    const r = await record(K2)
    expect([r.status, r.body.code]).toEqual([409, 'SECOND_PASSKEY_NOT_CONFIRMED'])
    expect(w.h.db.raw.query('SELECT account_key FROM second_passkeys').all()).toEqual([{ account_key: 'other' }])
    // Added as an owner of its own (RCS-16): the account names it already, so it is recorded and there is no second row.
    w.chain[8453] = { owners: [K1.proxy, SHARED], nonce: 5n }
    expect((await record(K1)).body).toEqual({ ok: true, proxy: K1.proxy })
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM second_passkeys').get()).toEqual({ n: 1 })
  })

  test('without the table of second passkeys, a sign-up works as before', async () => {
    const w = world()
    w.unguarded()
    w.h.db.raw.exec('DROP TABLE second_passkeys')
    await w.open()
    expect(w.id.accountKey).not.toBe('')
  })

  test('the query in the header of migration 0056 finds an id that is named twice, and only that one', async () => {
    const w = await both({ live: false })
    const query = auditQuery()
    // It runs before the migration: nothing in it comes from there.
    expect(query).not.toContain('credential_names')
    // The account's Monad row carries the same passkey: one account, named once.
    w.monad([SHARED])
    w.recovery(K3)
    const twice = () => (w.h.db.raw.query(query).all() as { credential_id: string }[]).map((r) => r.credential_id)
    expect(twice()).toEqual([])
    w.unguarded()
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
