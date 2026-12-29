import { createHash, createPublicKey, verify } from 'node:crypto'
import { beforeEach, describe, expect, test } from 'bun:test'
import type { Address, FundingView, StrategyChallenge, StrategyView } from '@mamoru/domain'
import type { SecurityStatus } from '@mamoru/account/security'
import { teamSafe, teamSafeConfig } from '@mamoru/account/team-safe'
import { accountStrategies } from '../../src/api/engine-settings.ts'
import { getAddress } from 'viem'
import { ORIGIN } from './helpers.ts'
import { assertion, K1, K2, K3, SHARED, world, type Key } from './second-passkey-world.ts'

// otto/mamoru#617 (spec 019 ST-02, ST-03, ST-10, ST-16, ST-17; scenarios S-05, S-11 and the route of S-13): a choice is one
// passkey assertion over a hash of the whole choice, by a passkey that approves for the account, on an account that may choose.

type W = ReturnType<typeof world>
type Deployed = Extract<SecurityStatus, { state: 'deployed' }>
const VAULT = { strategy: 'vault' }
const V8 = 'conservador-live-v8'
const WALLET = `0x5a7e${'aa'.repeat(18)}` as Address

let w: W
/** What the operator says of the account: the policy it runs (null: not running), and its guardian status bent. */
let runs: string | null
let bend: Partial<Deployed> | { state: 'not-read' | 'not-deployed' }
let down: RegExp | null

const rows = () => w.h.db.raw.query('SELECT account_key, env, strategy, policy_id, proof_kind, proof_id, proof_json FROM account_strategies ORDER BY id').all() as { account_key: string; env: string; strategy: string; policy_id: string | null; proof_kind: string; proof_id: string; proof_json: string }[]
/** No strategy is in force again. */
const forget = () => void w.h.db.raw.query('DELETE FROM account_strategies').run()
const ask = (body: unknown = VAULT, o: { cookie?: string; hint?: string; key?: string } = {}) => w.post('/strategy/challenge', body, o)
const asked = async (body: unknown = VAULT, o: { hint?: string } = {}) => {
  const r = await ask(body, o)
  expect(r.status).toBe(200)
  return r.body as unknown as StrategyChallenge
}
const signed = (k: Key, c: StrategyChallenge, o: { signCount?: number; as?: string; challenge?: string } = {}) => ({ token: c.token, ...assertion(k, o.challenge ?? c.challenge, o) })
const send = (body: unknown, o: { cookie?: string; key?: string } = {}) => w.post('/strategy', body, o)
const view = async () => (await (await w.h.request(`/api/accounts/${w.id.accountKey}/strategy`, { cookie: w.id.cookie })).json()) as StrategyView
const refused = async (r: Promise<{ status: number; body: Record<string, unknown> }>, status: number, code: string) => {
  const { status: s, body } = await r
  expect([s, body.code]).toEqual([status, code])
  expect(rows()).toEqual([])
}

/** An account on v8 with the recovery on, the flag on for it alone. */
async function open(o: { flag?: boolean; owners?: Address[] } = {}) {
  w = world()
  runs = V8
  bend = {}
  down = null
  await w.open(o.owners ?? [SHARED])
  if (o.flag !== false) w.flag('strategies', true, w.id.accountKey)
  w.answer((c) => {
    if (c.method !== 'GET') return null
    if (down?.test(c.path)) return { status: 503, body: { error: 'x' } }
    if (c.path === '/funding') return { status: 200, body: { approval: runs && { policyId: runs } } as Partial<FundingView> }
    if (c.path !== '/guardian') return null
    const s = w.chain[8453]!
    const status: Deployed = {
      state: 'deployed', chainId: 8453, safe: c.ctx.address.toLowerCase(), owners: s.owners.map((x) => x.toLowerCase()), threshold: '1', nonce: '3', moduleEnabled: true,
      guardians: [`0x5a7e${'f1'.repeat(18)}`], guardianThreshold: '1', recoveryNonce: '0', request: null, methods: { signing: s.owners.length, recovery: 1, ok: true }, guardiansIndependent: true,
    }
    return { status: 200, body: { ...status, ...bend } }
  })
}
beforeEach(() => open())

