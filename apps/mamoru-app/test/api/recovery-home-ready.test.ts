import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import type { RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import type { AccountContext, Address } from '@mamoru/domain'
import { settleOwnerSet } from '../../src/api/accounts/owner-set.ts'
import { keptForRemoval } from '../../src/api/accounts/session-owners.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { LINK_MAX_ATTEMPTS } from '../../src/api/auth/rate-limit.ts'
import type { Db, DbStatement } from '../../src/api/env.ts'
import { credentialFree, nameNewPasskey, RECOVERED_OWNER_CHECK_MS, recoveredSeen, unboundFinishedRecovery } from '../../src/api/recovery/binding.ts'
import { homeReady } from '../../src/api/recovery/state.ts'
import { approval, K1, K2, K3, SHARED, world, type Key } from './second-passkey-world.ts'

// otto/mamoru#613 (spec 018 RC-31 to RC-34, T3), the Worker's side of the end of a recovery: the operator says it is home
// ready or bound (POST /api/internal/recovery-state), and that alone binds the account to the new passkey K3 and ends what
// the lost signers left. How the operator decides it is in guardian-recovery-gate.test.ts of the operator.

const FAILED = { error: 'Sign-in failed.', code: 'AUTH_SIGNIN_FAILED' }
const WALLET = getAddress(`0x5a7e${'cc'.repeat(18)}`) as Address

/** An account of K1 (and K2) with a recovery to K3 that ran: the home's one owner is K3. */
async function recovered(o: { owners?: Address[] } = {}) {
  const w = world()
  await w.open([K2.proxy, SHARED])
  w.second()
  w.flag('second_passkey_live')
  w.flag('approve_any_passkey')
  w.recovery(K3)
  const after = () => (w.chain[8453] = { owners: o.owners ?? [K3.proxy], nonce: 9n })
  return { w, after, raw: w.h.db.raw }
}
type World = Awaited<ReturnType<typeof recovered>>['w']
const bound = (w: World) => w.h.db.raw.query('SELECT credential_id FROM guardian_recovery_challenges WHERE bound_at IS NOT NULL').values().flat()
const rows = (w: World, table: string) => (w.h.db.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
const accountOf = (w: World) => w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow

describe('home ready, told by the operator', () => {
  test('RCS-44: until it is told, the chain showing K3 is not enough; with the finalize gone K1 still signs in', async () => {
    const { w, after } = await recovered()
    after()
    const k3 = await w.signIn(K3)
    const unknown = await w.signIn(K3, { as: 'dW5rbm93bi1jcmVkZW50aWFs' })
    expect([k3.status, k3.body, k3.cost]).toEqual([401, FAILED, unknown.cost])
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 8n }
    expect([(await w.signIn(K1)).status, (await w.signIn(K2)).status, (await w.signIn(K3)).status]).toEqual([200, 200, 401])
    expect([bound(w), rows(w, 'second_passkeys')]).toEqual([[], 1])
  })

  test("RCS-45: before K3 signs in, K1's session is refused, its support link is spent, and K1 and K2 sign in no more", async () => {
    const { w, after } = await recovered()
    const k1 = (await w.signIn(K1)).cookie!
    const k2 = (await w.signIn(K2)).cookie!
    const { link } = await w.support(K3, { as: 'dW5rbm93bi1jcmVkZW50aWFs' })
    expect((await w.session(k1)).status).toBe(200)
    after()
    expect(await w.told(K3, 'home_ready')).toEqual({ status: 200, body: { state: 'home_ready' } })
    for (const cookie of [k1, k2, w.id.cookie]) expect((await w.session(cookie)).status).toBe(401)
    expect(w.links()).toEqual([{ used: 0, attempts: LINK_MAX_ATTEMPTS }])
    expect((await w.support(K1, { link })).cookie).toBeNull()
    for (const k of [K1, K2]) expect((await w.signIn(k)).body).toEqual(FAILED)
    expect([bound(w), w.epoch(), w.kept()]).toEqual([[K3.credentialId], 1, [K3.proxy.toLowerCase()]])
  })

  test('providers that are both behind the finalize do not bring K1 back, nor end the session K3 opened', async () => {
    const { w, after } = await recovered()
    after()
    await w.told(K3, 'home_ready', { over: { block: 120 } })
    expect(w.keptAt()).toBe(120)
    // At block 100, from before it.
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 8n }
    for (const k of [K1, K2]) expect((await w.signIn(k)).cookie).toBeNull()
    expect([w.epoch(), w.kept(), w.keptAt()]).toEqual([1, [K3.proxy.toLowerCase()], 120])
  })

  test('a reader that saw a later block first does not keep the end from happening, and its block stays', async () => {
    const { w, after } = await recovered()
    const k1 = (await w.signIn(K1)).cookie!
    after()
    w.h.db.raw.query('UPDATE accounts SET session_owners_block = 130').run()
    expect((await w.told(K3, 'bound', { over: { block: 120 } })).status).toBe(200)
    expect([w.epoch(), w.kept(), w.keptAt(), (await w.session(k1)).status]).toEqual([1, [K3.proxy.toLowerCase()], 130, 401])
  })

  test('RCS-30: K3 signs in and withdraws; the context the operator gets still names the passkey and the owners of the creation', async () => {
    const { w, after } = await recovered()
    after()
    await w.told(K3)
    const s = await w.signIn(K3, { signCount: 3 })
    expect([s.status, s.body.accountKey]).toEqual([200, w.id.accountKey])
    expect((await w.session(s.cookie!)).status).toBe(200)
    const p = await w.post('/transfer/prepare', { to: WALLET, amountUsdc: '1000000' }, { hint: K3.credentialId, cookie: s.cookie! })
    const ownerTx = p.body.ownerTx as { prepareId: string; safeTxHash: string; credentialIds: string[] }
    expect([p.status, ownerTx.credentialIds]).toEqual([200, [K3.credentialId]])
    const sent = await w.post('/transfer', approval(K3, ownerTx), { cookie: s.cookie! })
    expect([sent.status, sent.body.by]).toEqual([200, K3.proxy])
    const ctx: AccountContext = w.calls.at(-1)!.ctx
    expect([ctx.passkey.x, ctx.owners, ctx.approver]).toEqual([K1.x, [SHARED], { x: K3.x, y: K3.y }])
    // K3's counter is its own, and the account's row still says what it said of K1.
    const row = accountOf(w)
    expect([row.passkey_credential_id, row.passkey_x, row.passkey_sign_count ?? 0]).toEqual([K1.credentialId, K1.x, 0])
    expect((await w.signIn(K3, { signCount: 3 })).status).toBe(401)
    expect((await w.signIn(K3, { signCount: 4 })).status).toBe(200)
  })

  test('RC-33: the rows of signers that are no longer owners go, and the owner set is K3 alone, which the next add builds on', async () => {
    const { w, after, raw } = await recovered()
    const key = w.id.accountKey
    raw.query("INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, ?, 'named', 'x', 'x')").run(key, K2.proxy, JSON.stringify([K2.proxy, SHARED]))
    raw.query("INSERT INTO passkey_backup_acks (account_key, credential_id, acked_at) VALUES (?, ?, 'x')").run(key, K1.credentialId)
    // Another account's rows are not this one's to drop.
    w.second(passkeyOf(K1), 'other')
    after()
    await w.told(K3)
    expect(raw.query('SELECT account_key FROM second_passkeys').values()).toEqual([['other']])
    expect([rows(w, 'account_owner_removals'), rows(w, 'passkey_backup_acks')]).toEqual([0, 0])
    expect(raw.query('SELECT backup, backup_kind, owners_json, home_tx FROM account_owner_sets WHERE account_key = ?').get(key)).toEqual({ backup: K3.proxy, backup_kind: 'passkey', owners_json: JSON.stringify([K3.proxy]), home_tx: null })
    expect(await settleOwnerSet(w.h.env, w.chainFetch, accountOf(w), 'x')).toEqual({ state: 'settled', owners: [K3.proxy], backup: K3.proxy })
    // With a wallet added since, the panel still says which of the two is the passkey.
    const s = await w.signIn(K3)
    raw.query("UPDATE account_owner_sets SET backup = ?, backup_kind = 'wallet', owners_json = ? WHERE account_key = ?").run(WALLET, JSON.stringify([WALLET, K3.proxy]), key)
    w.chain[8453] = { owners: [WALLET, K3.proxy], nonce: 10n }
    expect((await w.guardian(s.cookie!)).body).toMatchObject({ ownerKinds: { [WALLET.toLowerCase()]: 'wallet', [K3.proxy.toLowerCase()]: 'passkey' }, unusableOwners: [] })
  })

  test('an account that had no owner set of its own gets one', async () => {
    const w = world()
    await w.open([SHARED])
    w.flag('second_passkey_live')
    w.recovery(K3)
    w.chain[8453] = { owners: [K3.proxy], nonce: 9n }
    expect((await w.told(K3)).status).toBe(200)
    expect(w.h.db.raw.query('SELECT backup, owners_json FROM account_owner_sets').all()).toEqual([{ backup: K3.proxy, owners_json: JSON.stringify([K3.proxy]) }])
  })

  test('told again, or `bound` after `home_ready`, it touches nothing K3 did since', async () => {
    const { w, after, raw } = await recovered()
    after()
    // Two at once, as an operator that restarts sends them.
    expect((await Promise.all([w.told(K3, 'home_ready'), w.told(K3, 'home_ready')])).map((r) => r.status)).toEqual([200, 200])
    expect(w.epoch()).toBe(1)
    const s = await w.signIn(K3)
    const at = w.now().toISOString()
    // K3 adds K2 again.
    w.chain[8453] = { owners: [K2.proxy, K3.proxy], nonce: 10n }
    raw.query('DELETE FROM account_owner_sets').run()
    w.second()
    w.pass(60_000)
    expect(await w.told(K3, 'bound')).toEqual({ status: 200, body: { state: 'bound' } })
    expect([(await w.session(s.cookie!)).status, w.epoch(), rows(w, 'second_passkeys')]).toEqual([200, 1, 1])
    expect(raw.query('SELECT backup FROM account_owner_sets').get()).toEqual({ backup: K2.proxy })
    expect(raw.query('SELECT bound_at FROM guardian_recovery_challenges').get()).toEqual({ bound_at: at })
    expect((await w.signIn(K2)).status).toBe(200)
  })

  /** The database, with what runs right before a batch is sent, and how many were. */
  const batching = (w: World, before: () => Promise<unknown> = async () => {}) => {
    const db = w.h.env.DB as Db
    const seen = { batches: 0 }
    const watched: Db = { prepare: (q) => db.prepare(q), batch: async (s) => (seen.batches++, await before(), db.batch(s)) }
    return { watched, seen }
  }
  const word = (w: World, state: RecoveryStateMessage['state'] = 'bound'): RecoveryStateMessage => ({ accountKey: w.id.accountKey, chainId: 8453, safe: w.address, newOwner: K3.proxy, state, block: 100 })

  test('two words that both read it unbound: the second one changes nothing, not even what K3 did in between', async () => {
    const { w, after, raw } = await recovered()
    after()
    let k3 = ''
    const { watched, seen } = batching(w, async () => {
      expect(await homeReady(w.h.env.DB, word(w, 'home_ready'), 'first')).toBe(true)
      k3 = (await w.signIn(K3)).cookie!
      raw.query('DELETE FROM account_owner_sets').run()
      w.second()
    })
    expect(await homeReady(watched, word(w), 'second')).toBe(true)
    expect([seen.batches, w.epoch(), rows(w, 'second_passkeys')]).toEqual([1, 1, 1])
    expect(raw.query('SELECT bound_at FROM guardian_recovery_challenges').get()).toEqual({ bound_at: 'first' })
    expect(raw.query('SELECT backup FROM account_owner_sets').get()).toEqual({ backup: K2.proxy })
    expect((await w.session(k3)).status).toBe(200)
  })

  test('told again once it is bound: answered from the one read, with nothing written', async () => {
    const { w, after } = await recovered()
    after()
    await w.told(K3, 'home_ready')
    const { watched, seen } = batching(w)
    expect(await homeReady(watched, word(w), 'again')).toBe(true)
    expect(seen.batches).toBe(0)
  })

  test('with second passkeys off too: K3 signs in once it is told and not before, and a later look at the owners binds nothing by itself', async () => {
    const { w, after, raw } = await recovered()
    w.flag('approve_any_passkey', false)
    w.flag('second_passkey_live', false)
    after()
    const kept = () => raw.query('SELECT bound_at, checked_at FROM guardian_recovery_challenges').get()
    expect((await w.signIn(K3)).body).toEqual(FAILED)
    const { nonce } = raw.query('SELECT nonce FROM guardian_recovery_challenges').get() as { nonce: string }
    await recoveredSeen(w.h.env.DB, nonce, w.now().toISOString())
    expect(kept()).toEqual({ bound_at: null, checked_at: null })
    expect((await w.signIn(K3)).body).toEqual(FAILED)
    const at = w.now().toISOString()
    await w.told(K3)
    expect((await w.signIn(K3)).status).toBe(200)
    w.pass(RECOVERED_OWNER_CHECK_MS + 1)
    expect((await w.signIn(K3)).status).toBe(200)
    expect(kept()).toEqual({ bound_at: at, checked_at: w.now().toISOString() })
  })

  /** `then` runs once, right after the first statement that contains `text` was answered. */
  const afterStatement = (w: World, text: string, then: () => Promise<unknown>) => {
    const db = w.h.env.DB as Db
    const seen = { ran: 0 }
    const watch = (s: DbStatement): DbStatement => {
      const answered = async <T>(p: Promise<T>): Promise<T> => {
        const out = await p
        if (!seen.ran++) await then()
        return out
      }
      return { bind: (...v) => watch(s.bind(...v)), first: () => answered(s.first()), all: () => answered(s.all()), run: () => answered(s.run()) } as DbStatement
    }
    w.h.env.DB = { prepare: (q) => (q.includes(text) ? watch(db.prepare(q)) : db.prepare(q)), batch: (s) => db.batch(s) }
    return seen
  }

  test('with second passkeys off, a home ready that lands once the first passkey was found to count ends the session it opens', async () => {
    // A support link is spent in between, and a home ready closes the ones still open: only one that is spent goes on.
    for (const [door, decided] of [['sign-in', 'AS replaced'], ['support link', 'RETURNING token_hash']] as const) {
      const { w, after } = await recovered()
      w.flag('second_passkey_live', false)
      after()
      const seen = afterStatement(w, decided, async () => expect((await w.told(K3)).status).toBe(200))
      const { cookie } = door === 'sign-in' ? await w.signIn(K1) : await w.support(K1)
      expect([door, seen.ran > 0, w.epoch()]).toEqual([door, true, 1])
      expect([door, (await w.session(cookie!)).status]).toEqual([door, 401])
      // The one it was told for is not held back by it.
      expect((await w.session((await w.signIn(K3)).cookie!)).status).toBe(200)
    }
  })

  test('with second passkeys off, a session opened once the epoch had gone up before is good, through either door', async () => {
    const { w, raw } = await recovered()
    w.flag('second_passkey_live', false)
    raw.query('UPDATE accounts SET session_epoch = 3').run()
    for (const { cookie } of [await w.signIn(K1), await w.support(K1)]) expect((await w.session(cookie!)).status).toBe(200)
  })

  test('with second passkeys off, a recovered passkey that the next recovery replaces while it signs in gets no session that lasts', async () => {
    const { w, after } = await recovered()
    w.flag('second_passkey_live', false)
    after()
    await w.told(K3)
    w.pass(8 * 86_400_000)
    w.recovery(K2)
    const seen = afterStatement(w, 'ORDER BY bound_at DESC LIMIT 1', async () => expect((await w.told(K2)).status).toBe(200))
    const { cookie } = await w.signIn(K3)
    expect([seen.ran > 0, w.epoch(), (await w.session(cookie!)).status]).toEqual([true, 2, 401])
  })

  test('all of it or nothing: a statement that fails leaves the account as it was, and the next word applies it', async () => {
    const { w, after, raw } = await recovered()
    const k1 = (await w.signIn(K1)).cookie!
    after()
    raw.exec("CREATE TRIGGER broken BEFORE UPDATE OF bound_at ON guardian_recovery_challenges BEGIN SELECT RAISE(ABORT, 'no'); END")
    expect((await w.told(K3)).status).toBe(500)
    expect([bound(w), w.epoch(), rows(w, 'second_passkeys')]).toEqual([[], 0, 1])
    raw.exec('DROP TRIGGER broken')
    expect((await w.told(K3)).status).toBe(200)
    expect([bound(w), w.epoch(), (await w.session(k1)).status]).toEqual([[K3.credentialId], 1, 401])
  })

  test('a later recovery takes over; the word of the earlier one no longer counts', async () => {
    const { w, after } = await recovered()
    after()
    await w.told(K3)
    w.pass(8 * 86_400_000)
    // K2 was dropped with the first recovery, so it may be the next one's new passkey.
    w.recovery(K2)
    w.chain[8453] = { owners: [K2.proxy], nonce: 12n }
    const k3 = (await w.signIn(K3)).cookie
    expect(k3).toBeNull()
    expect((await w.told(K2)).status).toBe(200)
    expect(bound(w)).toEqual([K2.credentialId])
    expect((await w.told(K3)).status).toBe(404)
    expect([bound(w), (await w.signIn(K2)).status]).toEqual([[K2.credentialId], 200])
  })
})

