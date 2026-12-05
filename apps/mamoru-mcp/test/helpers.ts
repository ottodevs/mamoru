import "./cf-shim.ts"
import { consentRequestHash, type AgentRevokeReason, type AgentCall, type AgentEnv, type AgentPrincipal, type AgentRead, type AgentReadResult, type AgentReadsRpc, type OpenConsentInput, type OpenedConsent, type SpentConsent } from '@mamoru/agent-contract'
import type { Env } from '../src/env.ts'
import { MemoryRateLimit } from '../src/limits.ts'

export const MCP_ORIGIN = 'http://localhost:8787'
export const APP_ORIGIN = 'https://app.example.test'
export const RESOURCE = `${MCP_ORIGIN}/mcp`
export const CIMD_ID = 'https://agent.example.com/oauth/client.json'
export const CIMD_REDIRECT = 'https://agent.example.com/callback'

// The provider enables CIMD only under the global_fetch_strictly_public flag, which workerd exposes like this.
;(globalThis as { Cloudflare?: unknown }).Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } }

const realFetch = globalThis.fetch
let cimdName = 'Agent ‮evil\u0007 Client'
export function setCimdName(name: string): void {
  cimdName = name
}
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (url === CIMD_ID) {
    return new Response(JSON.stringify({ client_id: CIMD_ID, client_name: cimdName, redirect_uris: [CIMD_REDIRECT], token_endpoint_auth_method: 'none' }), {
      headers: { 'content-type': 'application/json' },
    })
  }
  if (url.startsWith('https://')) throw new Error(`unexpected outbound fetch in a test: ${url}`)
  return realFetch(input as RequestInfo, init)
}) as typeof fetch

/** The KV subset the provider and this Worker use, in memory, with TTLs on a clock the test can move. */
export class MemoryKV {
  readonly data = new Map<string, { value: string; expiresAt: number | null; metadata: unknown }>()
  now = () => Date.now()

  private live(key: string) {
    const e = this.data.get(key)
    if (!e) return null
    if (e.expiresAt !== null && e.expiresAt <= this.now()) {
      this.data.delete(key)
      return null
    }
    return e
  }
  async get(key: string, opts?: unknown): Promise<unknown> {
    const e = this.live(key)
    if (!e) return null
    const type = typeof opts === 'string' ? opts : (opts as { type?: string } | undefined)?.type
    return type === 'json' ? JSON.parse(e.value) : e.value
  }
  async getWithMetadata(key: string, opts?: unknown) {
    const e = this.live(key)
    return { value: e ? await this.get(key, opts) : null, metadata: e?.metadata ?? null }
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number; expiration?: number; metadata?: unknown }) {
    const expiresAt = opts?.expirationTtl ? this.now() + opts.expirationTtl * 1000 : opts?.expiration ? opts.expiration * 1000 : null
    this.data.set(key, { value: String(value), expiresAt, metadata: opts?.metadata ?? null })
  }
  async delete(key: string) {
    this.data.delete(key)
  }
  async list(opts?: { prefix?: string; limit?: number; cursor?: string }) {
    const prefix = opts?.prefix ?? ''
    const names = [...this.data.keys()].filter((k) => k.startsWith(prefix) && this.live(k)).sort()
    const start = opts?.cursor ? Number(opts.cursor) : 0
    const limit = opts?.limit ?? 1000
    const page = names.slice(start, start + limit)
    const done = start + limit >= names.length
    return {
      keys: page.map((name) => ({ name, metadata: this.data.get(name)?.metadata ?? undefined, expiration: undefined })),
      list_complete: done,
      ...(done ? {} : { cursor: String(start + limit) }),
    }
  }
}

export const ACCOUNT_A = '11111111-1111-4111-8111-111111111111'
export const USER_A = '22222222-2222-4222-8222-222222222222'