describe('a choice (ST-03, ST-04)', () => {
  test('one assertion over the challenge stores it, and the operator is served it', async () => {
    expect(await view()).toEqual({ choice: null, keptPools: false, choices: [] })
    const c = await asked()
    expect(c).toMatchObject({ rpId: 'app.mamoru.lol', credentialIds: [K1.credentialId] })
    const r = await send({ ...VAULT, ...signed(K1, c) })
    const choice = { id: 1, strategy: 'vault', policyId: null, approvedAt: w.now().toISOString() }
    expect([r.status, r.body]).toEqual([200, { choice, keptPools: false, choices: [choice] }])
    expect(await view()).toEqual(r.body as unknown as StrategyView)
    expect(await accountStrategies(w.h.db)).toEqual({ [w.id.accountKey]: { id: 1, env: 'prod', strategy: 'vault', policyId: null, approvedAt: w.now().toISOString() } })
    // Nothing of a choice goes to an operator: two reads per request, and no write.
    expect(w.calls.map((x) => `${x.method} ${x.path}`).sort()).toEqual(['GET /funding', 'GET /funding', 'GET /guardian', 'GET /guardian'])
  })

  test('what is kept says the whole choice and can be checked without this server', async () => {
    const c = await asked()
    await send({ ...VAULT, ...signed(K1, c) })
    const [row] = rows()
    const p = JSON.parse(row!.proof_json) as { message: string; rpId: string; passkey: { x: string; y: string }; authenticatorData: string; clientDataJSON: string; signature: string }
    expect(p.message.split('\n').slice(0, 6)).toEqual(['mamoru:strategy:v1', ORIGIN, w.id.accountKey, 'prod', 'vault', ''])
    const challenge = createHash('sha256').update(p.message).digest('base64url')
    expect([row!.proof_kind, row!.proof_id, (JSON.parse(Buffer.from(p.clientDataJSON, 'base64url').toString()) as { challenge: string }).challenge]).toEqual(['assertion', challenge, challenge])
    const xy = (v: string) => Buffer.from(v.slice(2), 'hex').toString('base64url')
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: xy(p.passkey.x), y: xy(p.passkey.y) }, format: 'jwk' })
    const bytes = Buffer.concat([Buffer.from(p.authenticatorData, 'base64url'), createHash('sha256').update(Buffer.from(p.clientDataJSON, 'base64url')).digest()])
    expect(verify('sha256', bytes, key, Buffer.from(p.signature, 'base64url'))).toBe(true)
  })

  test('the newest approval wins, each with a challenge of its own', async () => {
    runs = 'conservador-live-v9'
    const hold = { strategy: 'policy', policyId: runs }
    const [a, b] = [await asked(hold), await asked()]
    expect(a.challenge).not.toBe(b.challenge)
    expect((await send({ ...VAULT, ...signed(K1, b) })).status).toBe(200)
    const last = await send({ ...hold, ...signed(K1, a) })
    expect((last.body.choice as { id: number }).id).toBe(2)
    expect((await view()).choice).toMatchObject({ id: 2, ...hold })
  })

  test('the strategy in force is not chosen again (ST-02)', async () => {
    const [a, b] = [await asked(), await asked()]
    expect((await send({ ...VAULT, ...signed(K1, a) })).status).toBe(200)
    expect([(await ask()).body.code, (await send({ ...VAULT, ...signed(K1, b) })).body.code]).toEqual(['STRATEGY_IN_FORCE', 'STRATEGY_IN_FORCE'])
    expect(rows()).toHaveLength(1)
  })

  test('a choice of the account while it was in the other environment is not the one in force', async () => {
    await send({ ...VAULT, ...signed(K1, await asked()) })
    w.h.db.raw.query("UPDATE accounts SET env = 'beta'").run()
    expect((await view()).choice).toBeNull()
  })
})

