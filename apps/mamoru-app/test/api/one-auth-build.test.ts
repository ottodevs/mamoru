import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { getAddress } from 'viem'
import type { MigrateV4Input } from '@mamoru/domain'
import { buildMigrateV4 } from '@mamoru/account/one-auth'
import { baseRegistry, ethereumRegistry, monadRegistry, registryFor } from '@mamoru/registry'
import { pinTestA1 } from '../../../../packages/account/one-auth/pin-fixture.ts'
import type { RemoteSpec } from '@mamoru/domain'
import { liveWmonUsdcMonadV6 } from '@mamoru/policy'
import { remoteInput, remoteSafe } from '@mamoru/account/remote'
import { guardianFollow, RECOVERY_MODULE, type GuardianFollow, type GuardiansHeld } from '@mamoru/account/guardian'
import { withPinnedV3 } from '../../../../packages/account/remote/fixture.ts'
import { accountContext } from '../../src/api/accounts/operator.ts'
import { upsertRemoteSleeve } from '../../src/api/remote.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { harness, PASSKEY_A, register, sessionCookie } from './helpers.ts'
import { modulesAnswer, type OnModules } from './recovery-modules.ts'

// otto/mamoru#311 (#295, #333): the Worker rebuilds every one-authorization Safe tx with buildMigrateV4 before the
// owner is asked to sign it, and forwards the Ethereum sibling's routes.

const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
const ZERO = '0x0000000000000000000000000000000000000000' as const
const KEY = '0x000000000000000000000000000000000000dEaD' as const

// #356: step 0 pins the one remote its session may register; a remote's step names none.
const homeOf = (b: AccountRow): MigrateV4Input => ({ chainId: 8453, safe: b.address as `0x${string}`, safeNonce: '0', step: 0, capUsdc: '1000000000', sessionKey: KEY, generation: '1', admit: [], oldPermissionIds: [], removeIds: [], noncesBefore: [], home: ZERO, homeDomain: 0 })
const home = (b: AccountRow): MigrateV4Input => ({ ...homeOf(b), remote: { domain: 15, sessionKey: '0x000000000000000000000000000000000000f00d' } }) // MONAD_PIN
const sibling = (b: AccountRow): MigrateV4Input => ({ ...homeOf(b), chainId: 1, step: 1, home: b.address as `0x${string}`, homeDomain: 6 })
const offer = (input: MigrateV4Input, tamper: Partial<{ safeTxHash: string }> = {}) => {
  const built = buildMigrateV4(input, registryFor(input.chainId))
  return { safe: input.safe, chainId: input.chainId, safeTxHash: tamper.safeTxHash ?? built.safeTxHash, summary: [], expiresAt: 'x', prepareId: 'p1', input }
}

const SPEC: RemoteSpec = { chainId: 143, policyId: liveWmonUsdcMonadV6.policyId, sessionKey: KEY, validAfter: 1_790_000_000, validUntil: 1_821_536_000, capUsdc: '1000000000' }

// #356 review P1-2: the remote session key the Monad operator gives for the account (`POST remote-key` there).
const MONAD_PIN = '0x000000000000000000000000000000000000f00d'

/**
 * `holds`: what the recovery modules hold for the home, as the Worker's own nodes say it; `there`: the same of the Safe on Ethereum. By
 * default nothing, and no Safe there. Null: those nodes do not answer. `second`: what the second one says, where it is another thing.
 */
type Reads = { holds?: OnModules | 'none' | null; there?: OnModules | 'none' | null; second?: { holds?: OnModules | 'none'; there?: OnModules | 'none' }; /** The file the account was created with. */ created?: string; /** The nonce of a Safe, as each of the two nodes says it: 0 unless said. */ nonces?: Partial<Record<Network, [bigint, bigint]>> }
type Network = 'home' | 'ethereum' | 'monad'

