import { beforeEach, describe, expect, test } from 'bun:test'
import {
  ACCOUNT_A,
  APP_ORIGIN,
  CIMD_ID,
  CIMD_REDIRECT,
  MCP_ORIGIN,
  RESOURCE,
  authorizeUrl,
  callTool,
  connect,
  harness,
  consentCookie,
  pkce,
  refresh,
  rpc,
  setCimdName,
} from './helpers.ts'
import { BIDI_SYMBOL, FUNDING, OPS, VS_IDLE, YIELD } from './fixtures.ts'
import { MemoryRateLimit } from '../src/limits.ts'
import { resetAliveCache } from '../src/tools.ts'

const TOOLS = ['account_summary', 'positions', 'earnings', 'activity', 'withdraw_link']

function withBodies(h: ReturnType<typeof harness>) {
  h.app.bodies = {
    funding: { status: 200, body: FUNDING },
    yield: { status: 200, body: YIELD },
    'vs-idle': { status: 200, body: VS_IDLE },
    ops: { status: 200, body: OPS },
  }
  return h
}

beforeEach(() => {
  resetAliveCache()
  setCimdName('Agent ‮evil\u0007 Client')
})

describe('S1: CIMD client, consent, token for /mcp, account_summary', () => {
  test('discovery: PRM names /mcp, AS metadata has CIMD and S256 only, 401 points at the PRM', async () => {
    const h = harness()
    const prm = (await (await h.fetch('/.well-known/oauth-protected-resource/mcp')).json()) as Record<string, unknown>
    expect(prm.resource).toBe(RESOURCE)
    expect(prm.authorization_servers).toEqual([MCP_ORIGIN])
    const as = (await (await h.fetch('/.well-known/oauth-authorization-server')).json()) as Record<string, unknown>
    expect(as.client_id_metadata_document_supported).toBe(true)
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
    expect(as.registration_endpoint).toBe(`${MCP_ORIGIN}/oauth/register`)
    const r = await rpc(h, null, 'tools/list')
    expect(r.status).toBe(401)
    expect(r.res.headers.get('www-authenticate')).toContain(`resource_metadata="${MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"`)
  })

  test('end to end: authorize → app consent → done → token → tools', async () => {
    const h = withBodies(harness())
    const t = await connect(h)
    expect(t.resource).toBe(RESOURCE)
    expect(t.expires_in).toBe(1800)
    expect(t.scope).toBe('account:read activity:read')

    // The consent the app was asked to show: CIMD host, sanitized name, the exact redirect.
    const [consent] = [...h.app.consents.values()]
    expect(consent!.input.client).toEqual({ clientId: CIMD_ID, name: 'Agent evil Client', clientIdHost: 'agent.example.com', redirectUri: CIMD_REDIRECT })
    expect(consent!.input.env).toBe('prod')

    const list = await rpc(h, t.access_token, 'tools/list')
    const tools = list.body.result.tools as { name: string; annotations: Record<string, boolean>; outputSchema?: unknown }[]
    expect(tools.map((x) => x.name).sort()).toEqual([...TOOLS].sort())
    for (const tool of tools) {
      expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
      expect(tool.outputSchema).toBeDefined()
    }

    const c = await callTool(h, t.access_token, 'account_summary')
    expect(c.result!.isError).toBeUndefined()
    const s = c.result!.structuredContent
    expect(s.accountKey).toBe(ACCOUNT_A)
    expect(s.totalUsdc).toBe('1250.5')
    expect(s.chains.map((x: { name: string }) => x.name)).toEqual(['Base', 'Monad'])
    expect(s.chains[0].positionsUsdc).toBe('900')
    expect(s.engine.state).toBe('waiting')
    expect(s.engine.waiting[0]).toEqual({ bucket: 'eth-usdc', pool: 'WETH/USDC 0.05%', code: 'DECIDE_WAIT_DEPTH', amountUsdc: '25' })
    expect(s.engine.approvalValidUntil).toBe('2027-01-15T08:00:00.000Z')
    expect(s.inFlightUsdc).toBe('0.5')
    expect(c.result!.content[0]!.text).toBe('Balance 1250.5 USDC on 2 chain(s). Engine: waiting, 1 amount(s) waiting.')

    // The read was made as the grant's principal; the audit has the consent and the call, no arguments, no result.
    expect(h.app.reads.map((r) => [r.read, r.principal])).toEqual([
      ['funding', { grantId: 'grant-1', userId: h.app.approval.userId, accountKey: ACCOUNT_A, env: 'prod', scopes: ['account:read', 'activity:read'] }],
    ])
    expect(h.app.records.map((r) => [r.tool, r.outcome, r.grantId])).toEqual([
      ['oauth.consent', 'ok', 'grant-1'],
      ['account_summary', 'ok', 'grant-1'],
    ])
    expect(Object.keys(h.app.records[1]!).sort()).toEqual(['at', 'grantId', 'latencyMs', 'outcome', 'tool'])
  })

  test('positions, earnings, activity map the app payloads', async () => {
    const h = withBodies(harness())
    const t = await connect(h)
    const p = (await callTool(h, t.access_token, 'positions')).result!.structuredContent
    expect(p.positions).toHaveLength(2)
    expect(p.positions[0]).toMatchObject({ chainId: 8453, kind: 'lp', inRange: false, valueUsdc: '900', range: { lowerTick: -200, upperTick: 200, currentTick: 250 }, engineHold: 'DECIDE_RANGE_COOLDOWN' })
    expect(p.positions[0].tokens[0]).toEqual({ symbol: 'WETH', amount: '0.1', valueUsdc: '400' })
    expect(p.positions[1]).toMatchObject({ chainId: 143, kind: 'vault', pool: 'morpho-usdc', inRange: null, vault: { label: 'Morpho USDC', withdrawableUsdc: '250' } })

    const e = (await callTool(h, t.access_token, 'earnings')).result!.structuredContent
    expect(e).toMatchObject({ earnedSoFarUsdc: '12.345678', earnedStatus: 'partial', notCounted: ['history'], accruedUsdc: '1.5', earned24hUsdc: '0.4', aprPct: 5.4, apr24hPct: null })
    expect(e.earnedLast7d).toEqual({ usdc: '7.345678', days: 7 })
    expect(e.earnedLast30d).toEqual({ usdc: '11.345678', days: 15 })
    expect(e.vsIdle.netUsd).toBe(8.75)

    const a = (await callTool(h, t.access_token, 'activity', { limit: 2 })).result!.structuredContent
    expect(a.ops.map((o: { id: string }) => o.id)).toEqual(['op-2', 'op-3'])
    expect(a.truncated).toBe(true)
    expect(a.ops[0].txHash).toBeNull()
    expect(a.ops[0].amountUsdc).toBe('5')
    expect(h.app.reads.map((r) => r.read)).toEqual(['funding', 'yield', 'vs-idle', 'ops'])
    // No query parameter reaches the app from a tool.
    expect(h.app.reads.every((r) => r.query === undefined)).toBe(true)
  })
})