describe('stored and answered in one transaction', () => {
  test('nothing is stored when what the answer needs cannot be read', async () => {
    const c = await asked()
    const rename = (a: string, b: string) => w.h.db.raw.exec(`ALTER TABLE ${a} RENAME TO ${b}`)
    rename('account_strategy_kept', 'away')
    expect((await send({ ...VAULT, ...signed(K1, c) })).status).toBe(500)
    expect(rows()).toEqual([])
    rename('away', 'account_strategy_kept')
    rename('account_strategies', 'away')
    expect((await w.post('/strategy/keep', {})).status).toBe(500)
    rename('away', 'account_strategies')
    expect(await view()).toEqual({ choice: null, keptPools: false, choices: [] })
    expect((await send({ ...VAULT, ...signed(K1, c) })).status).toBe(200)
  })
})

describe('S-05: refused, and no row is written', () => {
  test('a session with no assertion, or with half of one', async () => {
    const c = await asked()
    await refused(send(VAULT), 400, 'BAD_REQUEST')
    await refused(send({ ...VAULT, token: c.token }), 400, 'BAD_REQUEST')
    const { signature: _, ...half } = signed(K1, c)
    await refused(send({ ...VAULT, ...half }), 400, 'BAD_REQUEST')
  })

  test('no session', async () => {
    const c = await asked()
    await refused(ask(VAULT, { cookie: 'x=y' }), 401, 'AUTH_REQUIRED')
    await refused(send({ ...VAULT, ...signed(K1, c) }, { cookie: 'x=y' }), 401, 'AUTH_REQUIRED')
  })

  test('the bare nonce, a sign-in challenge, or another challenge, signed in its place', async () => {
    const c = await asked()
    await refused(send({ ...VAULT, ...signed(K1, c, { challenge: c.token.split('.')[0]! }) }), 400, 'STRATEGY_PROOF_REFUSED')
    await refused(send({ ...VAULT, ...signed(K1, c, { challenge: (await asked()).challenge }) }), 400, 'STRATEGY_PROOF_REFUSED')
    const s = (await (await w.h.post('/api/auth/challenge', {})).json()) as StrategyChallenge
    await refused(send({ ...VAULT, ...signed(K1, s) }), 409, 'STRATEGY_CHALLENGE_EXPIRED')
    // And the other way round: what approves a choice opens no session.
    const back = await w.h.post('/api/auth/signin', signed(K1, c))
    expect([back.status, back.headers.get('set-cookie')]).toEqual([401, null])
  })

  test('a challenge for another account, another environment, another site or another choice', async () => {
    const c = await asked()
    const hash = (edit: (m: string[]) => void) => {
      const [nonce, exp] = c.token.split('.')
      const m = ['mamoru:strategy:v1', ORIGIN, w.id.accountKey, 'prod', 'vault', '', nonce!, exp!]
      const good = createHash('sha256').update(m.join('\n')).digest('base64url')
      expect(good).toBe(c.challenge)
      edit(m)
      return createHash('sha256').update(m.join('\n')).digest('base64url')
    }
    const edits: ((m: string[]) => void)[] = [(m) => (m[1] = 'https://beta.mamoru.lol'), (m) => (m[2] = '5a7e0000-0000-4000-8000-000000000000'), (m) => (m[3] = 'beta'), (m) => ((m[4] = 'policy'), (m[5] = V8)), (m) => (m[7] = String(Number(m[7]) + 1))]
    for (const edit of edits) await refused(send({ ...VAULT, ...signed(K1, c, { challenge: hash(edit) }) }), 400, 'STRATEGY_PROOF_REFUSED')
    // The account moved to the other environment after it was asked.
    w.h.db.raw.query("UPDATE accounts SET env = 'beta'").run()
    await refused(send({ ...VAULT, ...signed(K1, c) }), 400, 'STRATEGY_PROOF_REFUSED')
  })

  test('one already used, in any encoding', async () => {
    const c = await asked()
    const body = { ...VAULT, ...signed(K1, c) }
    expect((await send(body)).status).toBe(200)
    const again = await send(body)
    expect([again.status, again.body.code]).toEqual([409, 'STRATEGY_CHALLENGE_USED'])
    // Signed again over the same challenge: other bytes, the same approval.
    expect((await send({ ...VAULT, ...signed(K1, c) })).body.code).toBe('STRATEGY_CHALLENGE_USED')
    expect(rows()).toHaveLength(1)
    // Nor by a passkey that counts its signatures: used, not a copy of the passkey, and its counter stays.
    forget()
    const n = await asked()
    const counted = { ...VAULT, ...signed(K1, n, { signCount: 7 }) }
    expect((await send(counted)).status).toBe(200)
    for (const again of [counted, { ...VAULT, ...signed(K1, n, { signCount: 9 }) }]) expect((await send(again)).body.code).toBe('STRATEGY_CHALLENGE_USED')
    expect(w.h.db.raw.query('SELECT passkey_sign_count AS n FROM accounts').get()).toEqual({ n: 7 })
  })

  test('the same approval sent twice at once is one choice', async () => {
    const body = { ...VAULT, ...signed(K1, await asked()) }
    const both = await Promise.all([send(body), send(body)])
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect(rows()).toHaveLength(1)
  })

  test('one that expired, or whose token was changed', async () => {
    const c = await asked()
    const [nonce, exp, tag] = c.token.split('.')
    await refused(send({ ...VAULT, ...signed(K1, { ...c, token: `${nonce}.${Number(exp) + 600}.${tag}` }) }), 409, 'STRATEGY_CHALLENGE_EXPIRED')
    w.pass(5 * 60_000)
    await refused(send({ ...VAULT, ...signed(K1, c) }), 409, 'STRATEGY_CHALLENGE_EXPIRED')
  })

  test('a policy, whichever it names, and a body that names no strategy', async () => {
    for (const policyId of [V8, 'conservador-live-v9']) {
      await refused(ask({ strategy: 'policy', policyId }), 409, 'STRATEGY_NOT_OFFERED')
      await refused(send({ strategy: 'policy', policyId, ...signed(K1, await asked()) }), 409, 'STRATEGY_NOT_OFFERED')
    }
    for (const body of [{}, { strategy: 'policy' }, { strategy: 'policy', policyId: 'a\nb' }, { strategy: 'vault', policyId: V8 }, { strategy: '70 / 30' }]) await refused(ask(body), 400, 'BAD_REQUEST')
  })

  test('an account whose policy holds no vault, or that is not running', async () => {
    const c = await asked()
    for (const id of ['conservador-live-v6', 'one-auth-v4', 'conservador-lab-v8', null]) {
      runs = id
      await refused(ask(), 409, 'STRATEGY_NOT_OFFERED')
      await refused(send({ ...VAULT, ...signed(K1, c) }), 409, 'STRATEGY_NOT_OFFERED')
    }
    runs = 'conservador-live-v7'
    expect((await ask()).status).toBe(200)
  })

  test("somebody else's account, and the account's own Monad sleeve", async () => {
    w.monad([SHARED])
    w.flag('strategies', true, '*')
    await refused(ask(VAULT, { key: `${w.id.accountKey}@143` }), 409, 'STRATEGY_NOT_OFFERED')
    w.h.db.raw.query("INSERT INTO users (user_id, created_at) VALUES ('other', 'x')").run()
    w.h.db.raw.query("UPDATE accounts SET user_id = 'other'").run()
    expect((await ask()).status).toBe(404)
    expect((await send({ ...VAULT, ...signed(K1, { challenge: 'x', token: 'x', rpId: 'x', expiresAt: 'x', credentialIds: [] }) })).status).toBe(404)
  })

  test('an operator that does not answer', async () => {
    const c = await asked()
    down = /funding/
    await refused(ask(), 503, 'OPERATOR_UNAVAILABLE')
    await refused(send({ ...VAULT, ...signed(K1, c) }), 503, 'OPERATOR_UNAVAILABLE')
  })
})

