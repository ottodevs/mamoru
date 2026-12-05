import type { Context, MiddlewareHandler } from 'hono'
import { AGENT_READ_QUERY, AGENT_READS, isAgentRead, type AgentPrincipal } from '@mamoru/agent-contract'
import type { AppEnv } from '../context.ts'
import { apiError } from '../errors.ts'

// Spec 015 (otto/mamoru#556): the principal of a read the account MCP asks for, as the owner sees it, read-only.
//
// How it reaches a request: only the AgentReads RPC entrypoint (agent/rpc.ts) builds one, and passes it to the app's
// fetch inside the per-call env object under AGENT_VIEW, a Symbol of this module. Nothing a public HTTP request carries
// can set it: not a header, not a cookie, and not a binding either (wrangler vars and bindings are string-keyed), so a
// request from the internet never runs as an agent (S7). The MCP never calls the app over HTTP.
//
// What it may do: GET (or HEAD) of /api/accounts/<the grant's account>/<a read in AGENT_READS whose scope it holds>,
// with only the query parameters AGENT_READ_QUERY names. Everything else is refused before any route runs (S6).

export const AGENT_VIEW: unique symbol = Symbol('mamoru.agent-view')
export type AgentView = AgentPrincipal

const ACCOUNT_PATH = /^\/api\/accounts\/([^/]+)\/([a-z-]+)$/
const READS = new Set(['GET', 'HEAD'])

/** The agent principal of this request, if the RPC entrypoint built it. */
export function agentViewOf(c: Context): AgentView | null {
  const env = c.env as Record<PropertyKey, unknown> | undefined
  const v = env?.[AGENT_VIEW] as AgentView | undefined
  return v && typeof v === 'object' && typeof v.userId === 'string' && typeof v.accountKey === 'string' && Array.isArray(v.scopes) ? v : null
}

/** Whether an agent principal may send this request. */
export function agentAllows(method: string, path: string, query: URLSearchParams, view: Pick<AgentView, 'accountKey' | 'scopes'>): boolean {
  if (!READS.has(method)) return false
  const m = ACCOUNT_PATH.exec(path)
  if (!m) return false
  let key: string
  try {
    key = decodeURIComponent(m[1]!)
  } catch {
    return false
  }
  if (key !== view.accountKey) return false
  const read = m[2]!
  if (!isAgentRead(read) || !view.scopes.includes(AGENT_READS[read])) return false
  const allowed = new Set(AGENT_READ_QUERY[read] ?? [])
  for (const name of query.keys()) if (!allowed.has(name)) return false
  return true
}

export const agentAllowsRequest = (c: Context, view: AgentView) => agentAllows(c.req.method, c.req.path, new URL(c.req.url).searchParams, view)

/** Runs first on /api/*: an agent request outside its allowlist is refused; inside it, it is marked for the session. */
export const agentGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  const view = agentViewOf(c)
  if (!view) return next()
  c.set('agentView', view)
  if (agentAllowsRequest(c, view)) return next()
  return apiError(c, 403, 'This agent can only read its own account.', 'AGENT_READ_ONLY')
}