describe('S2: PKCE S256 only, refused before any consent', () => {
  test('no code_challenge, plain, and unknown scopes never reach the app', async () => {
    const h = harness()
    const { challenge } = await pkce()
    for (const url of [
      authorizeUrl({ scope: 'account:read' }),
      authorizeUrl({ challenge, method: 'plain', scope: 'account:read' }),
      authorizeUrl({ challenge, scope: 'account:read' }),
      authorizeUrl({ challenge, method: 'S256', scope: 'account:read account:write' }),
    ]) {
      const r = await h.fetch(url)
      if (r.status === 302) {
        const to = new URL(r.headers.get('location')!)
        expect(`${to.origin}${to.pathname}`).toBe(CIMD_REDIRECT)
        expect(to.searchParams.get('error')).toMatch(/^(invalid_request|invalid_scope)$/)
      } else expect(r.status).toBe(400)
    }
    expect(h.app.consents.size).toBe(0)
  })

  test('a confidential client, which the library lets skip PKCE, is refused without it too', async () => {
    const h = harness()
    const reg = await h.fetch('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://dcr.example/cb'], client_name: 'Confidential', token_endpoint_auth_method: 'client_secret_basic' }),
    })
    const { client_id, client_secret } = (await reg.json()) as { client_id: string; client_secret?: string }
    expect(client_secret).toBeDefined()
    const r = await h.fetch(authorizeUrl({ clientId: client_id, redirectUri: 'https://dcr.example/cb', scope: 'account:read' }))
    expect(r.status).toBe(302)
    const to = new URL(r.headers.get('location')!)
    expect(to.origin).toBe('https://dcr.example')
    expect(to.searchParams.get('error')).toBe('invalid_request')
    expect(h.app.consents.size).toBe(0)
  })

  test('a redirect_uri not in the client metadata is refused without a redirect', async () => {
    const h = harness()
    const { challenge } = await pkce()
    const r = await h.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read', redirectUri: 'https://evil.example/cb' }))
    expect(r.status).toBe(400)
    expect(h.app.consents.size).toBe(0)
  })

  test('the code exchange needs the verifier', async () => {
    const h = harness()
    const { challenge } = await pkce()
    const a = await h.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read' }))
    const id = new URL(a.headers.get('location')!).hash.slice(1)
    const v = h.app.approve(id)
    const code = new URL((await h.fetch(`/authorize/done?c=${id}&v=${v}`, { headers: { cookie: consentCookie(a) } })).headers.get('location')!).searchParams.get('code')!
    const t = await h.fetch('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: CIMD_REDIRECT, client_id: CIMD_ID, code_verifier: 'x'.repeat(43) }),
    })
    expect(t.status).toBe(400)
  })
})