describe('which passkey (ST-03)', () => {
  const two = async (flags: string[]) => {
    await open({ owners: [K2.proxy, SHARED] })
    w.second()
    for (const f of flags) w.flag(f)
  }

  test('any passkey that approves for the account, this device\'s first', async () => {
    await two(['second_passkey_live', 'approve_any_passkey'])
    const c = await asked(VAULT, { hint: K2.credentialId })
    expect(c.credentialIds).toEqual([K2.credentialId, K1.credentialId])
    expect((await send({ ...VAULT, ...signed(K2, c, { signCount: 4 }) })).status).toBe(200)
    expect(JSON.parse(rows()[0]!.proof_json).passkey).toEqual({ kind: 'second', credentialId: K2.credentialId, x: K2.x, y: K2.y })
    expect(w.h.db.raw.query('SELECT sign_count AS n FROM second_passkeys').get()).toEqual({ n: 4 })
    // Its counter went back: a copy of the passkey.
    forget()
    await refused(send({ ...VAULT, ...signed(K2, await asked(), { signCount: 4 }) }), 400, 'STRATEGY_PROOF_REFUSED')
  })

  test('an account whose first passkey is gone chooses with the one it has', async () => {
    await two(['second_passkey_live', 'approve_any_passkey'])
    w.chain[8453] = { owners: [WALLET, K2.proxy], nonce: 4n }
    const c = await asked(VAULT, { hint: K1.credentialId })
    expect(c.credentialIds).toEqual([K2.credentialId])
    await refused(send({ ...VAULT, ...signed(K1, c) }), 409, 'SIGNER_NOT_OWNER')
    expect((await send({ ...VAULT, ...signed(K2, c) })).status).toBe(200)
  })

  test('not a second passkey while only the first one approves', async () => {
    for (const flags of [[], ['second_passkey_live']]) {
      await two(flags)
      const c = await asked(VAULT, { hint: K2.credentialId })
      expect(c.credentialIds).toEqual([K1.credentialId])
      await refused(send({ ...VAULT, ...signed(K2, c) }), 409, 'SIGNER_NOT_OWNER')
      expect((await send({ ...VAULT, ...signed(K1, c) })).status).toBe(200)
    }
  })

  test("not a passkey of nobody, nor one under the account's own credential id", async () => {
    const c = await asked()
    await refused(send({ ...VAULT, ...signed(K3, c) }), 409, 'SIGNER_NOT_OWNER')
    await refused(send({ ...VAULT, ...signed(K3, c, { as: K1.credentialId }) }), 400, 'STRATEGY_PROOF_REFUSED')
  })

  test('not a passkey that is an owner no more, as the operator or as the chain says it', async () => {
    await two(['second_passkey_live', 'approve_any_passkey'])
    const c = await asked()
    // The operator still lists it: the two providers do not.
    bend = { owners: [K2.proxy.toLowerCase(), SHARED.toLowerCase()] }
    // Nor another one, while they do not agree on who holds the Safe: the ways back in were counted on the operator's.
    w.chain[8453] = { owners: [SHARED], nonce: 4n }
    await refused(send({ ...VAULT, ...signed(K1, c) }), 503, 'SIGNER_NOT_READ')
    w.chain[8453] = { owners: [SHARED, WALLET], nonce: 4n }
    await refused(send({ ...VAULT, ...signed(K2, c) }), 409, 'SIGNER_NOT_OWNER')
    bend = {}
    await refused(send({ ...VAULT, ...signed(K2, c) }), 409, 'SIGNER_NOT_OWNER')
    expect((await asked()).credentialIds).toEqual([K1.credentialId])
  })

  test('the owners could not be read: nothing is decided', async () => {
    const c = await asked()
    w.broken.set('base-rpc', 'down')
    await refused(send({ ...VAULT, ...signed(K1, c) }), 503, 'SIGNER_NOT_READ')
  })

  test('not on a Safe that one passkey cannot move', async () => {
    await open({ owners: [SHARED, WALLET, K2.proxy] })
    w.h.db.raw.query("UPDATE accounts SET owners_json = ?").run(JSON.stringify([SHARED, WALLET, K2.proxy]))
    expect((await ask()).status).toBe(200)
    bend = { threshold: '2' }
    await refused(ask(), 409, 'SIGNER_NOT_OWNER')
  })
})