/** A fake app `AgentReads`: consents the test approves by hand, canned reads, and every call it saw. */
export class FakeApp implements AgentReadsRpc {
  consents = new Map<string, { input: OpenConsentInput; hash: string; approved: boolean; spent: boolean; verifier: string | null }>()
  reads: { principal: AgentPrincipal; read: AgentRead; query?: Record<string, string> }[] = []
  records: AgentCall[] = []
  alive = true
  aliveCalls = 0
  approval: Omit<SpentConsent, 'scopes' | 'env'> & { env?: AgentEnv } = { grantId: 'grant-1', userId: USER_A, accountKey: ACCOUNT_A }
  bodies: Partial<Record<AgentRead, AgentReadResult>> = {}
  /** The app's own origin, where its consent screen lives (the harness sets it from APP_ORIGIN). */
  origin = APP_ORIGIN
  private n = 0

  async openConsent(input: OpenConsentInput): Promise<OpenedConsent> {
    const id = `consent${++this.n}xyz`
    const hash = await consentRequestHash(id, input.client, input.scopes, input.env)
    this.consents.set(id, { input, hash, approved: false, spent: false, verifier: null })
    return { id, requestHash: hash, consentUrl: `${this.origin}/connect#${id}`, expiresAt: new Date(Date.now() + 600_000).toISOString() }
  }
  /** The owner approves; returns the one-time verifier the app puts in the approving browser's redirect. */
  approve(id: string): string {
    const c = this.consents.get(id)!
    c.approved = true
    const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    c.verifier = verifier
    return verifier
  }
  spendCount = 0
  async spendConsent(id: string, requestHash: string, verifier: string): Promise<SpentConsent | null> {
    const c = this.consents.get(id)
    if (!c || !c.approved || c.spent || c.hash !== requestHash || c.verifier !== verifier) return null
    this.spendCount += 1
    c.spent = true
    return { ...this.approval, env: this.approval.env ?? c.input.env, scopes: c.input.scopes }
  }
  async grantAlive(_grantId: string, _env: AgentEnv): Promise<boolean> {
    this.aliveCalls += 1
    return this.alive
  }
  async read(principal: AgentPrincipal, read: AgentRead, query?: Record<string, string>): Promise<AgentReadResult> {
    this.reads.push({ principal, read, query })
    return this.bodies[read] ?? { status: 200, body: {} }
  }
  revoked: { grantId: string; reason: AgentRevokeReason }[] = []
  spentRefresh = new Set<string>()
  spendCalls: { grantId: string; hash: string; verdict: 'fresh' | 'reused' }[] = []
  spendFails = false
  /** Atomic like the D1 insert: the first spend of a hash is fresh, every later one reused (and the grant revoked). */
  async spendRefresh(grantId: string, refreshTokenHash: string): Promise<'fresh' | 'reused'> {
    if (this.spendFails) throw new Error('D1 unavailable')
    const key = `${grantId}:${refreshTokenHash}`
    const verdict = this.spentRefresh.has(key) ? 'reused' : 'fresh'
    this.spentRefresh.add(key)
    this.spendCalls.push({ grantId, hash: refreshTokenHash, verdict })
    return verdict
  }
  async revokeGrant(grantId: string, reason: AgentRevokeReason): Promise<void> {
    this.revoked.push({ grantId, reason })
  }
  async record(calls: AgentCall[]): Promise<void> {
    this.records.push(...calls)
  }
}

export type Harness = {
  env: Env
  app: FakeApp
  kv: MemoryKV
  fetch: (path: string, init?: RequestInit) => Promise<Response>
}

export function harness(over: Partial<Env> = {}, shared?: { kv?: MemoryKV; app?: FakeApp }): Harness {
  const kv = shared?.kv ?? new MemoryKV()
  const app = shared?.app ?? new FakeApp()
  const env: Env = {
    OAUTH_KV: kv as unknown as KVNamespace,
    APP: app,
    MAMORU_ENV: 'prod',
    APP_ORIGIN,
    MCP_ORIGIN,
    AGENT_MCP_ENABLED: 'true',
    GRANT_MINUTE_LIMIT: new MemoryRateLimit(60),
    ACCOUNT_MINUTE_LIMIT: new MemoryRateLimit(120),
    REGISTER_LIMIT: new MemoryRateLimit(10),
    AUTHORIZE_LIMIT: new MemoryRateLimit(30),
    ...over,
  }
  app.origin = env.APP_ORIGIN
  return {
    env,
    app,
    kv,
    async fetch(path, init) {
      const waits: Promise<unknown>[] = []
      const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext
      // Loaded after cf-shim registered `cloudflare:workers` (a static import would resolve it first).
      const worker = (await import('../src/index.ts')).default
      const res = await worker.fetch(new Request(new URL(path, MCP_ORIGIN).toString(), init), env, ctx)
      // Drain the body first so work scheduled while it streams is in `waits`, then settle that work.
      const body = await res.arrayBuffer()
      for (let i = 0; i < 3; i++) await Promise.all(waits.splice(0))
      return new Response(res.status === 101 || res.status === 204 || res.status === 304 ? null : body, { status: res.status, headers: res.headers })
    },
  }
}

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const verifier = Buffer.from(bytes).toString('base64url')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return { verifier, challenge: Buffer.from(new Uint8Array(digest)).toString('base64url') }
}