describe('consent spent once (S4 on this side)', () => {
  test('done before approval, after approval, and replayed', async () => {
    const h = harness()
    const { challenge } = await pkce()
    const a = await h.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read' }))
    expect(a.headers.get('location')!.startsWith(`${APP_ORIGIN}/connect#`)).toBe(true)
    const id = new URL(a.headers.get('location')!).hash.slice(1)
    const cookie = { headers: { cookie: consentCookie(a) } }
    expect((await h.fetch(`/authorize/done?c=${id}&v=${'x'.repeat(43)}`, cookie)).status).toBe(403) // not approved: and the entry is gone
    const v = h.app.approve(id)
    expect((await h.fetch(`/authorize/done?c=${id}&v=${v}`, cookie)).status).toBe(400)
    expect((await h.fetch('/authorize/done?c=../../etc')).status).toBe(400)
  })

  test('browser binding: done without the cookie, or with another browser\'s, is refused and spends nothing', async () => {
    const h = harness()
    const { challenge } = await pkce()
    const mine = await h.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read' }))
    const other = await h.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read' }))
    const setCookie = mine.headers.get('set-cookie')!
    for (const attr of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=600']) expect(setCookie).toContain(attr)
    const id = new URL(mine.headers.get('location')!).hash.slice(1)
    const v = h.app.approve(id)
    // No cookie; another consent's cookie; this cookie name with another browser's nonce (all with the right v).
    const otherPair = consentCookie(other)
    const otherNonce = otherPair.split('=')[1]
    for (const cookie of [undefined, otherPair, `${consentCookie(mine).split('=')[0]}=${otherNonce}`]) {
      const r = await h.fetch(`/authorize/done?c=${id}&v=${v}`, cookie ? { headers: { cookie } } : undefined)
      expect(r.status).toBe(403)
      expect(await r.text()).toContain('Wrong browser')
    }
    // Consent phishing: the starting browser (right cookie) without the approving browser's verifier, or a malformed one.
    for (const q of ['', '&v=', '&v=short', `&v=${v}x`]) {
      const r = await h.fetch(`/authorize/done?c=${id}${q}`, { headers: { cookie: consentCookie(mine) } })
      expect(r.status).toBe(403)
    }
    expect(h.app.spendCount).toBe(0)
    // The request is still there for the browser with both, which then gets its cookie cleared.
    const ok = await h.fetch(`/authorize/done?c=${id}&v=${v}`, { headers: { cookie: `a=b; ${consentCookie(mine)}` } })
    expect(ok.status).toBe(302)
    expect(ok.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(h.app.spendCount).toBe(1)
  })

  test('a well-formed but wrong verifier spends nothing at the app', async () => {
    const h = harness()
    const { challenge } = await pkce()
    const a = await h.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read' }))
    const id = new URL(a.headers.get('location')!).hash.slice(1)
    h.app.approve(id)
    const wrong = Buffer.from(new Uint8Array(32)).toString('base64url')
    const r = await h.fetch(`/authorize/done?c=${id}&v=${wrong}`, { headers: { cookie: consentCookie(a) } })
    expect(r.status).toBe(403)
    expect(h.app.spendCount).toBe(0)
    expect(h.app.consents.get(id)!.spent).toBe(false)
  })

  test('/authorize is limited per IP', async () => {
    const h = harness({ AUTHORIZE_LIMIT: new MemoryRateLimit(2) })
    const { challenge } = await pkce()
    const go = () => h.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read' }), { headers: { 'cf-connecting-ip': '203.0.113.9' } })
    expect((await go()).status).toBe(302)
    expect((await go()).status).toBe(302)
    const r = await go()
    expect(r.status).toBe(429)
    expect(h.app.consents.size).toBe(2)
  })

  test('an approval the app reports for another env is refused', async () => {
    const h = harness()
    h.app.approval = { ...h.app.approval, env: 'beta' }
    await expect(connect(h)).rejects.toThrow('done: 403')
    // The grant the app opened is ended, so none is left orphaned.
    expect(h.app.revoked).toEqual([{ grantId: 'grant-1', reason: 'client request' }])
  })
})

describe('S5: refresh rotation, reuse revokes the grant', () => {
  test('a refresh token works once; its reuse kills every token of the grant', async () => {
    const h = withBodies(harness())
    const t0 = await connect(h)
    const r1 = await refresh(h, t0.refresh_token)
    expect(r1.status).toBe(200)
    expect(h.app.revoked).toEqual([])
    const t1 = (await r1.json()) as { access_token: string; refresh_token: string }
    expect(t1.refresh_token).not.toBe(t0.refresh_token)
    expect((await callTool(h, t1.access_token, 'account_summary')).status).toBe(200)

    // Reuse of t0 (which the library alone would still accept until t1 is used) revokes the grant.
    const reuse = await refresh(h, t0.refresh_token)
    expect(reuse.status).toBe(400)
    expect(((await reuse.json()) as { error: string }).error).toBe('invalid_grant')
    expect((await refresh(h, t1.refresh_token)).status).toBe(400)
    expect((await rpc(h, t1.access_token, 'tools/list')).status).toBe(401)
    expect((await rpc(h, t0.access_token, 'tools/list')).status).toBe(401)
    expect(h.app.records.some((r) => r.tool === 'oauth.refresh_reuse' && r.outcome === 'revoked' && r.grantId === 'grant-1')).toBe(true)
    // Spent in the app (SHA-256 hex of the token, under the app's grant id); the app revokes its own grant on
    // 'reused', so the MCP does not also call revokeGrant.
    expect(h.app.spendCalls.map((c) => c.verdict)).toEqual(['fresh', 'reused'])
    expect(h.app.spendCalls[0]!.grantId).toBe('grant-1')
    expect(h.app.spendCalls[0]!.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(h.app.revoked).toEqual([])
  })

  test('two exchanges of the same refresh token at once: one at most succeeds, and the grant is revoked', async () => {
    const h = withBodies(harness())
    const t0 = await connect(h)
    const results = await Promise.all([refresh(h, t0.refresh_token), refresh(h, t0.refresh_token)])
    const statuses = results.map((r) => r.status).sort()
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(1)
    expect(statuses).toContain(400)
    expect(h.app.spendCalls.map((c) => c.verdict).sort()).toEqual(['fresh', 'reused'])
    for (const r of results) {
      if (r.status !== 200) continue
      const t = (await r.json()) as { access_token: string; refresh_token: string }
      expect((await rpc(h, t.access_token, 'tools/list')).status).toBe(401)
      expect((await refresh(h, t.refresh_token)).status).toBe(400)
    }
    expect((await rpc(h, t0.access_token, 'tools/list')).status).toBe(401)
  })

  test('a forged or garbage refresh token for a known grant is refused with no spend', async () => {
    const h = withBodies(harness())
    const t0 = await connect(h)
    const [userId, grantId] = t0.refresh_token.split(':')
    for (const forged of [`${userId}:${grantId}:${'A'.repeat(32)}`, `${userId}:${grantId}:x`, 'garbage', `${userId}:nogrant:${'B'.repeat(32)}`]) {
      const r = await refresh(h, forged)
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: string }).error).toBe('invalid_grant')
    }
    expect(h.app.spendCalls).toEqual([])
    // A second forged try did not revoke anything: the real token still works, once.
    expect((await refresh(h, t0.refresh_token)).status).toBe(200)
    expect(h.app.spendCalls.map((c) => c.verdict)).toEqual(['fresh'])
  })

  test('the token endpoint fails closed: odd media types and repeated parameters are refused before any spend', async () => {
    const h = withBodies(harness())
    const t0 = await connect(h)
    const body = `grant_type=refresh_token&refresh_token=${encodeURIComponent(t0.refresh_token)}&client_id=${encodeURIComponent(CIMD_ID)}`
    const post = (headers: Record<string, string>, b: string) => h.fetch('/oauth/token', { method: 'POST', headers, body: b })
    for (const ct of ['application/json', 'text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded-x']) {
      const r = await post({ 'content-type': ct }, body)
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: string }).error).toBe('invalid_request')
    }
    expect((await post({}, body)).status).toBe(400)
    for (const dup of [`${body}&grant_type=refresh_token`, `${body}&refresh_token=x`, `grant_type=authorization_code&${body}`]) {
      const r = await post({ 'content-type': 'application/x-www-form-urlencoded' }, dup)
      expect(r.status).toBe(400)
      expect(((await r.json()) as { error: string }).error).toBe('invalid_request')
    }
    expect(h.app.spendCalls).toEqual([])
    expect((await refresh(h, t0.refresh_token)).status).toBe(200)
  })

  test('when the app cannot be asked, the refresh is refused (fail closed)', async () => {
    const h = withBodies(harness())
    const t0 = await connect(h)
    h.app.spendFails = true
    const r = await refresh(h, t0.refresh_token)
    expect(r.status).toBe(503)
    expect(((await r.json()) as { error: string }).error).toBe('temporarily_unavailable')
    h.app.spendFails = false
    expect((await refresh(h, t0.refresh_token)).status).toBe(200)
  })
})

