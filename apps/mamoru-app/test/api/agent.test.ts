import { describe, expect, test } from 'bun:test'
import type { OwnerResponse, SignInChallenge } from '@mamoru/domain'
import type { AgentPrincipal, OpenConsentInput } from '@mamoru/agent-contract'
import { AgentReadsCore } from '../../src/api/agent/rpc.ts'
import { CONSENT_TTL_SECONDS, GRANT_TTL_SECONDS, OWNER_CHECK_SECONDS, OWNER_RETRY_SECONDS, type OwnerReader } from '../../src/api/agent/store.ts'
import { AGENT_VIEW } from '../../src/api/agent/view.ts'
import { harness, possessionProof, register, PASSKEY_A, PASSKEY_B } from './helpers.ts'

// Spec 015 (otto/mamoru#556, #557): the app side of the account MCP. Consent on the app's host with the owner's passkey,
// spent once over RPC; reads through the RPC entrypoint only, of the grant's own account, read-only.

type H = ReturnType<typeof harness>
const T0 = new Date('2026-12-05T10:00:00Z')

const input = (over: Partial<OpenConsentInput> = {}): OpenConsentInput => ({
  client: { clientId: 'https://agent.example/oauth/client.json', name: 'Example‮ Agent', clientIdHost: 'agent.example', redirectUri: 'https://agent.example/callback' },
  scopes: ['account:read', 'activity:read'],
  env: 'prod',
  ...over,
})

/** The chain as the owner reader sees it: by default the set D1 recorded for the account; null = no provider answered. */
const chain = { owners: null as readonly string[] | null, reads: 0, followD1: true, db: null as null | { raw: { query(sql: string): { get(...a: unknown[]): unknown } } } }
const reader: OwnerReader = async (_chainId, safe) => {
  chain.reads++
  if (chain.followD1 && chain.db) {
    const row = chain.db.raw.query('SELECT owners_json FROM accounts WHERE address = ?').get(safe) as { owners_json: string } | null
    return row ? (JSON.parse(row.owners_json) as string[]) : null
  }
  return chain.owners
}

function setup(now: { t: Date } = { t: T0 }, agentEnv: string | null = 'prod') {
  chain.owners = null
  chain.reads = 0
  chain.followD1 = true
  const h = harness(() => now.t, { env: agentEnv ? { AGENT_ENV: agentEnv } : {} })
  chain.db = h.db
  const ctx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException: () => {} }
  const core = new AgentReadsCore(h.env, (req, env, c) => h.app.fetch(req, env, c as never), ctx, () => now.t, undefined, reader)
  return { h, core, now }
}
const later = (now: { t: Date }, seconds: number) => {
  now.t = new Date(now.t.getTime() + seconds * 1000)
}

async function onboard(h: H, passkey = PASSKEY_A): Promise<OwnerResponse> {
  const res = await register(h, passkey)
  expect(res.status).toBe(201)
  return (await res.json()) as OwnerResponse
}

async function approve(h: H, id: string, passkey = PASSKEY_A, opts: { challenge?: SignInChallenge } = {}) {
  const c = opts.challenge ?? ((await (await h.post('/api/agent/consent/challenge', { id })).json()) as SignInChallenge)
  const proof = await possessionProof(passkey, c)
  const res = await h.post('/api/agent/consent/approve', { id, credentialId: passkey.credentialId, ...proof })
  if (res.status === 200) {
    const redirect = ((await res.clone().json()) as { redirect: string }).redirect
    verifiers.set(id, new URL(redirect).searchParams.get('v') ?? '')
  }
  return res
}
/** The verifier each approval sent to its browser, by consent id ('' when none was approved). */
const verifiers = new Map<string, string>()
const V = (id: string) => verifiers.get(id) ?? ''

/** Consent opened by the MCP, approved by the owner, spent by the MCP: the grant. */
async function granted(s: ReturnType<typeof setup>, passkey = PASSKEY_A) {
  const owner = await onboard(s.h, passkey)
  const opened = await s.core.openConsent(input())
  const res = await approve(s.h, opened.id, passkey)
  expect(res.status).toBe(200)
  const spent = await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))
  expect(spent).not.toBeNull()
  const principal: AgentPrincipal = { grantId: spent!.grantId, userId: spent!.userId, accountKey: spent!.accountKey, env: 'prod', scopes: spent!.scopes }
  return { owner, opened, principal }
}