async function world(prepare: (b: AccountRow) => unknown, opts: { sleeve?: boolean; pin?: string | null; scope?: 'mine' | 'other' } & Reads = {}) {
  let base!: AccountRow
  const seen: string[] = []
  const operatorFetch = async (url: string, init: RequestInit) => {
    seen.push(`${init.method} ${new URL(url).host}${new URL(url).pathname}`)
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    if (init.method === 'POST' && url.startsWith('https://monad.test/') && url.endsWith('/remote-key')) {
      const pin = opts.pin === undefined ? MONAD_PIN : opts.pin
      return pin === null ? new Response('{}', { status: 503 }) : json({ sessionKey: pin })
    }
    if (init.method === 'POST' && url.endsWith('/prepare')) {
      const out = prepare(base)
      return out instanceof Response ? out : json(out)
    }
    return json({ state: 'none' })
  }
  const says = { holds: {}, there: 'none' as const, ...opts }
  const chainFetch = async (url: string, init: RequestInit) => {
    const [node, network] = new URL(url).hostname.split('.') as [string, Network]
    const which = network === 'home' ? 'holds' : 'there'
    const on = network === 'monad' ? {} : (node === 'two' ? opts.second?.[which] : undefined) ?? says[which]
    seen.push(`read ${network}`)
    if (on === null) return new Response('down', { status: 503 })
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ data: `0x${string}` }] }
    return Response.json({ jsonrpc: '2.0', id, result: modulesAnswer(params[0].data, on, { home: 8453, ethereum: 1, monad: 143 }[network], opts.nonces?.[network]?.[node === 'two' ? 1 : 0]) })
  }
  const urls = (network: string) => ['one', 'two'].map((node) => `https://${node}.${network}.test/rpc`).join(',')
  const h = harness(undefined, { chainFetch, env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_URL_143: 'https://monad.test', OPERATOR_SECRET, BASE_RPC_URLS: urls('home'), MONAD_RPC_URLS: urls('monad'), ETHEREUM_RPC_URLS: urls('ethereum'), ETH_RPC_URL: 'https://two.ethereum.test/rpc' }, operatorFetch, remoteRegistry: () => withPinnedV3() })
  const res = await register(h, PASSKEY_A)
  const cookie = sessionCookie(res)
  const { accountKey } = (await res.json()) as { accountKey: string }
  if (opts.created) h.db.raw.query('UPDATE accounts SET guardian = ? WHERE account_key = ?').run(opts.created, accountKey)
  base = h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(accountKey) as AccountRow
  if (opts.scope)
    h.db.raw
      .query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('one_auth_v4', 1, 'ot', 'test', '2026-12-06T00:00:00Z', ?)`)
      .run(JSON.stringify([opts.scope === 'mine' ? accountKey : 'acct_someone_else']))
  if (opts.sleeve) await upsertRemoteSleeve(h.db, base, { chainId: 143, address: remoteSafe(remoteInput(accountContext(base), SPEC, withPinnedV3())).address as `0x${string}`, spec: SPEC }, new Date())
  const sleeveAddress = () => (h.db.raw.query('SELECT address FROM accounts WHERE chain_id = 143').get() as { address: `0x${string}` } | null)?.address
  const call = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set('cookie', cookie)
    if (init.method === 'POST') {
      headers.set('origin', 'https://app.mamoru.lol')
      headers.set('content-type', 'application/json')
    }
    return h.app.request(`https://app.mamoru.lol/api/accounts/${accountKey}${path}`, { ...init, headers }, h.env)
  }
  return { call, seen, base: () => base, sleeveAddress, db: h.db }
}

describe('#348: an operator without V4 pinned on Ethereum', () => {
  test("ethereum-sibling: the operator's 404 SIBLING_NOT_OFFERED reaches the app as is (#243: the UI falls back to plain Start)", async () => {
    const t = await world(() => new Response(JSON.stringify({ error: 'Mamoru on Ethereum is not available for this account yet', code: 'SIBLING_NOT_OFFERED' }), { status: 404, headers: { 'content-type': 'application/json' } }))
    const res = await t.call('/ethereum-sibling/prepare', { method: 'POST', body: '{}' })
    expect(res.status).toBe(404)
    expect(((await res.json()) as { code: string }).code).toBe('SIBLING_NOT_OFFERED')
  })

  test('a one-authorization prepare cannot be rebuilt, so it is refused (BUILD_MISMATCH), nothing to sign', async () => {
    const input = (b: AccountRow) => ({ safe: b.address, chainId: 8453, safeTxHash: `0x${'12'.repeat(32)}`, summary: [], expiresAt: 'x', prepareId: 'p1', input: home(b) })
    const t = await world(input)
    const res = await t.call('/migrate-v4/prepare', { method: 'POST', body: '{}' })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { code: string }).code).toBe('BUILD_MISMATCH')
  })
})