describe('S-13: two ways back in (ST-17)', () => {
  const NO_RECOVERY = { moduleEnabled: false, guardians: [], guardiansIndependent: undefined }

  test('one passkey and no recovery cannot choose; a second passkey or the recovery opens it', async () => {
    const c = await asked()
    bend = NO_RECOVERY
    await refused(ask(), 409, 'STRATEGY_NEEDS_WAY_BACK')
    // The route looks again: it was enough when the challenge was asked for.
    await refused(send({ ...VAULT, ...signed(K1, c) }), 409, 'STRATEGY_NEEDS_WAY_BACK')
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 4n }
    w.second()
    // A second passkey counts once it approves on every Safe of the account, as the Security panel says it.
    await refused(ask(), 409, 'STRATEGY_NEEDS_WAY_BACK')
    w.flag('second_passkey_live')
    w.flag('approve_any_passkey')
    expect((await ask()).status).toBe(200)
    w.chain[8453] = { owners: [SHARED], nonce: 5n }
    await refused(ask(), 409, 'STRATEGY_NEEDS_WAY_BACK')
    bend = {}
    expect((await send({ ...VAULT, ...signed(K1, await asked()) })).status).toBe(200)
  })

  test("the team's Safe that one key controls is no way back to choose with, whatever the operator says of it (#615)", async () => {
    const one = teamSafe([getAddress(WALLET)])
    const c = await asked()
    w.h.env.MAMORU_TEAM_SAFE_BETA = teamSafeConfig(one)
    bend = { guardians: [one.address.toLowerCase()] }
    await refused(ask(), 409, 'STRATEGY_NEEDS_WAY_BACK')
    await refused(send({ ...VAULT, ...signed(K1, c) }), 409, 'STRATEGY_NEEDS_WAY_BACK')
    bend = { guardians: [`0x5a7e${'f1'.repeat(18)}`, one.address.toLowerCase()] }
    expect((await ask()).status).toBe(200)
    delete w.h.env.MAMORU_TEAM_SAFE_BETA
    bend = { guardians: [one.address.toLowerCase()] }
    expect((await ask()).status).toBe(200)
  })

  test('a recovery that waits, a Safe held by others and a guardian that is not independent refuse it', async () => {
    const c = await asked()
    const request = { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '1' }
    for (const [b, code] of [[{ request }, 'RECOVERY_PENDING'], [{ heldByOthers: true }, 'SIGNER_NOT_OWNER'], [{ moduleProblem: { code: 'UNKNOWN_MODULE', modules: [] } }, 'UNKNOWN_MODULE'], [{ moduleEnabled: true, guardians: [WALLET], foundGuardians: [WALLET] }, 'UNKNOWN_GUARDIAN'], [{ guardiansIndependent: false }, 'STRATEGY_NEEDS_WAY_BACK'], [{ methods: { signing: 1, recovery: 1, ok: false } }, 'STRATEGY_NEEDS_WAY_BACK']] as [Partial<Deployed>, string][]) {
      bend = b
      await refused(ask(), 409, code)
      await refused(send({ ...VAULT, ...signed(K1, c) }), 409, code)
    }
  })

  test('not read refuses it, and says that and nothing else', async () => {
    const c = await asked()
    for (const [b, d] of [[{ state: 'not-read' }, null], [{ state: 'not-deployed' }, null], [{ safe: WALLET }, null], [{ chainId: 143 }, null], [{}, /guardian/]] as [typeof bend, RegExp | null][]) {
      bend = b
      down = d
      await refused(ask(), 503, 'STRATEGY_SECURITY_NOT_READ')
      await refused(send({ ...VAULT, ...signed(K1, c) }), 503, 'STRATEGY_SECURITY_NOT_READ')
    }
  })

  test('a second passkey that could not be checked on another Safe is not read, never missing', async () => {
    await open({ owners: [K2.proxy, SHARED] })
    w.second()
    w.flag('second_passkey_live')
    w.flag('approve_any_passkey')
    w.monad([K2.proxy, SHARED])
    w.broken.set('monad-rpc', 'down')
    // The recovery is enough on its own.
    expect((await ask()).status).toBe(200)
    bend = NO_RECOVERY
    await refused(ask(), 503, 'STRATEGY_SECURITY_NOT_READ')
    w.broken.clear()
    expect((await ask()).status).toBe(200)
    // Its other Safes, then who approves at all.
    w.fail(/FROM accounts WHERE user_id = \? AND account_key != \?/)
    await refused(ask(), 503, 'STRATEGY_SECURITY_NOT_READ')
    w.fail(/FROM second_passkeys WHERE account_key = \? ORDER/)
    await refused(ask(), 503, 'SIGNER_NOT_READ')
    w.fail(null)
    // The flags, for the first of the two that ask.
    let reads = 0
    const prepare = w.h.db.prepare
    w.h.db.prepare = (q) => {
      if (/FROM ops_flag_changes/.test(q) && ++reads === 2) throw new Error('D1_ERROR: internal error')
      return prepare(q)
    }
    await refused(ask(), 503, 'STRATEGY_SECURITY_NOT_READ')
    w.h.db.prepare = prepare
    w.chain[143] = { owners: [SHARED], nonce: 1n }
    await refused(ask(), 409, 'STRATEGY_NEEDS_WAY_BACK')
  })

  test('a choice made before stays when the account falls below the rule', async () => {
    await send({ ...VAULT, ...signed(K1, await asked()) })
    bend = NO_RECOVERY
    expect((await ask()).body.code).toBe('STRATEGY_NEEDS_WAY_BACK')
    expect((await view()).choice!.strategy).toBe('vault')
  })
})

