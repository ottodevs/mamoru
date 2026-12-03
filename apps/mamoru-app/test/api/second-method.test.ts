// otto/mamoru#495: a new account proves a second method (recovery file or own wallet) before it exists. Its Safe is
// created with owners [passkey signer, backup], threshold 1, and no address is answered before the backup is proven.
// The /ops flag second_method_required (D1, scoped by env) makes that the only way to create an account; off, onboarding
// is as before.
import { describe, expect, test } from 'bun:test'
import { getAddress, hexToBigInt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { OwnerPending, OwnerResponse, SecondMethodChallenge, SessionView, SignInChallenge } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { accountSetup, counterfactualAddress, type RecoveryKit } from '@mamoru/account/recovery'
import { liveAccountFromContext } from '@mamoru/account/live'
import { ownerStateOf } from '@mamoru/account/one-auth'
import { webAuthnSigner } from '@mamoru/account/safe'
import { accountOwners, counterfactualAccount, passkeySigner, saltNonceOf } from '../../src/api/onboarding/account.ts'
import { accountContext } from '../../src/api/accounts/operator.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { harness, PASSKEY_A, PASSKEY_B, possessionProof, register, registrationProof, sessionCookie } from './helpers.ts'

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const BACKUP = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const OTHER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
type H = ReturnType<typeof harness>
/** A flip of second_method_required as /ops writes it: `scope` null = carry the previous one (none = everyone). */
function flag(h: H, enabled: boolean, scope: string | null = null) {
  h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('second_method_required', ?, 'test', 'test', '2026-09-26T00:00:00Z', ?)").run(enabled ? 1 : 0, scope)
}
/** A harness with the flag on for everyone. */
function on(now?: () => Date): H {
  const h = harness(now)
  flag(h, true, '*')
  return h
}
const code = async (r: Response) => ((await r.json()) as { code?: string }).code

const count = (h: H, table: string) => (h.db.raw.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n
const rowOf = (h: H, accountKey: string) => h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(accountKey) as AccountRow

async function pending(h: H, passkey = PASSKEY_A, cookie?: string) {
  const res = await register(h, passkey, { ...(cookie ? { cookie } : {}), body: (b) => ({ ...b, secondMethod: true }) })
  return res
}

async function challenge(h: H, cookie: string, addr: string = BACKUP.address, kind = 'wallet') {
  return h.post('/api/onboarding/second-method/challenge', { address: addr, kind }, { cookie })
}

/** The whole second step: challenge for `signer`'s address, signed by `signer`, submitted. */
async function prove(h: H, cookie: string, signer = BACKUP, kind = 'recovery-file') {
  const ch = (await (await challenge(h, cookie, signer.address, kind)).json()) as SecondMethodChallenge
  const signature = await signer.signMessage({ message: ch.message })
  return { ch, res: await h.post('/api/onboarding/second-method', { token: ch.token, proof: { kind, address: signer.address, message: ch.message, signature } }, { cookie }) }
}

describe('second method before the account exists (#495)', () => {
  test('with the flag on, an account with the passkey as its only owner is refused, and nothing is written', async () => {
    const h = on()
    const res = await register(h, PASSKEY_A)
    expect(res.status).toBe(400)
    expect(await code(res)).toBe('ONB_SECOND_METHOD_REQUIRED')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(count(h, 'accounts')).toBe(0)
    expect(count(h, 'users')).toBe(0)
    expect(count(h, 'onboarding_pending')).toBe(0)
    // Refused before the challenges are spent: nothing recorded.
    expect(count(h, 'auth_challenge_used')).toBe(0)
  })

  for (const flagOn of [true, false]) {
    test(`flag ${flagOn ? 'on' : 'off'}: passkey, then backup; the address exists only once the backup is proven, owners [passkey, backup]`, async () => {
      const h = flagOn ? on() : harness()
      const first = await pending(h)
      expect(first.status).toBe(202)
      const body = (await first.json()) as OwnerPending & { address?: string }
      expect(body).toEqual({ pending: true, expiresAt: '2026-09-27T18:00:00.000Z' })
      const cookie = sessionCookie(first)
      expect(count(h, 'accounts')).toBe(0)
      // The session exists but names no account and no address.
      const view0 = (await (await h.request('/api/session', { cookie })).json()) as SessionView
      expect(view0.accountKey).toBeUndefined()
      expect((view0 as { address?: string }).address).toBeUndefined()
      expect(await (await h.request('/api/onboarding/second-method', { cookie })).json()).toEqual(body)

      const { ch, res } = await prove(h, cookie)
      expect(res.status).toBe(201)
      const owner = (await res.json()) as OwnerResponse
      expect(owner.owners).toEqual([SIGNER, BACKUP.address])
      const expected = counterfactualAddress(accountSetup([SIGNER, BACKUP.address], saltNonceOf(owner.accountKey), passkeySigner(PASSKEY_A.x, PASSKEY_A.y)))
      expect(owner.address).toBe(expected)
      // The text the backup signed named that very Safe.
      expect(ch.account).toBe(expected)
      expect(ch.message).toContain(`Account: ${expected}`)
      expect(ch.message).toContain(`Backup: ${BACKUP.address}`)

      const row = rowOf(h, owner.accountKey)
      expect(JSON.parse(row.owners_json)).toEqual([SIGNER, BACKUP.address])
      expect(row).toMatchObject({ address: expected, passkey_credential_id: PASSKEY_A.credentialId, env: 'prod', is_test: 0 })
      expect(row.passkey_backup_eligible).not.toBeNull()
      const set = h.db.raw.query('SELECT * FROM account_owner_sets WHERE account_key = ?').get(owner.accountKey) as Record<string, string>
      expect(set).toMatchObject({ backup: BACKUP.address, backup_kind: 'recovery-file' })
      expect(JSON.parse(set.owners_json!)).toEqual([SIGNER, BACKUP.address])
      expect(count(h, 'onboarding_pending')).toBe(0)

      const view = (await (await h.request('/api/session', { cookie })).json()) as SessionView
      expect(view.accountKey).toBe(owner.accountKey)
      // The recovery kit is rebuilt from the stored owners: the backup is in it, the address matches.
      const kit = (await (await h.request(`/api/onboarding/kit?accountKey=${owner.accountKey}`, { cookie })).json()) as RecoveryKit
      expect(kit.address).toBe(expected)
      expect(kit.owners).toEqual([SIGNER, BACKUP.address])
      // The same passkey again in this session is the account it has.
      expect((await register(h, PASSKEY_A, { cookie })).status).toBe(200)
    })
  }

  test('the operator, a remote and a V4 owner state derive from the same ordered owners', async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))
    const owner = (await (await prove(h, cookie)).res.json()) as OwnerResponse
    const row = rowOf(h, owner.accountKey)
    // The context the Worker sends the operator rebuilds the stored address (the operator refuses a mismatch).
    const live = liveAccountFromContext(accountContext(row), baseRegistry)
    expect(live.safe).toBe(owner.address)
    expect(live.owners).toEqual([SIGNER, BACKUP.address])
    // V4's ownersHash input: both owners, in getOwners order, with the passkey.
    const state = ownerStateOf(accountContext(row).owners as `0x${string}`[], webAuthnSigner(hexToBigInt(PASSKEY_A.x), hexToBigInt(PASSKEY_A.y)), baseRegistry)
    expect(state.owners).toEqual([SIGNER, BACKUP.address])
    expect(state.x).toBe(hexToBigInt(PASSKEY_A.x))
  })

  test('existing single-owner derivation is unchanged; a backup changes the address', () => {
    const key = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f'
    const one = counterfactualAccount(key, PASSKEY_A)
    expect(one.owners).toEqual([SIGNER])
    expect(one.address).toBe(counterfactualAddress(accountSetup([SIGNER], saltNonceOf(key), passkeySigner(PASSKEY_A.x, PASSKEY_A.y))))
    const two = counterfactualAccount(key, PASSKEY_A, BACKUP.address)
    expect(two.owners).toEqual([SIGNER, BACKUP.address])
    expect(two.address).not.toBe(one.address)
    expect(() => accountOwners(SIGNER)).toThrow()
    expect(() => accountOwners('0x0000000000000000000000000000000000000001')).toThrow()
  })

  test('with the flag on, an account made before keeps its one owner and its address', async () => {
    const before = harness()
    const res = await register(before, PASSKEY_A)
    expect(res.status).toBe(201)
    const owner = (await res.json()) as OwnerResponse
    const cookie = sessionCookie(res)
    expect(owner.owners).toEqual([SIGNER])
    // Same database, flag now on.
    flag(before, true, '*')
    const view = (await (await before.request('/api/session', { cookie })).json()) as SessionView & { address?: string }
    expect(view.accountKey).toBe(owner.accountKey)
    expect(view.address).toBe(owner.address)
    expect((await register(before, PASSKEY_A, { cookie })).status).toBe(200)
    expect(JSON.parse(rowOf(before, owner.accountKey).owners_json)).toEqual([SIGNER])
  })

  test('refusals: another key signs, the token is replayed, the backup is the signer, no session, another passkey', async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))

    // Signed by another key than the one named.
    const ch = (await (await challenge(h, cookie)).json()) as SecondMethodChallenge
    const forged = await h.post('/api/onboarding/second-method', { token: ch.token, proof: { kind: 'wallet', address: BACKUP.address, message: ch.message, signature: await OTHER.signMessage({ message: ch.message }) } }, { cookie })
    expect(forged.status).toBe(400)
    expect(await code(forged)).toBe('ONB_SECOND_METHOD_REFUSED')
    // That token is spent, even with the right signature now.
    const replay = await h.post('/api/onboarding/second-method', { token: ch.token, proof: { kind: 'wallet', address: BACKUP.address, message: ch.message, signature: await BACKUP.signMessage({ message: ch.message }) } }, { cookie })
    expect(replay.status).toBe(400)
    // A text for another Safe (another backup named in it) does not pass for this backup.
    const chOther = (await (await challenge(h, cookie, OTHER.address)).json()) as SecondMethodChallenge
    const swapped = await h.post('/api/onboarding/second-method', { token: chOther.token, proof: { kind: 'wallet', address: BACKUP.address, message: chOther.message, signature: await BACKUP.signMessage({ message: chOther.message }) } }, { cookie })
    expect(swapped.status).toBe(400)
    expect(count(h, 'accounts')).toBe(0)

    // Reserved addresses are no backup.
    for (const a of [SIGNER, '0x0000000000000000000000000000000000000000', 'nope']) expect((await challenge(h, cookie, a)).status).toBe(400)
    expect((await h.post('/api/onboarding/second-method/challenge', { address: BACKUP.address, kind: 'email' }, { cookie })).status).toBe(400)

    // Without a session, or a session with nothing pending.
    expect((await challenge(h, '')).status).toBe(401)
    expect((await h.request('/api/onboarding/second-method')).status).toBe(401)
    const other = harness(undefined, { env: {} })
    const plain = await register(other, PASSKEY_B)
    expect((await other.request('/api/onboarding/second-method', { cookie: sessionCookie(plain) })).status).toBe(404)

    // The session waiting for a second method cannot start another passkey.
    expect((await register(h, PASSKEY_B, { cookie, body: (b) => ({ ...b, secondMethod: true }) })).status).toBe(409)
    // The same passkey again is the same pending state.
    expect((await pending(h, PASSKEY_A, cookie)).status).toBe(202)

    // Finally the right proof creates it.
    const done = await prove(h, cookie)
    expect(done.res.status).toBe(201)
    expect(count(h, 'accounts')).toBe(1)
  })

  test('a credential id waiting in one session cannot be registered from another', async () => {
    const h = on()
    expect((await pending(h)).status).toBe(202)
    const again = await pending(h)
    expect(again.status).toBe(400)
    expect(await code(again)).toBe('ONB_PASSKEY_REFUSED')
    // Nor as a one-owner account with the flag off.
    flag(h, false)
    const res = await register(h, PASSKEY_A)
    expect(res.status).toBe(400)
    expect(await code(res)).toBe('ONB_PASSKEY_REFUSED')
    expect(count(h, 'accounts')).toBe(0)
  })

  test('scoped by env: beta alone requires it, prod onboards as before; off again means off', async () => {
    const h = harness()
    flag(h, true, 'beta')
    const BETA = 'https://beta.mamoru.lol'
    const site = { rpId: 'beta.mamoru.lol', origin: BETA }
    const postBeta = (path: string, body: unknown) => h.app.request(`${BETA}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BETA }, body: JSON.stringify(body) }, h.env)
    const registerOnBeta = async () => {
      const proof = registrationProof(PASSKEY_A, (await (await postBeta('/api/onboarding/challenge', {})).json()) as SignInChallenge, site)
      const possession = await possessionProof(PASSKEY_A, (await (await postBeta('/api/onboarding/possession-challenge', {})).json()) as SignInChallenge, site)
      return postBeta('/api/onboarding/owner', { passkey: PASSKEY_A, proof, possession })
    }
    const refused = await registerOnBeta()
    expect(refused.status).toBe(400)
    expect(await code(refused)).toBe('ONB_SECOND_METHOD_REQUIRED')
    // prod is outside the scope: one owner, as today.
    const prod = await register(h, PASSKEY_B)
    expect(prod.status).toBe(201)
    expect(((await prod.json()) as OwnerResponse).owners).toEqual([SIGNER])
    // Turned off (the scope carries, the flag is off): beta onboards as before too.
    flag(h, false)
    expect((await registerOnBeta()).status).toBe(201)
  })

  test('a pending passkey expires after 24 hours', async () => {
    let now = new Date('2026-09-26T18:00:00Z')
    const h = on(() => now)
    const cookie = sessionCookie(await pending(h))
    now = new Date('2026-09-27T18:00:01Z')
    const res = await challenge(h, cookie)
    expect(res.status).toBe(410)
    expect(await code(res)).toBe('ONB_SECOND_METHOD_EXPIRED')
    expect(count(h, 'onboarding_pending')).toBe(0)
    expect(count(h, 'accounts')).toBe(0)
  })

  test('a recovery file and a wallet name the same Safe for the same backup; the backup is checksummed', async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))
    const a = (await (await challenge(h, cookie, BACKUP.address.toLowerCase(), 'wallet')).json()) as SecondMethodChallenge
    const b = (await (await challenge(h, cookie, BACKUP.address, 'recovery-file')).json()) as SecondMethodChallenge
    expect(a.account).toBe(b.account)
    expect(a.message).toContain(`Backup: ${getAddress(BACKUP.address)}`)
    expect(a.nonce).not.toBe(b.nonce)
  })
})