describe('which recovery it binds', () => {
  /** A challenge of the account that names K3's key, prepared `later` ms after now, with a credential id and a nonce of its own. */
  const alsoNames = (w: World, nonce: string, credentialId: string, later: number, newOwner: string | null = K3.proxy) =>
    w.h.db.raw
      .query("INSERT INTO guardian_recovery_challenges (nonce, account_key, guardian, new_owner, credential_id, passkey_x, passkey_y, issued_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'x', ?, ?)")
      .run(nonce, w.id.accountKey, WALLET, newOwner, credentialId, K3.x, K3.y, w.now().getTime() + later, w.now().getTime() + later)
  const NOT_K3 = 'YW5vdGhlci1jcmVkZW50aWFs'
  const nonceOf = (w: World) => (w.h.db.raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE credential_id = ?').get(K3.credentialId) as { nonce: string }).nonce

  test('one that a later recovery overtook between the look and the batch: not bound, nothing written, and the operator is told so', async () => {
    const w = world()
    await w.open([SHARED])
    w.flag('second_passkey_live')
    w.recovery(K3)
    w.pass(8 * 86_400_000)
    w.recovery(K2)
    let k2 = ''
    const db = w.h.env.DB as Db
    const overtaken: Db = {
      prepare: (q) => db.prepare(q),
      batch: async (s) => {
        w.chain[8453] = { owners: [K2.proxy], nonce: 12n }
        expect((await w.told(K2)).status).toBe(200)
        k2 = (await w.signIn(K2)).cookie!
        return db.batch(s)
      },
    }
    expect(await homeReady(overtaken, { accountKey: w.id.accountKey, chainId: 8453, safe: w.address, newOwner: K3.proxy, state: 'bound', block: 100 }, 'late')).toBe(false)
    expect([bound(w), w.epoch(), w.kept(), (await w.session(k2)).status]).toEqual([[K2.credentialId], 1, [K2.proxy.toLowerCase()], 200])
  })

  test('two challenges for the same key: the one the operator relayed, not the latest', async () => {
    const { w, after } = await recovered()
    alsoNames(w, 'later'.padEnd(43, '0'), NOT_K3, 60_000)
    after()
    expect((await w.told(K3, 'home_ready', { over: { nonce: nonceOf(w) } })).status).toBe(200)
    expect([bound(w), (await w.signIn(K3)).status]).toEqual([[K3.credentialId], 200])
    // The other one names a passkey that signs in already: it holds back no next recovery.
    const c = { env: w.h.env, var: { now: w.now, chainFetch: w.chainFetch } } as unknown as Parameters<typeof unboundFinishedRecovery>[0]
    expect(await unboundFinishedRecovery(c, accountOf(w))).toBe(false)
    expect((await w.told(K3, 'bound', { over: { nonce: nonceOf(w) } })).status).toBe(200)
    expect(bound(w)).toEqual([K3.credentialId])
  })

  test('a retry took the name of the one that ran: the row with its credential, whatever else names the key since', async () => {
    const { w, after, raw } = await recovered()
    const ran = nonceOf(w)
    raw.query('UPDATE guardian_recovery_challenges SET new_owner = NULL').run()
    alsoNames(w, 'retry'.padEnd(43, '0'), K3.credentialId, 60_000)
    alsoNames(w, 'later'.padEnd(43, '0'), NOT_K3, 120_000)
    after()
    expect((await w.told(K3, 'bound', { over: { nonce: ran } })).status).toBe(200)
    expect([bound(w), (await w.signIn(K3)).status]).toEqual([[K3.credentialId], 200])
  })

  // otto/mamoru#613: the two prepares as the route writes them (binding.ts nameNewPasskey), not as a test would.
  test('a person who asked twice with the same new passkey signs in with it, whichever of the two ran, and whatever names the key after', async () => {
    // The third is of another credential: the one that ran, and only then, names it.
    for (const ran of [0, 1, 2]) {
      const { w, after, raw } = await recovered()
      raw.query('DELETE FROM guardian_recovery_challenges').run()
      const nonces = ['once', 'again'].map((n) => n.padEnd(43, '0'))
      for (const [i, nonce] of nonces.entries()) {
        const at = w.now().getTime() + i * 60_000
        raw.query("INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, used_at) VALUES (?, ?, 'x', ?, ?)").run(nonce, w.id.accountKey, at, at)
        expect(await credentialFree(w.h.db as Db, w.id.accountKey, K3.credentialId, nonce)).toBe(true)
        expect(await nameNewPasskey(w.h.db as Db, w.id.accountKey, nonce, { guardian: WALLET, newOwner: K3.proxy, credentialId: K3.credentialId, x: K3.x, y: K3.y, prepareId: `${i}` })).toBe(true)
      }
      // One row names the credential, so the sign-in never finds it twice.
      expect(raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE credential_id = ? AND new_owner IS NOT NULL').values(K3.credentialId)).toEqual([[nonces[1]!]])
      nonces.push('later'.padEnd(43, '0'))
      alsoNames(w, nonces[2]!, NOT_K3, 120_000)
      after()
      expect([ran, (await w.signIn(K3)).status]).toEqual([ran, 401])
      const written = () => raw.query('SELECT nonce, new_owner IS NOT NULL AS named, checked_at IS NOT NULL AS checked FROM guardian_recovery_challenges ORDER BY used_at').values()
      const names = (checked: number) => [[nonces[0]!, 0, 0], [nonces[1]!, 1, checked], [nonces[2]!, 1, 0]]
      expect([ran, written()]).toEqual([ran, names(0)])
      expect((await w.told(K3, 'bound', { over: { nonce: nonces[ran]! } })).status).toBe(200)
      const row = () => raw.query('SELECT nonce FROM guardian_recovery_challenges WHERE bound_at IS NOT NULL').values()
      expect([ran, row(), bound(w)]).toEqual([ran, [[nonces[ran === 2 ? 2 : 1]!]], [ran === 2 ? NOT_K3 : K3.credentialId]])
      if (ran === 2) {
        expect((await w.signIn(K3)).status).toBe(401)
        continue
      }
      // The first nonce's row names no key any more, so for that one the passkey comes from the row that does.
      expect([ran, written()]).toEqual([ran, names(0)])
      expect([ran, (await w.signIn(K3)).status, (await w.signIn(K3)).status, bound(w)]).toEqual([ran, 200, 200, [K3.credentialId]])
    }
  })

  test('a nonce of no challenge, or none at all: the latest that names the key', async () => {
    for (const over of [{}, { nonce: 'of-nothing' }]) {
      const { w, after } = await recovered()
      after()
      expect((await w.told(K3, 'bound', { over })).status).toBe(200)
      expect(bound(w)).toEqual([K3.credentialId])
    }
  })

  test('the owners are not taken as seen: the first sign-in reads them, and a home that does not show K3 opens nothing', async () => {
    const { w, raw } = await recovered()
    expect((await w.told(K3)).status).toBe(200)
    expect(raw.query('SELECT checked_at FROM guardian_recovery_challenges').get()).toEqual({ checked_at: null })
    // The home still has the owners of before.
    expect((await w.signIn(K3)).status).toBe(401)
    w.chain[8453] = { owners: [K3.proxy], nonce: 9n }
    const s = await w.signIn(K3)
    expect([s.status, s.cost.reads.length > 0]).toEqual([200, true])
  })
})

describe('who may say it', () => {
  test('only the operator, about this body, now; nothing is written otherwise', async () => {
    const { w, after } = await recovered()
    after()
    const other = JSON.stringify({ accountKey: w.id.accountKey, chainId: 8453, safe: w.address, newOwner: K2.proxy, state: 'bound', block: 100 })
    for (const o of [{ secret: 'another-secret' }, { sent: other }, { late: 61 }, { late: -61 }]) expect((await w.told(K3, 'bound', o)).status).toBe(401)
    expect((await w.told(K3, 'bound', { origin: 'https://example.com' })).status).toBe(403)
    const { OPERATOR_SECRET, ...none } = w.h.env
    const unset = await w.h.app.request('https://app.mamoru.lol/api/internal/recovery-state', { method: 'POST', body: other, headers: { origin: 'https://app.mamoru.lol' } }, none as typeof w.h.env)
    expect([unset.status, typeof OPERATOR_SECRET]).toEqual([401, 'string'])
    expect([bound(w), w.epoch()]).toEqual([[], 0])
  })

  test('only of the chain where the homes of this Worker are, even for an account it keeps on another', async () => {
    const { w, after, raw } = await recovered()
    after()
    raw.query('UPDATE accounts SET chain_id = 143').run()
    expect(await w.told(K3, 'bound', { over: { chainId: 143 } })).toMatchObject({ status: 404, body: { code: 'RECOVERY_UNKNOWN' } })
    expect([bound(w), w.epoch()]).toEqual([[], 0])
  })

  test('a word about no recovery of this account is refused, and so is one that is not a word', async () => {
    const { w, after } = await recovered()
    after()
    for (const over of [{ newOwner: K2.proxy }, { accountKey: 'other' }, { safe: WALLET }, { chainId: 143 }]) expect(await w.told(K3, 'bound', { over })).toMatchObject({ status: 404, body: { code: 'RECOVERY_UNKNOWN' } })
    for (const over of [{ state: 'done' }, { newOwner: 'x' }, { block: undefined }, { block: 0 }, { block: '100' }, { nonce: '' }, { nonce: 7 }, { nonce: 'n'.repeat(201) }]) expect((await w.told(K3, 'bound', { over })).status).toBe(400)
    // Named by a prepare that was never spent: no recovery ran with it.
    w.h.db.raw.query('UPDATE guardian_recovery_challenges SET used_at = NULL').run()
    expect((await w.told(K3)).status).toBe(404)
    expect([bound(w), w.epoch()]).toEqual([[], 0])
  })
})

test('RC-38: what the operator says of an account held by others reaches the panel as it came', async () => {
  const { w } = await recovered()
  const cookie = (await w.signIn(K1)).cookie!
  w.answer((c) => (c.path === '/guardian' ? { status: 200, body: { state: 'deployed', chainId: 8453, safe: w.address.toLowerCase(), owners: [WALLET.toLowerCase()], heldByOthers: true } } : null))
  expect((await w.guardian(cookie)).body).toMatchObject({ heldByOthers: true, unusableOwners: [WALLET.toLowerCase()] })
})

test('flags that cannot be read: a removal is not prepared; when they fail only once the operator prepared it, it is named all the same (#613, a finding left by T2)', async () => {
  const { w } = await recovered()
  w.fail(/FROM ops_flag_changes/)
  const p = await w.post('/signers/remove/prepare', { owner: K2.proxy })
  expect([p.status, p.body.code, await keptForRemoval(w.h.db, accountOf(w), K2.proxy)]).toEqual([503, 'SIGNER_NOT_READ', []])
  w.fail(null)
  expect([rows(w, 'account_owner_removals'), (await keptForRemoval(w.h.db, accountOf(w), K2.proxy)).length]).toEqual([0, 1])
})

/** The same key under another account's name. */
function passkeyOf(k: Key): Key {
  return { ...k, credentialId: `${k.credentialId}-other` }
}
