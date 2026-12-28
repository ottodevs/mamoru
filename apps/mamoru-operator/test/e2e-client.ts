// The e2e scripts' one signed client for the operator's HTTP API. The next auth change touches this file only
// (the legacy HMAC went away on 23 Oct, otto/mamoru#140; e2e audit 4 Nov).
import { operatorSignature } from '../src/server.ts'

const RETRIES = 3
/** Waits between tries of a prepare the operator could not check (otto/mamoru#399): the fork's node can be a block behind
 * right after the owner's transaction, and the operator then asks for the same request again in a minute. */
const GRANT_CHECK_WAITS_MS = [5_000, 15_000, 30_000, 60_000]

/** One request signed like the Worker's: `x-mamoru-ts` (unix seconds) plus the timestamped HMAC. `fetchFn` for scripts that stub the global fetch. */
export async function signedCall<T>(
  baseUrl: string,
  secret: string,
  method: 'GET' | 'POST',
  path: string,
  accountHeader: string,
  body?: unknown,
  fetchFn: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<{ status: number; json: T }> {
  const raw = body === undefined ? '' : JSON.stringify(body)
  const header = { 'x-mamoru-account': accountHeader, 'content-type': 'application/json' }
  // A prepare on a cold fork over a public RPC can run for minutes: the e2e operator has no idle timeout (#449), and the
  // client waits as long (Bun's `timeout: false`). A 401 (a stale `x-mamoru-ts`) is signed and asked again. A request
  // that failed in transit is asked again only for a GET: a POST the operator may have handled is never replayed. The one
  // POST asked again is a prepare refused with 503 GRANT_CHECK_UNAVAILABLE: it changed nothing, and says to try again.
  let grantTries = 0
  for (let attempt = 1; ; attempt++) {
    const ts = String(Math.floor(Date.now() / 1000))
    const sig = operatorSignature(secret, method, path, accountHeader, raw, ts)
    let res: Response
    try {
      res = await fetchFn(baseUrl + path, { method, headers: { ...header, 'x-mamoru-ts': ts, 'x-mamoru-sig': sig }, body: method === 'POST' ? raw : undefined, timeout: false } as RequestInit)
    } catch (e) {
      if (method === 'POST' || attempt >= RETRIES) throw e
      continue
    }
    if (res.status === 401 && attempt < RETRIES) continue
    const json = (await res.json()) as T
    const wait = GRANT_CHECK_WAITS_MS[grantTries]
    if (wait !== undefined && res.status === 503 && path.endsWith('/prepare') && (json as { code?: string } | null)?.code === 'GRANT_CHECK_UNAVAILABLE') {
      grantTries++
      attempt = 0
      console.log(`[e2e] ${path.split('/').slice(-2).join('/')}: approvals not read yet, asked again in ${wait / 1000} s`)
      await sleep(wait)
      continue
    }
    return { status: res.status, json }
  }
}

/**
 * Runs a prepare on the operator object first, never signed, and drops it, so the signed HTTP prepare after it reads a
 * warm fork. A cold prepare reads thousands of slots through a rate-limited upstream (anvil's 330 CU/s; the keyed
 * provider answers 429 past ~30 req/s). It only shortens the signed one: each prepare draws its own session key, so the
 * slots of its new permission ids are read again (#449). Dropped because an unsigned non-activate prepare holds the
 * account's engine review for up to REVIEW_HOLD_MAX_MS.
 */
export async function warmPrepare(operator: object, prepare: () => Promise<{ prepareId: string }>): Promise<void> {
  const o = operator as unknown as { prepared: Map<string, unknown>; store: { state: { accounts: Record<string, { sponsored?: unknown[] }> } } }
  // A prepare may reserve sponsorship in the account's day budget; the unsigned warm-up gives it back, so the signed
  // prepare after it is not refused for a budget it never used (e2e-two-chain reset `sponsored` by hand for this).
  const sponsored = new Map(Object.entries(o.store.state.accounts).map(([k, a]) => [k, a.sponsored?.slice()]))
  const { prepareId } = await prepare()
  o.prepared.delete(prepareId)
  for (const [k, a] of Object.entries(o.store.state.accounts)) {
    const before = sponsored.get(k)
    if (before) a.sponsored = before
    else delete a.sponsored
  }
}