describe('the flag and "Keep my pools" (ST-10, ST-16)', () => {
  test('S-11: off, or on for another account or for an environment, there is no new choice and nothing kept', async () => {
    await open({ flag: false })
    const closed = async () => {
      await refused(ask(), 409, 'STRATEGY_NOT_OFFERED')
      await refused(send({ ...VAULT, token: 'x' }), 409, 'STRATEGY_NOT_OFFERED')
      await refused(w.post('/strategy/keep', {}), 409, 'STRATEGY_NOT_OFFERED')
    }
    await closed()
    w.flag('strategies', true, '5a7e0000-0000-4000-8000-000000000000, prod, beta')
    await closed()
    expect(w.calls).toEqual([])
    w.flag('strategies', true, w.id.accountKey)
    await send({ ...VAULT, ...signed(K1, await asked()) })
    w.flag('strategies', false)
    expect((await ask()).body.code).toBe('STRATEGY_NOT_OFFERED')
    // The choice made stays, and is served.
    expect((await view()).choice!.strategy).toBe('vault')
    expect(Object.keys(await accountStrategies(w.h.db))).toEqual([w.id.accountKey])
  })

  test('S-07: "Keep my pools" is kept for the account, is no choice and can be followed by one', async () => {
    const kept = await w.post('/strategy/keep', {})
    expect([kept.status, kept.body]).toEqual([200, { choice: null, keptPools: true, choices: [] }])
    expect((await w.post('/strategy/keep', {})).status).toBe(200)
    expect(await accountStrategies(w.h.db)).toEqual({})
    expect(w.calls).toEqual([])
    // On another device of the owner.
    const other = await w.signIn(K1)
    expect(await (await w.h.request(`/api/accounts/${w.id.accountKey}/strategy`, { cookie: other.cookie! })).json()).toEqual({ choice: null, keptPools: true, choices: [] })
    expect((await send({ ...VAULT, ...signed(K1, await asked()) })).body).toMatchObject({ choice: { strategy: 'vault' }, keptPools: true })
  })

  test('without a session there is nothing to read', async () => {
    expect((await w.h.request(`/api/accounts/${w.id.accountKey}/strategy`)).status).toBe(401)
    expect((await w.post('/strategy/keep', {}, { cookie: 'x=y' })).status).toBe(401)
  })
})