describe('consent', () => {
  test('S1 (app side): opened over RPC, shown on the app host, approved with the passkey, spent once into a grant', async () => {
    const s = setup()
    const owner = await onboard(s.h)
    const opened = await s.core.openConsent(input())
    expect(opened.consentUrl).toBe(`https://app.mamoru.lol/connect#${opened.id}`)
    const view = await s.h.post('/api/agent/consent/view', { id: opened.id })
    expect(view.status).toBe(200)
    const v = (await view.json()) as { client: { name: string; verifiedHost: string; redirectHost: string; hostMismatch: boolean }; scopes: string[] }
    expect(v.client).toEqual({ name: 'Example Agent', verifiedHost: 'agent.example', redirectHost: 'agent.example', hostMismatch: false })
    expect(v.scopes).toEqual(['account:read', 'activity:read'])
    const res = await approve(s.h, opened.id)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { redirect: string }).redirect).toBe(`https://mcp.mamoru.lol/authorize/done?c=${opened.id}&v=${V(opened.id)}`)
    expect(V(opened.id)).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const spent = await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))
    expect(spent).toMatchObject({ accountKey: owner.accountKey, env: 'prod', scopes: ['account:read', 'activity:read'] })
    expect(await s.core.grantAlive(spent!.grantId, 'prod')).toBe(true)
    // The id is not stored, only its hash.
    expect(JSON.stringify(s.h.db.raw.query('SELECT * FROM agent_consents').all())).not.toContain(opened.id)
  })

  test('a client whose redirect host differs from its client_id host is flagged', async () => {
    const s = setup()
    const opened = await s.core.openConsent(input({ client: { ...input().client, redirectUri: 'https://elsewhere.example/cb' } }))
    const v = (await (await s.h.post('/api/agent/consent/view', { id: opened.id })).json()) as { client: { hostMismatch: boolean } }
    expect(v.client.hostMismatch).toBe(true)
  })

  test('unknown scopes, a non-https redirect or another environment are refused when opening', async () => {
    const s = setup()
    await expect(s.core.openConsent(input({ scopes: ['account:write' as never] }))).rejects.toThrow('invalid scopes')
    await expect(s.core.openConsent(input({ client: { ...input().client, redirectUri: 'http://agent.example/cb' } }))).rejects.toThrow('invalid redirect_uri')
    await expect(s.core.openConsent(input({ env: 'beta' }))).rejects.toThrow('wrong environment')
  })

  test('S3: a sign-in challenge cannot approve a consent', async () => {
    const s = setup()
    await onboard(s.h)
    const opened = await s.core.openConsent(input())
    const signinChallenge = (await (await s.h.post('/api/auth/challenge', {})).json()) as SignInChallenge
    const res = await approve(s.h, opened.id, PASSKEY_A, { challenge: signinChallenge })
    expect(res.status).toBe(401)
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).toBeNull()
  })

  test("S3: one request's challenge cannot approve another", async () => {
    const s = setup()
    await onboard(s.h)
    const a = await s.core.openConsent(input())
    const b = await s.core.openConsent(input())
    const ca = (await (await s.h.post('/api/agent/consent/challenge', { id: a.id })).json()) as SignInChallenge
    expect((await approve(s.h, b.id, PASSKEY_A, { challenge: ca })).status).toBe(401)
  })

  test('S4: spent once; the wrong hash or an unapproved request spends nothing', async () => {
    const s = setup()
    await onboard(s.h)
    const opened = await s.core.openConsent(input())
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).toBeNull()
    expect((await approve(s.h, opened.id)).status).toBe(200)
    expect(await s.core.spendConsent(opened.id, '0'.repeat(64), V(opened.id))).toBeNull()
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).not.toBeNull()
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).toBeNull()
    expect((await s.h.post('/api/agent/consent/view', { id: opened.id })).status).toBe(404)
  })

  test('consent phishing: the browser that started the flow cannot spend an approval made in another browser', async () => {
    const s = setup()
    await onboard(s.h)
    const opened = await s.core.openConsent(input())
    expect((await approve(s.h, opened.id)).status).toBe(200)
    // The starter knows the id and the request hash, never the verifier the approving browser received.
    expect(await s.core.spendConsent(opened.id, opened.requestHash, '')).toBeNull()
    expect(await s.core.spendConsent(opened.id, opened.requestHash, 'A'.repeat(43))).toBeNull()
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).not.toBeNull()
  })

  test('R5: a request expires after ten minutes', async () => {
    const now = { t: T0 }
    const s = setup(now)
    await onboard(s.h)
    const opened = await s.core.openConsent(input())
    now.t = new Date(T0.getTime() + (CONSENT_TTL_SECONDS + 1) * 1000)
    expect((await s.h.post('/api/agent/consent/view', { id: opened.id })).status).toBe(404)
  })

  test('R10: a beta request is refused on app.mamoru.lol', async () => {
    const s = setup({ t: T0 }, 'beta')
    const opened = await s.core.openConsent(input({ env: 'beta' }))
    expect((await s.h.post('/api/agent/consent/view', { id: opened.id })).status).toBe(409)
  })

  test('an unset AGENT_ENV refuses everything (fail closed)', async () => {
    const s = setup({ t: T0 }, null)
    await expect(s.core.openConsent(input())).rejects.toThrow('wrong environment')
    expect(await s.core.grantAlive('00000000-0000-4000-8000-000000000000', 'prod')).toBe(false)
  })

  test("another account's passkey approves only for its own account", async () => {
    const s = setup()
    const a = await onboard(s.h, PASSKEY_A)
    const b = await onboard(s.h, PASSKEY_B)
    const opened = await s.core.openConsent(input())
    expect((await approve(s.h, opened.id, PASSKEY_B)).status).toBe(200)
    const spent = await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))
    expect(spent!.accountKey).toBe(b.accountKey)
    expect(spent!.accountKey).not.toBe(a.accountKey)
  })
})