describe('S9: withdraw_link builds a URL and signs nothing', () => {
  test('with 200, over the balance, malformed, and without an amount', async () => {
    const h = withBodies(harness())
    const t = await connect(h)

    const ok = await callTool(h, t.access_token, 'withdraw_link', { amount: '200' })
    expect(ok.result!.isError).toBeUndefined()
    expect(ok.result!.structuredContent.url).toBe(`${APP_ORIGIN}/?withdraw=200`)
    expect(ok.result!.content[0]!.text).toContain('signs with their passkey')

    const over = await callTool(h, t.access_token, 'withdraw_link', { amount: '1250.51' })
    expect(over.result!.isError).toBe(true)
    expect(over.result!.structuredContent).toEqual({ error: 'amount_over_balance', availableUsdc: '1250' })

    const bad = await callTool(h, t.access_token, 'withdraw_link', { amount: '1.234' })
    expect(bad.result!.isError).toBe(true)

    const plain = await callTool(h, t.access_token, 'withdraw_link')
    expect(plain.result!.structuredContent.url).toBe(`${APP_ORIGIN}/`)

    // Only reads reached the app (the contract has no write); the amount is the one argument in the audit.
    expect(h.app.reads.map((r) => r.read)).toEqual(['funding', 'funding'])
    const rows = h.app.records.filter((r) => r.tool === 'withdraw_link')
    expect(rows.map((r) => [r.outcome, r.amount])).toEqual([
      ['ok', '200'],
      ['refused', '1250.51'],
      ['refused', undefined],
      ['ok', undefined],
    ])
  })
})