describe('one-authorization prepares are rebuilt by the Worker (#311)', () => {
  // #348: a test A1 stack pinned in memory on the three chains, over T8's pins in the registry files.
  const unpin: (() => void)[] = []
  beforeAll(() => unpin.push(...[baseRegistry, monadRegistry, ethereumRegistry].map(pinTestA1)))
  afterAll(() => unpin.splice(0).forEach((u) => u()))
  for (const route of ['activate', 'migrate-v4']) {
    test(`${route}/prepare: the builder's tx for this account passes untouched`, async () => {
      const t = await world((b) => offer(home(b)))
      const res = await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })
      expect(res.status).toBe(200)
      expect(((await res.json()) as { prepareId: string }).prepareId).toBe('p1')
    })

    test(`${route}/prepare: a hash that is not the builder's is refused, nothing to sign`, async () => {
      const t = await world((b) => offer(home(b), { safeTxHash: `0x${'12'.repeat(32)}` }))
      const res = await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })
      expect(res.status).toBe(502)
      expect(((await res.json()) as { code: string }).code).toBe('BUILD_MISMATCH')
    })

    test(`${route}/prepare: another Safe than this account is refused`, async () => {
      const t = await world((b) => offer({ ...home(b), safe: '0x00000000000000000000000000000000000b0b00' }))
      expect((await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })).status).toBe(502)
    })
  }

  // #356 review P1-2: the pin is checked against the Monad operator, never taken from the Base operator alone.
  for (const route of ['activate', 'migrate-v4']) {
    test(`${route}/prepare: the pinned remote is the Monad operator's key for this account (asked by the Worker)`, async () => {
      const t = await world((b) => offer(home(b)))
      expect((await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })).status).toBe(200)
      expect(t.seen.some((x) => x.startsWith('POST monad.test/') && x.endsWith('/remote-key'))).toBe(true)
    })

    test(`${route}/prepare: a Base operator pinning a key of its own is refused, nothing to sign`, async () => {
      const own = '0x000000000000000000000000000000000000bad0'
      const t = await world((b) => offer({ ...home(b), remote: { domain: 15, sessionKey: own } }))
      const res = await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })
      expect(res.status).toBe(502)
      expect(((await res.json()) as { code: string }).code).toBe('BUILD_MISMATCH')
      // the hash matches the operator's input: only the Worker's own ask of the Monad operator catches it
      const w2 = await world((b) => offer({ ...home(b), remote: { domain: 15, sessionKey: own } }), { pin: own })
      expect((await w2.call(`/${route}/prepare`, { method: 'POST', body: '{}' })).status).toBe(200)
    })

    test(`${route}/prepare: the Monad key on another domain is refused`, async () => {
      const t = await world((b) => offer({ ...home(b), remote: { domain: 0, sessionKey: MONAD_PIN } }))
      expect((await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })).status).toBe(502)
    })

    test(`${route}/prepare: the Monad operator unreachable: 503 REMOTE_PIN_UNAVAILABLE, nothing to sign`, async () => {
      const t = await world((b) => offer(home(b)), { pin: null })
      const res = await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })
      expect(res.status).toBe(503)
      expect(((await res.json()) as { code: string }).code).toBe('REMOTE_PIN_UNAVAILABLE')
    })

    test(`${route}/prepare: no remote pinned (null) needs no Monad answer`, async () => {
      const t = await world((b) => offer({ ...home(b), remote: null }), { pin: null })
      expect((await t.call(`/${route}/prepare`, { method: 'POST', body: '{}' })).status).toBe(200)
      expect(t.seen.some((x) => x.endsWith('/remote-key'))).toBe(false)
    })
  }

  test('migrate-v4/prepare step 1 through the Base account: a Safe on Monad its keys do not give is refused', async () => {
    const t = await world((b) => offer({ ...homeOf(b), chainId: 143, step: 1, safe: '0x00000000000000000000000000000000000b0b00', home: b.address as `0x${string}`, homeDomain: 6 }))
    const res = await t.call('/migrate-v4/prepare', { method: 'POST', body: '{"step":1}' })
    expect(res.status).toBe(502)
  })

  test('activate/prepare without input (an old activation) passes as before, outside the one-authorization scope', async () => {
    const old = () => ({ safe: '0x1', chainId: 8453, safeTxHash: '0x2', summary: [], expiresAt: 'x', prepareId: 'p1' })
    expect((await (await world(old)).call('/activate/prepare', { method: 'POST', body: '{}' })).status).toBe(200)
    expect((await (await world(old, { scope: 'other' })).call('/activate/prepare', { method: 'POST', body: '{}' })).status).toBe(200)
  })

  // #356 review r3 (P1): in the scope a Start is a V4 session; leaving `input` out would skip the rebuild and the pin check.
  test('activate/prepare without input for an account in the one-authorization scope is refused, nothing to sign', async () => {
    const t = await world(() => ({ safe: '0x1', chainId: 8453, safeTxHash: '0x2', summary: [], expiresAt: 'x', prepareId: 'p1' }), { scope: 'mine' })
    const res = await t.call('/activate/prepare', { method: 'POST', body: '{}' })
    expect(res.status).toBe(502)
    expect(((await res.json()) as { code: string }).code).toBe('BUILD_MISMATCH')
    expect(t.seen.some((x) => x.endsWith('/remote-key'))).toBe(false)
    // with its input it passes, the pin checked against the Monad operator
    const ok = await world((b) => offer(home(b)), { scope: 'mine' })
    expect((await ok.call('/activate/prepare', { method: 'POST', body: '{}' })).status).toBe(200)
    expect(ok.seen.some((x) => x.startsWith('POST monad.test/') && x.endsWith('/remote-key'))).toBe(true)
  })

  test('migrate-v4/prepare without input is refused (as before), whatever the scope', async () => {
    const t = await world(() => ({ safe: '0x1', chainId: 8453, safeTxHash: '0x2', summary: [], expiresAt: 'x', prepareId: 'p1' }))
    expect((await t.call('/migrate-v4/prepare', { method: 'POST', body: '{}' })).status).toBe(502)
  })

  test('ethereum-sibling: forwarded (prepare, submit, status); its Safe and home must be this account on Ethereum', async () => {
    const good = await world((b) => {
      const o = offer(sibling(b))
      return { ...o, built: { input: o.input, safeTxHash: o.safeTxHash } }
    })
    expect((await good.call('/ethereum-sibling/prepare', { method: 'POST', body: '{}' })).status).toBe(200)
    expect((await good.call('/ethereum-sibling', { method: 'POST', body: '{}' })).status).toBe(200)
    expect((await good.call('/ethereum-sibling')).status).toBe(200)
    expect(good.seen.filter((s) => s.includes('ethereum-sibling')).length).toBe(3)
    const otherHome = await world((b) => {
      const o = offer({ ...sibling(b), home: '0x00000000000000000000000000000000000b0b00' })
      return { ...o, built: { input: o.input, safeTxHash: o.safeTxHash } }
    })
    expect((await otherHome.call('/ethereum-sibling/prepare', { method: 'POST', body: '{}' })).status).toBe(502)
    const noInput = await world(() => ({ safe: '0x1', chainId: 1, safeTxHash: '0x2', prepareId: 'p1' }))
    expect((await noInput.call('/ethereum-sibling/prepare', { method: 'POST', body: '{}' })).status).toBe(502)
  })

  test("#508: a sibling adds only the account's recorded owner set (a backup confirmed on Base), in that order; nothing else adds owners", async () => {
    const B1 = '0x00000000000000000000000000000000000000B1' as const
    const B2 = '0x00000000000000000000000000000000000000B2' as const
    const withAdds = (adds: `0x${string}`[], over: (b: AccountRow) => MigrateV4Input = sibling) => (b: AccountRow) => {
      const o = offer({ ...over(b), ...(adds.length ? { addOwners: adds } : {}) })
      return { ...o, built: { input: o.input, safeTxHash: o.safeTxHash } }
    }
    const record = (t: Awaited<ReturnType<typeof world>>, owners: string[] | null) =>
      t.db.raw.query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, updated_at) VALUES (?, ?, 'wallet', 'x', ?, 'x')").run(t.base().account_key, B1, owners ? JSON.stringify(owners) : null)
    const status = async (t: Awaited<ReturnType<typeof world>>) => (await t.call('/ethereum-sibling/prepare', { method: 'POST', body: '{}' })).status
    // recorded [B1, signer]: adding B1 passes; adding another, more, or nothing where the set says B1, is refused
    for (const [adds, want] of [[[B1], 200], [[B2], 502], [[B1, B2], 502], [[], 502]] as const) {
      const t = await world(withAdds([...adds]))
      record(t, [B1, ...(JSON.parse(t.base().owners_json) as string[])])
      expect(await status(t)).toBe(want)
    }
    // two backups recorded [B2, B1, signer]: added B1 then B2
    // two backups recorded [B2, B1, signer]: B1 then B2 passes; a subset, or the wrong order, is refused (review r1)
    for (const [adds, want] of [[[B1, B2], 200], [[B2], 502], [[B1], 502], [[B2, B1], 502], [[], 502]] as const) {
      const two = await world(withAdds([...adds]))
      record(two, [B2, B1, ...(JSON.parse(two.base().owners_json) as string[])])
      expect(await status(two)).toBe(want)
    }
    // no owner set recorded (or not confirmed yet): no owner added
    for (const owners of ['none', null] as const) {
      const t = await world(withAdds([B1]))
      if (owners !== 'none') record(t, owners)
      expect(await status(t)).toBe(502)
    }
    // owner adds outside the sibling (a migration on Base): refused
    const onBase = await world((b) => {
      const o = offer(home(b))
      return { ...o, input: { ...o.input, addOwners: [B1] } }
    })
    expect((await onBase.call('/migrate-v4/prepare', { method: 'POST', body: '{}' })).status).toBe(502)
  })

  describe('#613: a sibling is set up with exactly the guardians the Worker itself reads on the home', () => {
    const [FILE, OTHER, LEFT] = ['0f11', '0bad', '01ef'].map((x) => getAddress(`0x5a7e${x.padStart(36, '0')}`)) as [`0x${string}`, `0x${string}`, `0x${string}`]
    const KEY = RECOVERY_MODULE.toLowerCase()
    const holds = (...guardians: `0x${string}`[]): OnModules => ({ [KEY]: { guardians } })
    const held = (...guardians: `0x${string}`[]): GuardiansHeld => ({ module: RECOVERY_MODULE, moduleEnabled: true, recoveryModulesOn: [RECOVERY_MODULE], guardians, guardianThreshold: guardians.length ? 1n : 0n, requests: [] })
    /** The change an honest operator works out for a home that holds `named`, with no Safe on Ethereum yet. */
    const change = (named: `0x${string}`[], created: `0x${string}` | null = null) => guardianFollow('not-made', held(...named), created, registryFor(1))
    const adding = (guardians: GuardianFollow | null, over: (b: AccountRow) => MigrateV4Input = sibling) => (b: AccountRow) => {
      const o = offer({ ...over(b), ...(guardians ? { guardians } : {}) })
      return { ...o, built: { input: o.input, safeTxHash: o.safeTxHash } }
    }
    const asked = async (prepare: (b: AccountRow) => unknown, opts: Reads, path = '/ethereum-sibling/prepare') => {
      const res = await (await world(prepare, opts)).call(path, { method: 'POST', body: '{}' })
      return [res.status, ((await res.json()) as { code?: string }).code]
    }
    const [OK, NO, UNREAD] = [[200, undefined], [502, 'BUILD_MISMATCH'], [503, 'SIBLING_UNAVAILABLE']]

    test('the same ones pass, in whichever order the home lists them', async () => {
      expect(await asked(adding(change([FILE])), { holds: holds(FILE) })).toEqual(OK)
      for (const on of [holds(FILE, OTHER), holds(OTHER, FILE)]) expect(await asked(adding(change([OTHER, FILE])), { holds: on })).toEqual(OK)
      // The Safe that is there already has them: nothing to change.
      expect(await asked(adding(null), { holds: holds(FILE), there: holds(FILE) })).toEqual(OK)
    })

    test('any other is refused, and nothing is left to sign: one the home does not have, fewer than it has', async () => {
      for (const [named, on] of [[[OTHER], [FILE]], [[FILE, OTHER], [FILE]], [[FILE], []], [[FILE], [FILE, OTHER]]] as const) expect([named, on, await asked(adding(change([...named])), { holds: holds(...on) })]).toEqual([named, on, NO])
      expect(await asked(adding({ ...change([FILE])!, enable: false }), { holds: holds(FILE) })).toEqual(NO)
    })

    test('an operator that says nothing of them is refused as well, unless there is nothing to say', async () => {
      expect(await asked(adding(null), { holds: holds(FILE) })).toEqual(NO)
      // The file the account was created with is not on the home any more, and would come back on Ethereum.
      expect(await asked(adding(null), { created: LEFT, holds: holds() })).toEqual(NO)
      expect(await asked(adding(null), { created: LEFT, holds: holds(FILE) })).toEqual(NO)
      expect(await asked(adding(change([FILE], LEFT)), { created: LEFT, holds: holds(FILE) })).toEqual(OK)
      expect(await asked(adding(change([], LEFT)), { created: LEFT, holds: holds() })).toEqual(OK)
      // Nothing to say: the home has none, or is as its creation left it, deployed or not.
      expect(await asked(adding(null), {})).toEqual(OK)
      for (const on of [holds(LEFT), 'none' as const]) expect(await asked(adding(null), { created: LEFT, holds: on })).toEqual(OK)
    })

    test('the file of the creation does not go back on a Safe that is there without it, whoever says the home has it', async () => {
      const back: GuardianFollow = { module: RECOVERY_MODULE, enable: false, drop: [], add: [LEFT] }
      for (const on of [holds(LEFT), 'none' as const]) for (const named of [back, { ...back, enable: true }, null]) expect([on, named, await asked(adding(named), { created: LEFT, holds: on, there: holds() })]).toEqual([on, named, NO])
      // Another one does.
      expect(await asked(adding({ ...back, add: [FILE] }), { created: LEFT, holds: holds(FILE), there: holds() })).toEqual(OK)
    })

    test('one that signs a later nonce is there: providers that find no Safe have not read it, and it does not start as it was created', async () => {
      const later = (b: AccountRow) => ({ ...sibling(b), safeNonce: '1' })
      const there = guardianFollow(held(), held(FILE), null, registryFor(1))
      expect(await asked(adding(there, later), { holds: holds(FILE), there: holds(), nonces: { ethereum: [1n, 1n] } })).toEqual(OK)
      for (const named of [change([FILE]), there, null]) expect([named, await asked(adding(named, later), { holds: holds(FILE), there: 'none' })]).toEqual([named, UNREAD])
      // The home says for itself whether it is made.
      expect(await asked(adding(null, later), { created: LEFT, holds: 'none', there: holds(LEFT), nonces: { ethereum: [1n, 1n] } })).toEqual(OK)
    })

    test('a Safe that cannot be read, or of which two nodes say different things: nothing is passed on, with or without a change in it', async () => {
      for (const named of [change([FILE]), null])
        for (const reads of [{ holds: null }, { holds: holds(FILE), there: null }, { holds: holds(FILE), second: { holds: holds() } }, { holds: holds(FILE), second: { there: holds(OTHER) } }] as Reads[]) expect([named, reads, await asked(adding(named), reads)]).toEqual([named, reads, UNREAD])
    })

    test('a home, or a Safe there, that is not as Mamoru leaves it, is no measure: refused', async () => {
      for (const reads of [{ holds: { [KEY]: { guardians: [FILE], waits: true } } }, { holds: { [KEY]: { guardians: [FILE], on: false } } }, { holds: holds(FILE), there: holds(OTHER) }] as Reads[])
        for (const named of [change([FILE]), null]) expect([reads, await asked(adding(named), reads)]).toEqual([reads, NO])
    })

    test('no other step takes any, even the ones the home has, and none of them asks for it: only for the nonce it spends', async () => {
      const onBase = (guardians: GuardianFollow | null) => (b: AccountRow) => {
        const o = offer(home(b))
        return guardians ? { ...o, input: { ...o.input, guardians } } : o
      }
      const said: string[] = []
      // Only the refusals of this step: what another file's tests left running can write a line of its own here.
      const log = spyOn(console, 'error').mockImplementation((line: unknown) => void (String(line).startsWith('one-authorization prepare refused') && said.push(String(line).split(': ')[1]!)))
      expect(await asked(onBase(change([FILE])), { holds: holds(FILE) }, '/migrate-v4/prepare')).toEqual(NO)
      log.mockRestore()
      // Before anything is built with them.
      expect(said).toEqual(['guardians'])
      const plain = await world(onBase(null), { there: null })
      expect([(await plain.call('/migrate-v4/prepare', { method: 'POST', body: '{}' })).status, plain.seen.filter((x) => x.startsWith('read'))]).toEqual([200, ['read home', 'read home']])
    })
  })

  test('review r1 of #239: migrate-v4/prepare without the builder input is refused', async () => {
    const t = await world(() => ({ safe: '0x1', chainId: 8453, safeTxHash: '0x2', summary: [], expiresAt: 'x', prepareId: 'p1' }))
    expect((await t.call('/migrate-v4/prepare', { method: 'POST', body: '{}' })).status).toBe(502)
  })

  test("review r1 of #239: step 1 through the Base account on its stored Monad Safe passes; funds moved to an unverified address do not", async () => {
    let moveTo: `0x${string}` | undefined
    let sleeve: () => `0x${string}` | undefined = () => undefined
    const step1 = (b: AccountRow): MigrateV4Input => ({ ...homeOf(b), chainId: 143, step: 1, safe: sleeve()!, home: b.address as `0x${string}`, homeDomain: 6, ...(moveTo ? { moveTo, transfers: [{ token: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', amount: '1' }] } : {}) })
    const t = await world((b) => offer(step1(b)), { sleeve: true })
    sleeve = t.sleeveAddress
    expect(sleeve()).toBeDefined()
    expect((await t.call('/migrate-v4/prepare', { method: 'POST', body: '{"step":1}' })).status).toBe(200)
    moveTo = '0x00000000000000000000000000000000000b0b00'
    expect((await t.call('/migrate-v4/prepare', { method: 'POST', body: '{"step":1}' })).status).toBe(502)
  })

  test('otto/mamoru#670: only at the nonce its Safe is at now, as two nodes say it: one for later would give Mamoru its permissions back', async () => {
    const paths = { '/activate/prepare': 'home', '/migrate-v4/prepare': 'home', '/ethereum-sibling/prepare': 'ethereum' } as const
    const log = spyOn(console, 'error').mockImplementation(() => {})
    for (const [path, network] of Object.entries(paths)) {
      const at = async (signed: bigint, nonces: [bigint, bigint]) => {
        const with_ = (i: MigrateV4Input) => ({ ...i, safeNonce: signed.toString() })
        const t = await world((b) => (network === 'home' ? offer(with_(home(b))) : { ...offer(with_(sibling(b))), built: { input: with_(sibling(b)), safeTxHash: buildMigrateV4(with_(sibling(b)), registryFor(1)).safeTxHash } }), { scope: 'mine', there: {}, nonces: { [network]: nonces } })
        const r = await t.call(path, { method: 'POST', body: '{}' })
        return [r.status, ((await r.json()) as { code?: string }).code]
      }
      expect([path, await at(4n, [4n, 4n])]).toEqual([path, [200, undefined]])
      for (const signed of [3n, 5n, 6n]) expect([path, signed, await at(signed, [4n, 4n])]).toEqual([path, signed, [503, 'CHAIN_UNREADABLE']])
      // Two that do not say the same: nobody knows, whichever of them it is.
      for (const nonces of [[4n, 5n], [5n, 4n]] as [bigint, bigint][]) expect([path, nonces, await at(4n, nonces)]).toEqual([path, nonces, [503, 'CHAIN_UNREADABLE']])
    }
    log.mockRestore()
  })
})