describe('reads', () => {
  test('a granted read reaches the account route as a read-only session', async () => {
    const s = setup()
    const { principal } = await granted(s)
    const r = await s.core.read(principal, 'yield')
    expect(r.status).toBe(200)
    expect(r.body).toBeObject()
  })

  test("S6: a principal naming another account than its grant's is refused", async () => {
    const s = setup()
    const { principal } = await granted(s, PASSKEY_A)
    const other = await onboard(s.h, PASSKEY_B)
    const r = await s.core.read({ ...principal, accountKey: other.accountKey }, 'dashboard')
    expect(r.status).toBe(403)
  })

  test('the grant scopes count, not the caller: a grant without activity:read cannot read ops', async () => {
    const s = setup()
    await onboard(s.h)
    const opened = await s.core.openConsent(input({ scopes: ['account:read'] }))
    expect((await approve(s.h, opened.id)).status).toBe(200)
    const spent = (await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id)))!
    const r = await s.core.read({ grantId: spent.grantId, userId: spent.userId, accountKey: spent.accountKey, env: 'prod', scopes: ['account:read', 'activity:read'] }, 'ops')
    expect(r.status).toBe(403)
  })

  test('reads outside the allowlist are refused', async () => {
    const s = setup()
    const { principal } = await granted(s)
    expect((await s.core.read(principal, 'report' as never)).status).toBe(403)
  })

  test('S7: a public request never runs as an agent, whatever headers it sends', async () => {
    const s = setup()
    const { owner } = await granted(s)
    const res = await s.h.request(`/api/accounts/${owner.accountKey}/dashboard`, { headers: { 'x-agent-view': '1', 'agent-view': JSON.stringify({ accountKey: owner.accountKey }) } })
    expect([401, 404]).toContain(res.status)
  })

  test('an agent principal cannot write, nor read anything but its account reads', async () => {
    const s = setup()
    const { principal, owner } = await granted(s)
    const env = { ...s.h.env, [AGENT_VIEW]: principal }
    const post = await s.h.app.fetch(new Request(`https://app.mamoru.lol/api/accounts/${owner.accountKey}/withdraw`, { method: 'POST', headers: { origin: 'https://app.mamoru.lol', 'content-type': 'application/json' }, body: '{}' }), env)
    expect(post.status).toBe(403)
    const session = await s.h.app.fetch(new Request('https://app.mamoru.lol/api/session'), env)
    expect(session.status).toBe(403)
    const extraQuery = await s.h.app.fetch(new Request(`https://app.mamoru.lol/api/accounts/${owner.accountKey}/dashboard?accountKey=x`), env)
    expect(extraQuery.status).toBe(403)
  })

  test('S8: a backup owner added after consent revokes the grant', async () => {
    const s = setup()
    const { principal, owner } = await granted(s)
    s.h.db.raw
      .query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, home_tx, updated_at) VALUES (?, '0x0000000000000000000000000000000000000001', 'wallet', ?, NULL, NULL, ?)")
      .run(owner.accountKey, T0.toISOString(), T0.toISOString())
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
    expect((await s.core.read(principal, 'dashboard')).status).toBe(401)
    expect(s.h.db.raw.query('SELECT revoked_reason FROM agent_grants WHERE grant_id = ?').get(principal.grantId)).toEqual({ revoked_reason: 'owners changed' })
  })

  test('R8: the MCP revoking a grant (refresh reuse) ends it in D1 and logs it', async () => {
    const s = setup()
    const { principal } = await granted(s)
    await s.core.revokeGrant(principal.grantId, 'refresh reuse')
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
    expect(s.h.db.raw.query("SELECT outcome FROM agent_calls WHERE tool = 'revoke'").all()).toEqual([{ outcome: 'revoked' }])
  })

  test('the funding read is allowed; query params are dropped', async () => {
    const s = setup()
    const { principal } = await granted(s)
    const r = await s.core.read(principal, 'funding', { range: '1y' })
    expect([401, 403]).not.toContain(r.status)
  })

  test('S8b (R9): a recovery done on-chain, with nothing in D1 yet, revokes the grant at the next owner check', async () => {
    const now = { t: T0 }
    const s = setup(now)
    const { principal } = await granted(s)
    chain.followD1 = false
    chain.owners = ['0x00000000000000000000000000000000000000Bb']
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(true) // inside the check window: not read again
    later(now, OWNER_CHECK_SECONDS + 1)
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
    expect(s.h.db.raw.query('SELECT revoked_reason FROM agent_grants WHERE grant_id = ?').get(principal.grantId)).toEqual({ revoked_reason: 'owners changed onchain' })
  })

  test('R9: owners are read at most once per check window', async () => {
    const now = { t: T0 }
    const s = setup(now)
    const { principal } = await granted(s)
    const after = chain.reads
    for (let i = 0; i < 5; i++) await s.core.grantAlive(principal.grantId, 'prod')
    expect(chain.reads).toBe(after)
    later(now, OWNER_CHECK_SECONDS + 1)
    await s.core.grantAlive(principal.grantId, 'prod')
    expect(chain.reads).toBe(after + 1)
  })

  test('R9: a failed owner read past the check window answers nothing at once, without revoking; retried after a minute', async () => {
    const now = { t: T0 }
    const s = setup(now)
    const { principal } = await granted(s)
    chain.followD1 = false
    chain.owners = null
    later(now, OWNER_CHECK_SECONDS + 1)
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
    const reads = chain.reads
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
    expect(chain.reads).toBe(reads) // retry throttled
    expect(s.h.db.raw.query('SELECT revoked_at FROM agent_grants WHERE grant_id = ?').get(principal.grantId)).toEqual({ revoked_at: null })
    chain.followD1 = true
    later(now, OWNER_RETRY_SECONDS + 1)
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(true)
  })

  test('R9: consent is not spent when the chain already shows other owners than D1 (recovery not seen yet)', async () => {
    const s = setup()
    await onboard(s.h)
    const opened = await s.core.openConsent(input())
    expect((await approve(s.h, opened.id)).status).toBe(200)
    chain.followD1 = false
    chain.owners = ['0x00000000000000000000000000000000000000Bb']
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).toBeNull()
  })

  test('shared D1: a beta core neither spends a prod consent nor revokes a prod grant', async () => {
    const s = setup()
    const { principal } = await granted(s)
    const opened = await s.core.openConsent(input())
    expect((await approve(s.h, opened.id)).status).toBe(200)
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} }
    const beta = new AgentReadsCore({ ...s.h.env, AGENT_ENV: 'beta' }, (req, env, c) => s.h.app.fetch(req, env, c as never), ctx, () => T0, undefined, reader)
    expect(await beta.spendConsent(opened.id, opened.requestHash, V(opened.id))).toBeNull()
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).not.toBeNull()
    await beta.revokeGrant(principal.grantId, 'client request')
    expect(await beta.spendRefresh(principal.grantId, 'ef'.repeat(32))).toBe('reused')
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(true)
  })

  test('spendRefresh refuses a revoked or unknown grant and writes nothing', async () => {
    const s = setup()
    const { principal } = await granted(s)
    expect(await s.core.spendRefresh('00000000-0000-4000-8000-000000000000', 'ab'.repeat(32))).toBe('reused')
    await s.core.revokeGrant(principal.grantId, 'client request')
    expect(await s.core.spendRefresh(principal.grantId, 'ab'.repeat(32))).toBe('reused')
    expect(s.h.db.raw.query('SELECT COUNT(*) AS n FROM agent_refresh_spent').get()).toEqual({ n: 0 })
  })

  test('R9: no on-chain owner read at consent gives no grant; the consent can be spent once a read answers', async () => {
    const s = setup()
    await onboard(s.h)
    const opened = await s.core.openConsent(input())
    expect((await approve(s.h, opened.id)).status).toBe(200)
    chain.followD1 = false
    chain.owners = null
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).toBeNull()
    chain.followD1 = true
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).not.toBeNull()
  })

  test('R9: a grant row without an on-chain baseline never answers', async () => {
    const now = { t: T0 }
    const s = setup(now)
    const { principal } = await granted(s)
    s.h.db.raw.query('UPDATE agent_grants SET owners_onchain = NULL WHERE grant_id = ?').run(principal.grantId)
    later(now, OWNER_CHECK_SECONDS + 1)
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
  })

  test('R9: owner sets compare without regard to address case (D1 lowercase vs EIP-55 from the chain)', async () => {
    const s = setup()
    const owner = await onboard(s.h)
    const opened = await s.core.openConsent(input())
    expect((await approve(s.h, opened.id)).status).toBe(200)
    const row = s.h.db.raw.query('SELECT owners_json FROM accounts WHERE account_key = ?').get(owner.accountKey) as { owners_json: string }
    const d1 = JSON.parse(row.owners_json) as string[]
    chain.followD1 = false
    chain.owners = [...d1].reverse().map((o) => o.toUpperCase().replace(/^0X/, '0x'))
    expect(await s.core.spendConsent(opened.id, opened.requestHash, V(opened.id))).not.toBeNull()
  })

  test('S5 (R8): a refresh token spends once; its second use revokes the grant', async () => {
    const s = setup()
    const { principal } = await granted(s)
    const hash = 'ab'.repeat(32)
    expect(await s.core.spendRefresh(principal.grantId, hash)).toBe('fresh')
    expect(await s.core.spendRefresh(principal.grantId, 'cd'.repeat(32))).toBe('fresh')
    expect(await s.core.spendRefresh(principal.grantId, hash)).toBe('reused')
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
    expect(s.h.db.raw.query('SELECT revoked_reason FROM agent_grants WHERE grant_id = ?').get(principal.grantId)).toEqual({ revoked_reason: 'refresh reuse' })
  })

  test('R8: a grant expires 90 days after consent', async () => {
    const now = { t: T0 }
    const s = setup(now)
    const { principal } = await granted(s)
    now.t = new Date(T0.getTime() + (GRANT_TTL_SECONDS + 1) * 1000)
    expect(await s.core.grantAlive(principal.grantId, 'prod')).toBe(false)
  })

  test('S12: a prod grant is not alive for beta', async () => {
    const s = setup()
    const { principal } = await granted(s)
    expect(await s.core.grantAlive(principal.grantId, 'beta')).toBe(false)
    expect((await s.core.read({ ...principal, env: 'beta' }, 'dashboard')).status).toBe(403)
  })

  test('R16: calls are recorded without results; malformed rows are dropped', async () => {
    const s = setup()
    const { principal } = await granted(s)
    await s.core.record([
      { grantId: principal.grantId, tool: 'account_summary', outcome: 'ok', latencyMs: 12, at: T0.toISOString() },
      { grantId: principal.grantId, tool: 'withdraw_link', outcome: 'ok', latencyMs: 3, amount: '200', at: T0.toISOString() },
      { grantId: 'nope', tool: 'x', outcome: 'ok', latencyMs: 1, at: T0.toISOString() },
      { grantId: principal.grantId, tool: 'DROP TABLE', outcome: 'ok', latencyMs: 1, at: T0.toISOString() },
    ])
    const rows = s.h.db.raw.query("SELECT tool, outcome, amount FROM agent_calls WHERE tool != 'consent' ORDER BY id").all()
    expect(rows).toEqual([
      { tool: 'account_summary', outcome: 'ok', amount: null },
      { tool: 'withdraw_link', outcome: 'ok', amount: '200' },
    ])
  })
})