describe('withdraw_link uses the Worker\'s own APP_ORIGIN', () => {
  test('beta links to the beta app, prod to the prod app', async () => {
    const beta = withBodies(harness({ MAMORU_ENV: 'beta', APP_ORIGIN: 'https://beta.mamoru.lol' }))
    const tb = await connect(beta)
    const b = await callTool(beta, tb.access_token, 'withdraw_link', { amount: '10' })
    expect(b.result!.structuredContent.url).toBe('https://beta.mamoru.lol/?withdraw=10')
    const prod = withBodies(harness({ APP_ORIGIN: 'https://app.mamoru.lol' }))
    const tp = await connect(prod)
    expect((await callTool(prod, tp.access_token, 'withdraw_link')).result!.structuredContent.url).toBe('https://app.mamoru.lol/')
  })
})

describe('S10: third-party strings are stripped and capped', () => {
  test('bidi, control and zero-width characters never reach the output', async () => {
    const h = withBodies(harness())
    setCimdName(`${'‮'.repeat(3)}${'x'.repeat(200)}`)
    const t = await connect(h)
    expect([...h.app.consents.values()][0]!.input.client.name).toBe('x'.repeat(64))
    const p = await callTool(h, t.access_token, 'positions')
    const a = await callTool(h, t.access_token, 'activity')
    const all = JSON.stringify([p.body, a.body])
    expect(all).not.toMatch(/[\u0000-\u001f‪-‮⁦-⁩​]/)
    expect(p.result!.structuredContent.positions[0].tokens[1].symbol).toBe('USDC')
    expect(p.result!.structuredContent.positions[0].pool).toBe('WETH/USDC 0.05%')
    expect(a.result!.structuredContent.ops.find((o: { id: string }) => o.id === 'op-2').asset).toBe('USDC')
    // The text renderings carry no third-party string at all.
    expect(p.result!.content[0]!.text).not.toContain('USDC 0.05')
  })
})

