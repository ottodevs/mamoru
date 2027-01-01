// otto/mamoru#495: a new account proves a second method (recovery file or own wallet) before it exists, and the
// registered passkey signs that choice (#498 audit). A wallet makes owners [passkey signer, wallet]; a recovery file
// (otto/mamoru#512) is the guardian of the 7-day recovery module set in the Safe's setup, owners [passkey signer].
// No address is answered before the second method is proven. The /ops flag second_method_required (D1, scoped by env)
// refuses a signup that skips the second step (owner's rule, 7 Dec); the terms and risks are accepted in the same step.
import { describe, expect, test } from 'bun:test'
import { getAddress, hexToBigInt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { OwnerPending, OwnerResponse, SecondMethodChallenge, SessionView, SignInChallenge } from '@mamoru/domain'
import { TERMS_VERSION } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { accountSetup, counterfactualAddress, type RecoveryKit } from '@mamoru/account/recovery'
import { liveAccountFromContext } from '@mamoru/account/live'
import { ownerStateOf } from '@mamoru/account/one-auth'
import { webAuthnSigner } from '@mamoru/account/safe'
import { accountOwners, counterfactualAccount, passkeySigner, saltNonceOf } from '../../src/api/onboarding/account.ts'
import { accountContext } from '../../src/api/accounts/operator.ts'
import { SIGNERS_MOVED } from '../../src/api/accounts/session-owners.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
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

/** The registered passkey's assertion over a second-method binding challenge. */
const bind = (ch: SecondMethodChallenge, passkey = PASSKEY_A) => possessionProof(passkey, { challenge: ch.passkeyChallenge, token: '' } as unknown as SignInChallenge)

/** The whole second step: challenge for `signer`'s address, signed by `signer` and bound by the passkey, submitted. */
async function prove(h: H, cookie: string, signer = BACKUP, kind = 'recovery-file') {
  const ch = (await (await challenge(h, cookie, signer.address, kind)).json()) as SecondMethodChallenge
  const signature = await signer.signMessage({ message: ch.message })
  const { token: _t, ...passkey } = await bind(ch)
  return { ch, res: await h.post('/api/onboarding/second-method', { acceptedTerms: TERMS_VERSION, token: ch.token, proof: { kind, address: signer.address, message: ch.message, signature }, passkey }, { cookie }) }
}

describe('second method before the account exists (#495)', () => {
  test('the owners it is created with are no change of signers (#660)', async () => {
    for (const kind of ['wallet', 'recovery-file']) {
      const h = on()
      const { res } = await prove(h, sessionCookie(await pending(h)), BACKUP, kind)
      expect([kind, res.status, count(h, 'account_owner_sets')]).toEqual([kind, 201, kind === 'wallet' ? 1 : 0])
      expect(h.db.raw.query(`SELECT ${SIGNERS_MOVED} AS moved FROM accounts`).all()).toEqual([{ moved: 0 }])
    }
  })

  // #498 audit P1-2, owner's rule of 7 Dec: with the flag on, a signup that skips the second way in is refused, nothing written.
  for (const scope of ['*', 'prod']) {
    test(`flag on (${scope}): a signup without the second step is refused before anything is written`, async () => {
      const h = harness()
      flag(h, true, scope)
      const res = await register(h, PASSKEY_A)
      expect(res.status).toBe(400)
      expect(await code(res)).toBe('ONB_SECOND_METHOD_REQUIRED')
      expect(count(h, 'accounts')).toBe(0)
      expect(count(h, 'onboarding_pending')).toBe(0)
      expect(count(h, 'users')).toBe(0)
    })
  }

  test('the terms and risks are accepted in the same step: without the current version no account; with it, recorded', async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))
    const ch = (await (await challenge(h, cookie)).json()) as SecondMethodChallenge
    const signature = await BACKUP.signMessage({ message: ch.message })
    const { token: _t, ...passkey } = await bind(ch)
    const body = { token: ch.token, proof: { kind: 'wallet', address: BACKUP.address, message: ch.message, signature }, passkey }
    for (const acceptedTerms of [undefined, '2020-01-01']) {
      const res = await h.post('/api/onboarding/second-method', { ...body, ...(acceptedTerms ? { acceptedTerms } : {}) }, { cookie })
      expect(res.status).toBe(400)
      expect(await code(res)).toBe('ONB_TERMS_REQUIRED')
    }
    expect(count(h, 'accounts')).toBe(0)
    const res = await h.post('/api/onboarding/second-method', { ...body, acceptedTerms: TERMS_VERSION }, { cookie })
    expect(res.status).toBe(201)
    const made = (await res.json()) as OwnerResponse
    expect(h.db.raw.query('SELECT account_key, terms_version FROM terms_acceptances').all()).toEqual([{ account_key: made.accountKey, terms_version: TERMS_VERSION }])
  })

  // otto/mamoru#613 (spec 018 RC-09): asked with second_passkey_live off too.
  test("a passkey that became an account's second passkey since the first step opens no account", async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))
    const take = () => h.db.raw.query("INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES ('another', '0x5a7e', ?, '0x1', '0x2', 'x')").run(PASSKEY_A.credentialId)
    // D1 refuses it now; a row written before migration 0056 may still say so.
    expect(take).toThrow('UNIQUE constraint failed: credential_names.credential_id')
    for (const { type, name } of h.db.raw.query("SELECT type, name FROM sqlite_master WHERE name LIKE '%credential_once%' ORDER BY type").all() as { type: string; name: string }[]) h.db.raw.exec(`DROP ${type} ${name}`)
    take()
    const { res } = await prove(h, cookie)
    expect([res.status >= 400, count(h, 'accounts')]).toEqual([true, 0])
    h.db.raw.query('DELETE FROM second_passkeys').run()
    expect((await prove(h, cookie)).res.status).toBe(201)
  })

  test('the pending answer names the registered passkey, so a reloaded tab can bind the second method with it', async () => {
    const h = on()
    const res = await pending(h)
    expect(res.status).toBe(202)
    expect(((await res.json()) as OwnerPending).credentialId).toBe(PASSKEY_A.credentialId)
  })

  for (const flagOn of [true, false]) {
    test(`flag ${flagOn ? 'on' : 'off'}: passkey, then a recovery file; the address exists only once it is proven; owners [passkey], the file is the guardian`, async () => {
      const h = flagOn ? on() : harness()
      const cookie = sessionCookie(await pending(h))
      const { ch, res } = await prove(h, cookie)
      expect(res.status).toBe(201)
      const owner = (await res.json()) as OwnerResponse
      expect(owner.owners).toEqual([SIGNER])
      expect(owner.guardian).toBe(BACKUP.address)
      const setup = accountSetup([SIGNER], saltNonceOf(owner.accountKey), passkeySigner(PASSKEY_A.x, PASSKEY_A.y), baseRegistry, [], BACKUP.address)
      expect(setup.guardian).toEqual({ module: RECOVERY_MODULE, guardian: BACKUP.address })
      const expected = counterfactualAddress(setup)
      expect(owner.address).toBe(expected)
      expect(ch.account).toBe(expected)
      // Not the address of the same passkey without the guardian, nor with the file as owner.
      expect(expected).not.toBe(counterfactualAccount(owner.accountKey, PASSKEY_A).address)
      expect(expected).not.toBe(counterfactualAccount(owner.accountKey, PASSKEY_A, BACKUP.address).address)
      const row = rowOf(h, owner.accountKey)
      expect(JSON.parse(row.owners_json)).toEqual([SIGNER])
      expect(row.guardian).toBe(BACKUP.address)
      // No owner-set record: a guardian is no owner.
      expect(h.db.raw.query('SELECT * FROM account_owner_sets WHERE account_key = ?').get(owner.accountKey)).toBeNull()
      // The operator rebuilds the address with the guardian; the kit carries it.
      const live = liveAccountFromContext(accountContext(row), baseRegistry)
      expect(live.safe).toBe(expected)
      expect(live.setup?.guardian?.guardian).toBe(BACKUP.address)
      const kit = (await (await h.request(`/api/onboarding/kit?accountKey=${owner.accountKey}`, { cookie })).json()) as RecoveryKit
      expect(kit.address).toBe(expected)
      expect(kit.owners).toEqual([SIGNER])
      expect(kit.guardian).toEqual({ module: RECOVERY_MODULE, address: BACKUP.address, threshold: '1' })
      // A V4-created Safe from these keys: no path creates it with the guardian yet, refused.
      expect(() => liveAccountFromContext({ ...accountContext(row), oneAuth: { sessionKey: OTHER.address, capUsdc: '1' } }, baseRegistry)).toThrow('recovery guardian')
    })

    test(`flag ${flagOn ? 'on' : 'off'}: passkey, then own wallet; the address exists only once the wallet is proven, owners [passkey, wallet]`, async () => {
      const h = flagOn ? on() : harness()
      const first = await pending(h)
      expect(first.status).toBe(202)
      const body = (await first.json()) as OwnerPending & { address?: string }
      expect(body).toEqual({ pending: true, expiresAt: '2026-09-27T18:00:00.000Z', credentialId: PASSKEY_A.credentialId })
      const cookie = sessionCookie(first)
      expect(count(h, 'accounts')).toBe(0)
      // The session exists but names no account and no address.
      const view0 = (await (await h.request('/api/session', { cookie })).json()) as SessionView
      expect(view0.accountKey).toBeUndefined()
      expect((view0 as { address?: string }).address).toBeUndefined()
      expect(await (await h.request('/api/onboarding/second-method', { cookie })).json()).toEqual(body)

      const { ch, res } = await prove(h, cookie, BACKUP, 'wallet')
      expect(res.status).toBe(201)
      const owner = (await res.json()) as OwnerResponse
      expect(owner.owners).toEqual([SIGNER, BACKUP.address])
      expect(owner.guardian).toBeUndefined()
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
      expect(set).toMatchObject({ backup: BACKUP.address, backup_kind: 'wallet' })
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
    const owner = (await (await prove(h, cookie, BACKUP, 'wallet')).res.json()) as OwnerResponse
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

  test('the passkey binds the second method: a session cookie alone cannot choose it (#498 audit P1)', async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))
    // Whoever holds the cookie asks for their own address and signs with it, but has no passkey assertion over it.
    const send = async (ch: SecondMethodChallenge, passkey?: unknown) =>
      h.post('/api/onboarding/second-method', { acceptedTerms: TERMS_VERSION, token: ch.token, proof: { kind: 'wallet', address: OTHER.address, message: ch.message, signature: await OTHER.signMessage({ message: ch.message }) }, ...(passkey ? { passkey } : {}) }, { cookie })
    const ch1 = (await (await challenge(h, cookie, OTHER.address)).json()) as SecondMethodChallenge
    expect(await code(await send(ch1))).toBe('ONB_SECOND_METHOD_REFUSED')
    // Another passkey's assertion over the right binding.
    const ch2 = (await (await challenge(h, cookie, OTHER.address)).json()) as SecondMethodChallenge
    const { token: _a, ...byB } = await bind(ch2, PASSKEY_B)
    expect((await send(ch2, byB)).status).toBe(400)
    // The account's passkey over another binding (the one it gave for the owner's own file), replayed for this address.
    const mine = (await (await challenge(h, cookie, BACKUP.address, 'recovery-file')).json()) as SecondMethodChallenge
    const ch3 = (await (await challenge(h, cookie, OTHER.address)).json()) as SecondMethodChallenge
    const { token: _b, ...forMine } = await bind(mine)
    expect((await send(ch3, forMine)).status).toBe(400)
    // The binding commits to the kind too: a wallet's binding does not pass for a recovery file.
    expect(mine.passkeyChallenge).not.toBe(((await (await challenge(h, cookie, BACKUP.address, 'wallet')).json()) as SecondMethodChallenge).passkeyChallenge)
    expect(count(h, 'accounts')).toBe(0)
    // The owner, with the passkey: created.
    expect((await prove(h, cookie)).res.status).toBe(201)
  })

  test('refusals: another key signs, the token is replayed, the backup is the signer, no session, another passkey', async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))

    // Signed by another key than the one named.
    const ch = (await (await challenge(h, cookie)).json()) as SecondMethodChallenge
    const forged = await h.post('/api/onboarding/second-method', { acceptedTerms: TERMS_VERSION, token: ch.token, proof: { kind: 'wallet', address: BACKUP.address, message: ch.message, signature: await OTHER.signMessage({ message: ch.message }) } }, { cookie })
    expect(forged.status).toBe(400)
    expect(await code(forged)).toBe('ONB_SECOND_METHOD_REFUSED')
    // That token is spent, even with the right signature now.
    const replay = await h.post('/api/onboarding/second-method', { acceptedTerms: TERMS_VERSION, token: ch.token, proof: { kind: 'wallet', address: BACKUP.address, message: ch.message, signature: await BACKUP.signMessage({ message: ch.message }) } }, { cookie })
    expect(replay.status).toBe(400)
    // A text for another Safe (another backup named in it) does not pass for this backup.
    const chOther = (await (await challenge(h, cookie, OTHER.address)).json()) as SecondMethodChallenge
    const swapped = await h.post('/api/onboarding/second-method', { acceptedTerms: TERMS_VERSION, token: chOther.token, proof: { kind: 'wallet', address: BACKUP.address, message: chOther.message, signature: await BACKUP.signMessage({ message: chOther.message }) } }, { cookie })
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

    // The session waiting for a second method cannot start another passkey (a lost one expires; the app starts a new session).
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

  test('scoped by env: beta on refuses a signup without the second step there; prod onboards as before', async () => {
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
    const beta = await registerOnBeta()
    expect(beta.status).toBe(400)
    expect(await code(beta)).toBe('ONB_SECOND_METHOD_REQUIRED')
    const prod = await register(h, PASSKEY_B)
    expect(prod.status).toBe(201)
    expect(((await prod.json()) as OwnerResponse).owners).toEqual([SIGNER])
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

  test('a recovery file (guardian) and a wallet (owner) name different Safes for the same address; the address is checksummed', async () => {
    const h = on()
    const cookie = sessionCookie(await pending(h))
    const a = (await (await challenge(h, cookie, BACKUP.address.toLowerCase(), 'wallet')).json()) as SecondMethodChallenge
    const b = (await (await challenge(h, cookie, BACKUP.address, 'recovery-file')).json()) as SecondMethodChallenge
    expect(a.account).not.toBe(b.account)
    expect(a.message).toContain(`Backup: ${getAddress(BACKUP.address)}`)
    expect(a.nonce).not.toBe(b.nonce)
    // An address the module would refuse inside setup (zero, its sentinel) or the passkey signer is no recovery file.
    for (const bad of ['0x0000000000000000000000000000000000000001', '0x0000000000000000000000000000000000000000', SIGNER, RECOVERY_MODULE]) expect((await challenge(h, cookie, bad, 'recovery-file')).status).toBe(400)
  })
})

