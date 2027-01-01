import { describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { guardianChangeTx, RECOVERY_MODULE, type GuardianChange } from '@mamoru/account/guardian'
import { grownTeamSafe, teamSafe, teamSafeConfig } from '@mamoru/account/team-safe'
import { accountSecurity, removalVerdict } from '@mamoru/account/security'
import { statusForRules } from '../../src/api/accounts/guardian.ts'
import type { Env } from '../../src/api/env.ts'
import { harness, ORIGIN, PASSKEY_A, register, sessionCookie } from './helpers.ts'
import { modulesAnswer, type OnModules } from './recovery-modules.ts'

// otto/mamoru#615: the team's Safe as a guardian, the Worker side. It is asked for by name: the address is this environment's own,
// what the operator builds must add exactly that one, and the status offers it only when the operator offers the same.

const FILE = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const STRANGER = getAddress(`0x5a7e${'0e'.repeat(18)}`) as Address
const people = [getAddress(`0x${'a1'.repeat(20)}`), getAddress(`0x${'a2'.repeat(20)}`)]
const [NOW, OLD] = [teamSafe(people, 1n), teamSafe(people)]
/** The one of beta: created by one signer. */
const ONE = teamSafe([people[0]!])
const [TEAM, at] = [NOW.address, NOW.address.toLowerCase()]
const SEVEN = RECOVERY_MODULE.toLowerCase()

type Body = Record<string, unknown>
type Built = (safe: Address, body: Body) => unknown
/** What an operator that adds `add` answers, and says so. */
const prepared = (safe: Address, change: GuardianChange, guardian: Address) => {
  const tx = guardianChangeTx(safe, change, 0n)
  return { prepareId: 'p1', action: 'setup', safe, chainId: 8453, safeTxHash: safeTxHashOf(safe, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: '0' }, guardian, guardians: change.add, enables: change.enable, module: change.module, waitSeconds: 604_800, expiresAt: 'x' }
}
/** An honest operator: the file when one was sent, then its own team address when asked. `enable`: the module is off. */
const honest = (team: Address = TEAM, enable = true): Built => (safe, body) => {
  const add = [...(body.guardian ? [getAddress(String(body.guardian)) as Address] : []), ...(body.team === true ? [team] : [])]
  return prepared(safe, { module: RECOVERY_MODULE, enable, add }, add[0]!)
}

/** `off`: a flag that is not on. `config`: MAMORU_TEAM_SAFE. `trial`: MAMORU_TEAM_SAFE_BETA. */
async function world(o: { built?: Built; off?: string; config?: string | null; trial?: string; former?: string; status?: () => Response } = {}) {
  const chain: { on: OnModules } = { on: {} }
  const seen: { path: string; body: Body }[] = []
  const status: { body: Body } = { body: {} }
  const chainFetch = async (_url: string, init: RequestInit) => {
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ data: Hex }] }
    return Response.json({ jsonrpc: '2.0', id, result: modulesAnswer(params[0].data, chain.on) })
  }
  const operatorFetch = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Body
    const { address } = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address }
    if (init?.method === 'GET') return o.status?.() ?? Response.json({ state: 'deployed', safe: address.toLowerCase(), moduleEnabled: true, guardians: [], owners: [], ...status.body })
    seen.push({ path: url.slice(url.indexOf('/guardian')), body })
    return Response.json(url.endsWith('/prepare') ? (o.built ?? honest())(address, body) : { state: 'done', safe: address })
  }
  const config = o.config === undefined ? teamSafeConfig(NOW) : o.config
  const h = harness(undefined, { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: 'operator-secret-for-tests-only-0123456789', BASE_RPC_URLS: 'https://one.test/rpc,https://two.test/rpc', ...(config !== null ? { MAMORU_TEAM_SAFE: config } : {}), ...(o.trial !== undefined ? { MAMORU_TEAM_SAFE_BETA: o.trial } : {}), ...(o.former !== undefined ? { MAMORU_TEAM_SAFE_FORMER: o.former } : {}) }, operatorFetch, chainFetch })
  const flag = (f: string, on: number, accounts: string | null = null) => h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, ?, 't', 't', '2026-09-01T00:00:00Z', ?)").run(f, on, accounts)
  for (const f of ['guardian_recovery', 'recovery_alert_banner', 'approve_any_passkey', 'second_passkey_live', 'team_guardian']) if (f !== o.off) flag(f, 1)
  const res = await register(h, PASSKEY_A)
  const cookie = sessionCookie(res)
  const acc = (await res.json()) as { accountKey: string; address: Address }
  const req = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const r = await h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/guardian${path}`, { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}), headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
    return { status: r.status, body: (await r.json()) as Body & { code?: string; team?: unknown; guardians?: string[] } }
  }
  return {
    chain,
    seen,
    flag,
    post: (p: string, b: unknown) => req('POST', p, b),
    /** `team` of the status, when the operator's own answer is `says`. */
    team: async (says: Body = {}) => ((status.body = says), (await req('GET', '')).body.team),
    /** The database does not answer for the flags. */
    noFlags: () => {
      const prepare = h.db.prepare.bind(h.db)
      h.db.prepare = ((sql: string) => {
        if (sql.includes('ops_flag_changes')) throw new Error('D1_ERROR: network connection lost')
        return prepare(sql)
      }) as typeof h.db.prepare
    },
    raw: async () => h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/guardian`, { headers: { cookie, origin: ORIGIN } }, h.env),
    acc,
    env: h.env,
    db: h.db,
    /** What the operator was told at the last send. */
    sent: () => seen.filter((x) => x.path === '/guardian').at(-1)?.body,
    beta: () => void h.db.raw.query("UPDATE accounts SET env = 'beta' WHERE account_key = ?").run(acc.accountKey),
    withFile: () => void h.db.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(FILE.address, acc.accountKey),
    /** The file's signed challenge. */
    proof: async () => {
      const c = (await req('POST', '/challenge', { address: FILE.address })).body as { nonce: string; message: string }
      return { nonce: c.nonce, proof: { kind: 'recovery-file', address: FILE.address, message: c.message, signature: await FILE.signMessage({ message: c.message }) } }
    },
  }
}