describe('S11: limits', () => {
  test('the 61st call in a minute on one grant is limited with retry_after', async () => {
    const h = withBodies(harness())
    const t = await connect(h)
    for (let i = 0; i < 60; i++) expect((await callTool(h, t.access_token, 'withdraw_link')).result!.isError).toBeUndefined()
    const c = await callTool(h, t.access_token, 'withdraw_link')
    expect(c.result!.isError).toBe(true)
    expect(c.result!.structuredContent.error).toBe('rate_limited')
    expect(c.result!.structuredContent.limit).toBe('grant-minute')
    expect(c.result!.structuredContent.retry_after).toBeGreaterThan(0)
    expect(c.result!.content[0]!.text).toContain('retry_after=')
    expect(h.app.records.filter((r) => r.outcome === 'limited')).toHaveLength(1)
  })

  test('refused calls count too: 60 refusals, then the next call is limited', async () => {
    const h = withBodies(harness())
    const t = await connect(h)
    for (let i = 0; i < 30; i++) expect((await callTool(h, t.access_token, 'account_summary', { accountKey: 'other' })).result!.isError).toBe(true)
    for (let i = 0; i < 30; i++) expect((await callTool(h, t.access_token, 'withdraw_link', { amount: '1.234' })).result!.isError).toBe(true)
    const c = await callTool(h, t.access_token, 'withdraw_link')
    expect(c.result!.structuredContent.error).toBe('rate_limited')
    expect(h.app.reads).toHaveLength(0)
    expect(h.app.records.filter((r) => r.outcome === 'refused')).toHaveLength(60)
  })

  test('per account across grants, and per grant per day', async () => {
    const h = withBodies(harness({ ACCOUNT_MINUTE_LIMIT: new MemoryRateLimit(2) }))
    const t = await connect(h)
    await callTool(h, t.access_token, 'withdraw_link')
    await callTool(h, t.access_token, 'withdraw_link')
    expect((await callTool(h, t.access_token, 'withdraw_link')).result!.structuredContent.limit).toBe('account-minute')

    const d = withBodies(harness())
    const td = await connect(d)
    await d.kv.put(`mcp:day:grant-1:${new Date().toISOString().slice(0, 10)}`, '2000')
    const c = await callTool(d, td.access_token, 'account_summary')
    expect(c.result!.structuredContent.limit).toBe('grant-day')
    expect(d.app.reads).toHaveLength(0)
  })

  test('dynamic registration is limited per IP', async () => {
    const h = harness()
    const reg = () =>
      h.fetch('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' },
        body: JSON.stringify({ redirect_uris: ['https://dcr.example/cb'], client_name: 'DCR client', token_endpoint_auth_method: 'none' }),
      })
    for (let i = 0; i < 10; i++) expect((await reg()).status).toBe(201)
    const r = await reg()
    expect(r.status).toBe(429)
    expect(r.headers.get('retry-after')).toBe('60')
  })
})

describe('S12: one environment per grant', () => {
  test('a token whose grant was consented on beta gets 401 on prod', async () => {
    const beta = withBodies(harness({ MAMORU_ENV: 'beta' }))
    const t = await connect(beta)
    expect([...beta.app.consents.values()][0]!.input.env).toBe('beta')
    expect((await callTool(beta, t.access_token, 'account_summary')).result!.isError).toBeUndefined()
    const prod = harness({}, { kv: beta.kv, app: beta.app })
    const r = await rpc(prod, t.access_token, 'tools/list')
    expect(r.status).toBe(401)
    expect(r.res.headers.get('www-authenticate')).toContain('resource_metadata=')
  })
})

