// Worker errors from Cloudflare's analytics (GraphQL `workersInvocationsAdaptive`), the health signal the release train
// reads before and after promoting (otto/mamoru#515). The token is wrangler's own login (`wrangler auth token`, which
// refreshes it) or CLOUDFLARE_API_TOKEN; it is never printed.
export type Counts = { requests: number; errors: number }

const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql'

export async function workerCounts(input: {
  accountId: string
  script: string
  since: Date
  until: Date
  token: string
  fetch?: typeof fetch
}): Promise<Counts> {
  const query = `query($a: String!, $s: String!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $a }) {
    workersInvocationsAdaptive(limit: 10000, filter: { scriptName: $s, datetime_geq: $from, datetime_leq: $to }) { sum { requests errors } } } } }`
  const variables = { a: input.accountId, s: input.script, from: input.since.toISOString(), to: input.until.toISOString() }
  const res = await (input.fetch ?? fetch)(ENDPOINT, {
    method: 'POST',
    headers: { authorization: `Bearer ${input.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const body = (await res.json().catch(() => null)) as {
    data?: { viewer?: { accounts?: { workersInvocationsAdaptive?: { sum?: Partial<Counts> }[] }[] } }
    errors?: { message: string }[] | null
  } | null
  if (!res.ok || !body || (body.errors && body.errors.length > 0)) throw new Error(`Cloudflare analytics: ${res.status} ${body?.errors?.map((e) => e.message).join('; ') ?? 'unreadable answer'}`)
  const account = body.data?.viewer?.accounts?.[0]
  if (!account) throw new Error('Cloudflare analytics: the account is not visible to this token')
  const rows = account.workersInvocationsAdaptive
  if (!rows) throw new Error('Cloudflare analytics: no workersInvocationsAdaptive in the answer')
  // At the limit the answer may be cut: a partial sum must not pass for the whole window.
  if (rows.length >= 10000) throw new Error('Cloudflare analytics: the answer hit its row limit')
  return rows.reduce<Counts>(
    (t, row) => ({ requests: t.requests + (row.sum?.requests ?? 0), errors: t.errors + (row.sum?.errors ?? 0) }),
    { requests: 0, errors: 0 },
  )
}

/** Errors a window may have whatever the baseline: on beta's traffic one bad request is noise, not a regression. */
export const ERROR_FLOOR = 3
/** The highest error ratio a window may have whatever the baseline. */
export const RATIO_FLOOR = 0.01

/**
 * Is a window (the soak, or the minutes after a deploy) no worse than the baseline before it? Healthy when it saw
 * requests and has at most ERROR_FLOOR errors, or an error ratio at most max(RATIO_FLOOR, 2 × the baseline's).
 * `errors` counts failed invocations (uncaught exceptions, limits), not 500s the app returns itself: those are the
 * smoke test's job.
 */
export function errorsHealthy(window: Counts, baseline: Counts): { ok: true; detail: string } | { ok: false; detail: string } {
  const ratio = (c: Counts) => (c.requests === 0 ? 0 : c.errors / c.requests)
  const pct = (r: number) => `${(r * 100).toFixed(2)}%`
  const detail = `${window.errors} errors in ${window.requests} requests (${pct(ratio(window))}); before: ${baseline.errors} in ${baseline.requests} (${pct(ratio(baseline))})`
  // No requests at all is no evidence: analytics lag, a wrong script name, or nobody reached it.
  if (window.requests === 0) return { ok: false, detail: `${detail}: no requests in the window` }
  if (window.errors <= ERROR_FLOOR) return { ok: true, detail }
  const limit = Math.max(RATIO_FLOOR, 2 * ratio(baseline))
  return ratio(window) <= limit ? { ok: true, detail } : { ok: false, detail: `${detail}: above ${pct(limit)}` }
}

/** wrangler prints a banner before the token: the token is the last non-empty line. */
export function tokenFromWranglerOutput(out: string): string | undefined {
  const last = out.split('\n').map((l) => l.trim()).filter(Boolean).at(-1)
  return last && /^[A-Za-z0-9_\-.]{20,}$/.test(last) ? last : undefined
}