export function authorizeUrl(p: { clientId?: string; redirectUri?: string; challenge?: string; method?: string; scope?: string; state?: string }): string {
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: p.clientId ?? CIMD_ID,
    redirect_uri: p.redirectUri ?? CIMD_REDIRECT,
    state: p.state ?? 'st4te',
    resource: RESOURCE,
  })
  if (p.scope !== undefined) q.set('scope', p.scope)
  if (p.challenge !== undefined) q.set('code_challenge', p.challenge)
  if (p.method !== undefined) q.set('code_challenge_method', p.method)
  return `/authorize?${q}`
}

/** The `name=value` of the consent cookie an /authorize response set (what the browser sends back to /done). */
export function consentCookie(res: Response): string {
  const set = res.headers.get('set-cookie') ?? ''
  const pair = set.split(';')[0]!
  if (!pair.startsWith('__Host-mcp-consent-')) throw new Error(`no consent cookie: ${set}`)
  return pair
}

export type Tokens = { access_token: string; refresh_token: string; expires_in: number; scope: string; resource?: string }

/** The whole consent flow for a CIMD client: authorize → app approval → done → code exchange. */
export async function connect(h: Harness, scope = 'account:read activity:read'): Promise<Tokens> {
  const { verifier, challenge } = await pkce()
  const a = await h.fetch(authorizeUrl({ challenge, method: 'S256', scope }))
  if (a.status !== 302) throw new Error(`authorize: ${a.status} ${await a.text()}`)
  const consentUrl = new URL(a.headers.get('location')!)
  const id = consentUrl.hash.slice(1)
  const v = h.app.approve(id)
  const done = await h.fetch(`/authorize/done?c=${id}&v=${v}`, { headers: { cookie: consentCookie(a) } })
  if (done.status !== 302) throw new Error(`done: ${done.status} ${await done.text()}`)
  const back = new URL(done.headers.get('location')!)
  const code = back.searchParams.get('code')!
  const t = await h.fetch('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: CIMD_REDIRECT, client_id: CIMD_ID, code_verifier: verifier, resource: RESOURCE }),
  })
  if (t.status !== 200) throw new Error(`token: ${t.status} ${await t.text()}`)
  return (await t.json()) as Tokens
}

export async function refresh(h: Harness, refreshToken: string): Promise<Response> {
  return h.fetch('/oauth/token', {
    method: 'POST',
    // With a parameter on purpose: the reuse check must read the media type as the provider does.
    headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CIMD_ID }),
  })
}

let rpcId = 0
/** One 2025-era stateless JSON-RPC call to /mcp. */
export async function rpc(h: Harness, token: string | null, method: string, params: unknown = {}): Promise<{ status: number; body: any; res: Response }> {
  const res = await h.fetch('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  })
  const text = await res.clone().text()
  let body: unknown = text
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('application/json')) body = JSON.parse(text)
  else if (ct.includes('text/event-stream')) {
    const data = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .filter(Boolean)
    body = data.length ? JSON.parse(data.at(-1)!) : null
  }
  return { status: res.status, body, res }
}

export async function callTool(h: Harness, token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await rpc(h, token, 'tools/call', { name, arguments: args })
  return { status: r.status, result: r.body?.result as { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: any } | undefined, body: r.body }
}