describe('S13: flag off', () => {
  test('/authorize says not available and /mcp is 404 for every token', async () => {
    const on = withBodies(harness())
    const t = await connect(on)
    const off = harness({ AGENT_MCP_ENABLED: 'false' }, { kv: on.kv, app: on.app })
    const { challenge } = await pkce()
    const a = await off.fetch(authorizeUrl({ challenge, method: 'S256', scope: 'account:read' }))
    expect(a.status).toBe(503)
    expect(await a.text()).toContain('not available yet')
    expect((await rpc(off, t.access_token, 'tools/list')).status).toBe(404)
    expect((await rpc(off, null, 'tools/list')).status).toBe(404)
    expect((await off.fetch('/authorize/done?c=consent1xyz')).status).toBe(503)
    expect((await refresh(off, t.refresh_token)).status).toBe(404)
    const reg = await off.fetch('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://dcr.example/cb'], client_name: 'x', token_endpoint_auth_method: 'none' }),
    })
    expect(reg.status).toBe(404)
  })
})

describe('R7: the account is the grant, never an argument', () => {
  test('an account argument is refused and never reaches the app', async () => {
    const h = withBodies(harness())
    const t = await connect(h)
    for (const [tool, args] of [
      ['account_summary', { accountKey: '33333333-3333-4333-8333-333333333333' }],
      ['positions', { account: 'other' }],
      ['activity', { limit: 5, accountKey: 'other' }],
      ['withdraw_link', { amount: '1', accountKey: 'other' }],
    ] as const) {
      const c = await callTool(h, t.access_token, tool, args)
      expect(c.result!.isError).toBe(true)
    }
    expect(h.app.reads).toHaveLength(0)
    await callTool(h, t.access_token, 'earnings')
    expect(new Set(h.app.reads.map((r) => r.principal.accountKey))).toEqual(new Set([ACCOUNT_A]))
  })
})

describe('scopes and revocation', () => {
  test('a grant without activity:read cannot call activity', async () => {
    const h = withBodies(harness())
    const t = await connect(h, 'account:read')
    const c = await callTool(h, t.access_token, 'activity')
    expect(c.result!.isError).toBe(true)
    expect(c.result!.content[0]!.text).toContain('activity:read')
    expect(h.app.reads).toHaveLength(0)
    expect(h.app.records.at(-1)!.outcome).toBe('refused')
  })

  test('grantAlive is cached 60 s; a revoked grant fails with access revoked and loses its tokens', async () => {
    const h = withBodies(harness())
    const t = await connect(h)
    await callTool(h, t.access_token, 'account_summary')
    await callTool(h, t.access_token, 'positions')
    expect(h.app.aliveCalls).toBe(1)

    resetAliveCache() // the 60 s pass
    h.app.alive = false
    const c = await callTool(h, t.access_token, 'account_summary')
    expect(c.result!.isError).toBe(true)
    expect(c.result!.structuredContent.error).toBe('access_revoked')
    expect((await rpc(h, t.access_token, 'tools/list')).status).toBe(401)
    expect((await refresh(h, t.refresh_token)).status).toBe(400)
  })

  test('an app read the app refuses is a refusal, with no partial data', async () => {
    const h = withBodies(harness())
    h.app.bodies['vs-idle'] = { status: 404, body: { error: 'Account not found.' } }
    const t = await connect(h)
    const c = await callTool(h, t.access_token, 'earnings')
    expect(c.result!.isError).toBe(true)
    expect(c.result!.structuredContent).toBeUndefined()
    expect(h.app.records.at(-1)!.outcome).toBe('refused')
  })

  test('a DCR client is shown as unverified (no client_id host)', async () => {
    const h = harness()
    const reg = await h.fetch('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://dcr.example/cb'], client_name: 'DCR‮ client', token_endpoint_auth_method: 'none' }),
    })
    const { client_id } = (await reg.json()) as { client_id: string }
    const { challenge } = await pkce()
    const a = await h.fetch(authorizeUrl({ clientId: client_id, redirectUri: 'https://dcr.example/cb', challenge, method: 'S256', scope: '' }))
    expect(a.status).toBe(302)
    const [consent] = [...h.app.consents.values()]
    expect(consent!.input.client).toEqual({ clientId: client_id, name: 'DCR client', clientIdHost: null, redirectUri: 'https://dcr.example/cb' })
    expect(consent!.input.scopes).toEqual(['account:read'])
  })
})