describe('a guardian account and its remotes (#512, #508)', () => {
  test('no design-C remote; its V4 remote is the same Safe as without the guardian (it takes the guardian by its presigned transaction)', async () => {
    const { remoteInput, v4RemoteFromSpec } = await import('@mamoru/account/remote')
    const { verifyRemote } = await import('../../src/api/remote.ts')
    const { monadRegistry } = await import('@mamoru/registry')
    const { ONE_AUTH_V4_REMOTE } = await import('@mamoru/policy')
    const key = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f'
    const a = counterfactualAccount(key, PASSKEY_A, undefined, BACKUP.address)
    const ctx = { accountKey: key, chainId: 8453, address: a.address, owners: a.owners, saltNonce: a.saltNonce.toString(), passkey: PASSKEY_A, guardian: BACKUP.address }
    const spec = { chainId: 143, policyId: 'x', sessionKey: OTHER.address, validAfter: 0, validUntil: 0, capUsdc: '1' }
    expect(() => remoteInput(ctx, spec, monadRegistry)).toThrow('recovery guardian')
    expect(() => verifyRemote(ctx, { chainId: 143, address: a.address, spec })).toThrow('recovery guardian')
    const v4 = { chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: OTHER.address, validAfter: 0, validUntil: 0, capUsdc: '1000000000', home: a.address, homeDomain: 6 }
    const { guardian: _g, ...plain } = ctx
    const r = v4RemoteFromSpec(ctx, v4, monadRegistry, 8453)
    expect(r.address).toBe(v4RemoteFromSpec(plain, v4, monadRegistry, 8453).address)
    expect(() => verifyRemote(ctx, { chainId: 143, address: r.address, spec: v4 })).not.toThrow()
  })
})