const none = { offered: false, address: null, on: false, keys: null }
const offers = (address: string | null = at) => ({ team: { offered: true, address, on: false } })

describe("the team's Safe in the status (#615)", () => {
  test('offered only when the operator offers the same one and recovery is on for the account', async () => {
    const w = await world()
    expect(await w.team(offers())).toEqual({ offered: true, address: at, on: false, keys: 2 })
    expect(await w.team(offers(TEAM))).toEqual({ offered: true, address: at, on: false, keys: 2 })
    // It does not offer it, it is an operator from before, or it has another one.
    for (const says of [{ team: { offered: false, address: at, on: false } }, {}, offers(OLD.address), offers(null)]) expect([says, await w.team(says)]).toEqual([says, none])
    w.flag('recovery_alert_banner', 0)
    expect(await w.team(offers())).toEqual(none)
    for (const off of ['guardian_recovery', 'team_guardian']) expect(await (await world({ off })).team(offers())).toEqual(none)
  })

  test('one created by one signer, before and after it grows, is for the accounts of beta named one by one, though the operator offers it to all', async () => {
    const mine = ONE.address.toLowerCase()
    const sig = { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' }
    const GROWN = grownTeamSafe(ONE, people[1]!).safe
    for (const [beta, config] of [[ONE, null], [ONE, teamSafeConfig(NOW)], [GROWN, null], [GROWN, teamSafeConfig(NOW)]] as const) {
      const w = await world({ config, trial: teamSafeConfig(beta), built: honest(ONE.address) })
      const key = w.acc.accountKey
      const refused = async (why: string, withFile = false) => {
        expect([why, await w.team(offers(mine))]).toEqual([why, none])
        // Asked for by name it is the one for everybody, if there is one, and never this one: what this operator adds is refused.
        w.seen.length = 0
        for (const body of [{ team: true }, ...(withFile ? [{ ...(await w.proof()), team: true }] : [])]) expect([why, (await w.post('/prepare', body)).body.code]).toEqual([why, config ? 'BUILD_MISMATCH' : 'TEAM_NOT_OFFERED'])
        if (!config) expect(w.seen).toEqual([])
        // Nor at the send, whatever the page says it asked for.
        await w.post('', { ...sig, team: ONE.address })
        expect([why, w.sent()!.team]).toEqual([why, config ? NOW.address : null])
        // Named to whoever has it, all the same, with the one key it needs for certain.
        expect(await w.team({ ...offers(mine), guardians: [mine] })).toEqual({ offered: false, address: mine, on: true, keys: 1 })
      }
      await refused('production', true)
      w.flag('team_safe_trial', 1, key)
      await refused('named by mistake in production', true)
      w.beta()
      expect(await w.team(offers(mine))).toEqual({ offered: true, address: mine, on: false, keys: 1 })
      expect(await w.team(offers())).toEqual(none)
      expect((await w.post('/prepare', { team: true })).status).toBe(200)
      await w.post('', sig)
      expect(w.sent()).toEqual({ ...sig, team: ONE.address })
      // By its Safe too. And every way to have the flag on without the account's name in the change.
      for (const [accounts, on] of [[null, false], [w.acc.address, true], ['*', false], [`acct_other,${key}`, true], ['beta', false], [key, true], ['beta,prod,*', false], [key, true], ['acct_other', false], [key, true], ['[oops', false]] as const) {
        w.flag('team_safe_trial', 1, accounts)
        if (on) expect([accounts, await w.team(offers(mine))]).toEqual([accounts, { offered: true, address: mine, on: false, keys: 1 }])
        else await refused(`on for ${accounts}`)
      }
      w.flag('team_safe_trial', 0, key)
      await refused('off', true)
      w.flag('team_safe_trial', 1, key)
      w.noFlags()
      expect(await w.team(offers(mine))).toEqual(none)
      expect(await w.team({ guardians: [mine] })).toMatchObject({ on: true, address: mine })
    }
    // With none of its own, an account of the trial is offered the one for everybody.
    const w = await world()
    w.beta()
    w.flag('team_safe_trial', 1, w.acc.accountKey)
    expect(await w.team(offers())).toEqual({ offered: true, address: at, on: false, keys: 2 })
  })

  test('the one that one key controls can always be removed, on the list or not, also as the last way back; the one for everybody cannot', async () => {
    const w = await world({ trial: teamSafeConfig(ONE) })
    const owners = ['0x94a4f6affbd8975951142c3999aeab7ecee555c2']
    const holds = (...g: Address[]) => ({ owners, guardians: g.map((x) => x.toLowerCase()), guardianThreshold: '1', module: SEVEN, guardiansIndependent: true, methods: { signing: 1, recovery: 1, ok: true }, threshold: '1', modules: [], request: null })
    const remove = async (g: Address, ...beside: Address[]) => {
      await w.team(holds(g, ...beside))
      w.seen.length = 0
      const r = await w.post('/remove/prepare', { guardian: g })
      return [r.body.code, w.seen.map((x) => x.path)]
    }
    // The operator, which decides on the chain as it is, is asked; what this one answers is no removal.
    expect(await remove(ONE.address)).toEqual(['BUILD_MISMATCH', ['/guardian/remove/prepare']])
    expect(await remove(NOW.address)).toEqual(['SIGNER_LAST_METHOD', []])
    expect(await remove(STRANGER)).toEqual(['SIGNER_LAST_METHOD', []])
    // And it does not let the file go; the one for everybody does.
    expect(await remove(STRANGER, ONE.address)).toEqual(['SIGNER_LAST_METHOD', []])
    expect(await remove(STRANGER, NOW.address)).toEqual(['BUILD_MISMATCH', ['/guardian/remove/prepare']])
  })

  test('none configured, or a value that cannot be read: not offered, whatever the operator says', async () => {
    for (const config of [null, TEAM, `${people[0]},${people[1]}`]) {
      const w = await world({ config })
      for (const says of [offers(), { ...offers(), guardians: [at] }]) expect([config, await w.team(says)]).toEqual([config, none])
      // Asked by name, and at the send, it is none too.
      expect((await w.post('/prepare', { team: true })).body.code).toBe('TEAM_NOT_OFFERED')
      await w.post('', { prepareId: 'p1' })
      expect(w.sent()!.team).toBeNull()
    }
  })

  test('of what the operator says and what is configured here, the one that trusts it less is right', async () => {
    const mine = ONE.address.toLowerCase()
    const [o, n] = [OLD.address.toLowerCase(), NOW.address.toLowerCase()]
    const says = (address: string, keys: 1 | 2 | undefined, more: Body = {}) => ({ team: { offered: false, address, on: true, ...(keys ? { keys } : {}) }, ...more })
    const all = async (w: Awaited<ReturnType<typeof world>>, body: Body) => {
      await w.team(body)
      const { team, uncountedGuardians } = ((await (await w.raw()).json()) as Body)
      return [team, uncountedGuardians]
    }
    const on = (address: string, keys: 1 | 2) => ({ offered: false, address, on: true, keys })
    // This side knows none, or not that one: what the operator says of it holds. With no word on its keys, it is one.
    for (const config of [null, undefined]) {
      const w = await world(config === null ? { config } : {})
      for (const [keys, is] of [[1, 1], [2, 2], [undefined, 1]] as const) expect([keys, ...(await all(w, says(mine, keys, { guardians: [mine] })))]).toEqual([keys, on(mine, is), undefined])
      expect(await all(w, says(getAddress(mine), 1, { guardians: [mine], uncountedGuardians: [getAddress(mine)] }))).toEqual([on(mine, 1), [mine]])
      // Said to be on, and not among the guardians, or with the module off: it is not.
      expect(await all(w, says(mine, 1, { guardians: [FILE.address.toLowerCase()] }))).toEqual([none, undefined])
      expect(await all(w, says(mine, 1, { guardians: [mine], moduleEnabled: false }))).toEqual([none, undefined])
    }
    // Two keys here and one there, or one here and two there: one.
    const w = await world({ trial: teamSafeConfig(ONE), former: teamSafeConfig(OLD) })
    expect(await all(w, says(n, 1, { guardians: [n] }))).toEqual([on(n, 1), undefined])
    expect(await all(w, says(mine, 2, { guardians: [mine] }))).toEqual([on(mine, 1), [mine]])
    expect(await all(w, says(n, 2, { guardians: [n] }))).toEqual([on(n, 2), undefined])
    // A value that is blank here is none, as if it was not there: nothing is unreadable, and the others are what they are.
    const blank = await world({ trial: ' ', former: '' })
    expect(await all(blank, says(n, 2, { guardians: [n] }))).toEqual([on(n, 2), undefined])
    // One of before counts for nobody, and one the operator read as wrong does not either: one key is enough for all that anybody knows.
    expect(await all(w, says(o, 2, { guardians: [o] }))).toEqual([on(o, 1), [o]])
    expect(await all(w, says(n, 2, { guardians: [n], uncountedGuardians: [n] }))).toEqual([on(n, 1), [n]])
    // Another one that each names: the one that needs a single key.
    for (const [a, b] of [[says(mine, 1), n], [says(n, 2), mine]] as const) expect((await all(w, { ...a, guardians: [mine, n, b] }))[0]).toEqual(on(mine, 1))
  })

  test('a value that cannot be read beside a Safe that is on: no guardian is counted on, whoever it is, and the one with one key can still go', async () => {
    const mine = ONE.address.toLowerCase()
    const [passkey, wallet, f] = ['0x94a4f6affbd8975951142c3999aeab7ecee555c2', `0x5a7e${'0f'.repeat(18)}`, FILE.address.toLowerCase()]
    const quiet = console.error
    const logged: string[] = []
    console.error = (...a: unknown[]) => void logged.push(a.join(' '))
    try {
      // The operator reads all three; here one of before is broken, or the one of beta itself, or the one for everybody.
      for (const [name, o] of [['MAMORU_TEAM_SAFE_FORMER', { trial: teamSafeConfig(ONE), former: `${teamSafeConfig(OLD)};` }], ['MAMORU_TEAM_SAFE_BETA', { trial: ',' }], ['MAMORU_TEAM_SAFE', { config: `${teamSafeConfig(NOW)}/`, trial: teamSafeConfig(ONE) }]] as const) {
        const w = await world(o)
        const says = (guardians: string[], owners: string[], more: Body = {}) => ({ team: { offered: false, address: mine, on: true, keys: 1 }, uncountedGuardians: [mine], guardians, owners, guardianThreshold: '1', module: SEVEN, guardiansIndependent: true, methods: { signing: owners.length, recovery: 1, ok: true }, threshold: '1', modules: [], request: null, ...more })
        const code = async (body: Body, target: { kind: 'owner' | 'recovery-file'; address: string }, others = false) => {
          const env = { ...w.env, DB: w.db } as Env
          const read = await statusForRules(env, { account_key: w.acc.accountKey, owners_json: JSON.stringify(owned) }, { status: 200, text: JSON.stringify({ state: 'deployed', moduleEnabled: true, ...body }), type: '' })
          const v = removalVerdict(read!, passkey, target, others)
          return [v.ok ? 'ok' : v.code, accountSecurity(read!, false).known && (accountSecurity(read!, false) as { recoveryFile: boolean }).recoveryFile]
        }
        const owned = [passkey, wallet]
        for (const guardians of [[mine], [mine, f]]) {
          expect([name, ...(await code(says(guardians, [passkey]), { kind: 'recovery-file', address: mine }))]).toEqual([name, 'ok', false])
          // The last second signer stays, with and without the file and with a Safe on another network.
          for (const others of [false, true]) expect([name, ...(await code(says(guardians, [wallet, passkey]), { kind: 'owner', address: wallet }, others))]).toEqual([name, 'SIGNER_LAST_METHOD', false])
          // Nor does the file go from an account with one passkey, though the operator sent no word of the team.
          if (guardians.length > 1) for (const more of [{}, { team: undefined, uncountedGuardians: undefined }]) expect([name, ...(await code(says(guardians, [passkey], more), { kind: 'recovery-file', address: f }))]).toEqual([name, 'SIGNER_LAST_METHOD', false])
        }
        // The status says the same, and offers nothing; by address nothing is taken, for it may be the team's.
        expect(await w.team({ ...says([mine], [passkey]), team: { offered: true, address: mine, on: true, keys: 1 } })).toEqual({ offered: false, address: mine, on: true, keys: 1 })
        expect(await (await w.raw()).json()).toMatchObject({ guardiansIndependent: false, uncountedGuardians: [mine] })
        expect(await w.team({ ...offers(), guardians: [] })).toEqual(none)
        expect((await w.post('/safe/prepare', { address: STRANGER })).body.code).toBe('GUARDIAN_NOT_OFFERED')
        expect(w.seen).toEqual([])
        // And the operator is asked for the removal of the one that has one key.
        await w.team(says([mine], [passkey]))
        await w.post('/remove/prepare', { guardian: ONE.address })
        expect(w.seen.map((x) => x.path)).toEqual(['/guardian/remove/prepare'])
        expect(logged.some((l) => l.includes(name))).toBe(true)
        logged.length = 0
      }
    } finally {
      console.error = quiet
    }
  })

  test('on: the one of now or of before, whatever the switches and the operator say, and then not offered', async () => {
    for (const off of [undefined, 'guardian_recovery', 'team_guardian']) {
      const w = await world({ former: teamSafeConfig(OLD), ...(off ? { off } : {}) })
      expect(await w.team({ ...offers(), guardians: [FILE.address.toLowerCase(), at] })).toEqual({ offered: false, address: at, on: true, keys: 2 })
      expect(await w.team({ ...offers(), guardians: [OLD.address.toLowerCase()] })).toEqual({ offered: false, address: OLD.address.toLowerCase(), on: true, keys: 1 })
      // On a module that is off, or somebody else's: not on.
      expect(await w.team({ moduleEnabled: false, guardians: [at] })).toEqual(none)
      expect(await w.team({ guardians: [STRANGER.toLowerCase()] })).toEqual(none)
    }
  })

  test('what could not be told goes out without the offer, whatever the operator says', async () => {
    const w = await world()
    expect(await w.team(offers())).toMatchObject({ offered: true })
    // A list that is not one, and flags that cannot be read.
    expect(await w.team({ ...offers(), guardians: null })).toEqual(none)
    w.noFlags()
    expect(await w.team(offers())).toEqual(none)
  })

  test('an answer of the operator that is not JSON, or not a status, passes as it came', async () => {
    const said: unknown[] = []
    const error = console.error
    console.error = (...a: unknown[]) => void said.push(a[0])
    try {
      const w = await world({ status: () => new Response('<html>', { status: 502, headers: { 'content-type': 'text/html' } }) })
      expect((await w.raw()).status).toBe(502)
      expect(await (await w.raw()).text()).toBe('<html>')
    } finally {
      console.error = error
    }
    expect(said).not.toContain('team Safe not told')
  })

  test('a status that was not read says nothing of it', async () => {
    const w = await world()
    // Whatever the operator says beside it.
    for (const state of ['not-read', 'not-deployed']) for (const says of [{}, offers()]) expect(await w.team({ state, ...says })).toBeUndefined()
    expect((await (await w.raw()).json()) as unknown).toMatchObject({ state: 'not-deployed' })
  })
})

describe("asking for the team's Safe, by name (#615)", () => {
  const refused = { status: 502, body: { code: 'BUILD_MISMATCH' } }

  test('alone: the operator is told its name and nothing else, and what comes back must add exactly the configured one', async () => {
    const w = await world()
    const r = await w.post('/prepare', { team: true, guardian: STRANGER, address: STRANGER })
    expect([r.status, r.body.guardians, w.seen]).toEqual([200, [TEAM], [{ path: '/guardian/prepare', body: { team: true } }]])
    for (const built of [honest(STRANGER), honest(OLD.address), (safe: Address) => prepared(safe, { module: RECOVERY_MODULE, enable: true, add: [TEAM, STRANGER] }, TEAM)]) expect(await (await world({ built })).post('/prepare', { team: true })).toMatchObject(refused)
  })

  test('with the file in one approval: both and nobody else, and the proof is the file\'s', async () => {
    const w = await world()
    const r = await w.post('/prepare', { ...(await w.proof()), team: true })
    expect([r.status, r.body.guardians]).toEqual([200, [FILE.address, TEAM]])
    expect(w.seen[0]!.body).toMatchObject({ guardian: FILE.address, team: true, proof: { kind: 'recovery-file' } })
    // One of the two left out, or the team added when nobody asked for it.
    const only = await world({ built: (safe, b) => honest()(safe, { ...b, team: undefined }) })
    expect(await only.post('/prepare', { ...(await only.proof()), team: true })).toMatchObject(refused)
    const extra = await world({ built: (safe, b) => honest()(safe, { ...b, team: true }) })
    expect(await extra.post('/prepare', await extra.proof())).toMatchObject(refused)
    // Without a good proof, nothing: the name does not stand in for it.
    expect(await w.post('/prepare', { nonce: 'x', team: true })).toMatchObject({ status: 400 })
    expect(await w.post('/prepare', { proof: {}, team: true })).toMatchObject({ status: 400 })
  })

  test('an account created with its file: the team is prepared beside it and sent; another file is not', async () => {
    const w = await world({ built: honest(TEAM, false) })
    w.withFile()
    w.chain.on = { [SEVEN]: { guardians: [FILE.address] } }
    expect(await w.post('/prepare', { team: true })).toMatchObject({ status: 200, body: { guardians: [TEAM], enables: false } })
    expect(await w.post('', { prepareId: 'p1', authenticatorData: 'a', clientDataJSON: 'b', signature: 'c' })).toMatchObject({ status: 200, body: { state: 'done' } })
    expect(w.seen.map((s) => s.path)).toEqual(['/guardian/prepare', '/guardian'])
    expect(await w.post('/prepare', { nonce: 'x', proof: {}, team: true })).toMatchObject({ status: 409, body: { code: 'GUARDIAN_PRESENT' } })
    expect(w.seen).toHaveLength(2)
  })

  test('otto/mamoru#613: another file goes on an account created with one once two providers say that its home does not hold it', async () => {
    const other = getAddress(`0x5a7e${'0'.repeat(35)}1`) as Address
    const w = await world()
    w.db.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(other, w.acc.accountKey)
    const asks = async () => [(await w.post('/challenge', { address: FILE.address })).body.code, (await w.post('/prepare', { nonce: 'x', proof: {} })).body.code, (await w.post('/safe/prepare', { address: OLD.address })).body.code]
    w.chain.on = { [SEVEN]: { guardians: [other] } }
    expect([await asks(), w.seen]).toEqual([Array(3).fill('GUARDIAN_PRESENT'), []])
    w.chain.on = {}
    expect((await w.post('/challenge', { address: FILE.address })).status).toBe(200)
    expect((await w.post('/prepare', await w.proof())).status).toBe(200)
    expect(w.seen.map((s) => s.body.guardian)).toEqual([FILE.address])
    // One provider alone is not enough to say that it left, and where no file is offered nobody is asked.
    w.env.BASE_RPC_URLS = 'https://one.test/rpc'
    expect(await asks()).toEqual(Array(3).fill('CHAIN_UNREADABLE'))
    w.flag('guardian_recovery', 0)
    expect([await asks(), w.seen.length]).toEqual([Array(3).fill('GUARDIAN_PRESENT'), 1])
  })

  test('not configured, or recovery not on for the account: refused, and the operator is not asked', async () => {
    for (const config of [null, 'none']) {
      const w = await world({ config })
      expect([await w.post('/prepare', { team: true }), w.seen]).toEqual([expect.objectContaining({ status: 409, body: expect.objectContaining({ code: 'TEAM_NOT_OFFERED' }) }), []])
      expect(await w.post('/prepare', { ...(await w.proof()), team: true })).toMatchObject({ status: 409, body: { code: 'TEAM_NOT_OFFERED' } })
    }
    const w = await world({ off: 'guardian_recovery' })
    expect([(await w.post('/prepare', { team: true })).body.code, w.seen]).toEqual(['GUARDIAN_NOT_OFFERED', []])
    // Its own switch off: the file goes on as before.
    const file = await world({ off: 'team_guardian' })
    expect([(await file.post('/prepare', { team: true })).body.code, (await file.post('/prepare', { ...(await file.proof()), team: true })).body.code, file.seen]).toEqual(['TEAM_NOT_OFFERED', 'TEAM_NOT_OFFERED', []])
    expect((await file.post('/prepare', await file.proof())).status).toBe(200)
  })

  test('without `team: true` every refusal is the one of before, in the same order, with one configured or not', async () => {
    for (const config of [null, undefined]) {
      const w = await world({ config, off: 'guardian_recovery' })
      const asked = [{}, 'null', 'not json', { team: false }, { team: 'yes' }, { nonce: 'x', proof: {} }, `"${'x'.repeat(40_000)}"`]
      for (const body of asked) expect((await w.post('/prepare', body)).body.code).toBe('GUARDIAN_NOT_OFFERED')
      w.withFile()
      for (const body of asked) expect((await w.post('/prepare', body)).body.code).toBe('GUARDIAN_PRESENT')
      const on = await world({ config })
      expect((await on.post('/prepare', `"${'x'.repeat(400_000)}"`)).status).toBe(413)
      for (const body of [{}, 'null', 'not json', { team: false }, { team: 1 }]) expect(await on.post('/prepare', body)).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } })
      expect([w.seen, on.seen]).toEqual([[], []])
    }
  })

  test('never by address: neither the one of now nor one of before is taken as a Safe of the owner\'s own', async () => {
    const w = await world({ former: teamSafeConfig(OLD) })
    for (const address of [TEAM, at, OLD.address]) expect(await w.post('/safe/prepare', { address })).toMatchObject({ status: 400, body: { code: 'BAD_REQUEST' } })
    expect(w.seen).toEqual([])
    expect((await w.post('/safe/prepare', { address: STRANGER })).status).toBe(200)
  })
})
