import { createPublicClient, http, type PublicClient } from 'viem'
import { registrableDomain } from './rpc-proxy.ts'

// otto/mamoru#613 (spec 018 RC-31): who confirms, each on its own, that the block that showed how a recovery ended is final.
// Two of them, run by two companies, and neither the one behind the proxy's upstream: that one has usually answered already.

/** How many independent operators a live recovery needs to settle anything. */
export const WITNESSES_NEEDED = 2

/** How long one of them may take: whoever hangs holds the pass of every other account. */
export const WITNESS_MS = 5_000

/** One of them, asked straight at its URL and once: a request left behind when the time is over is not sent again. */
export const witnessClient = (url: string): PublicClient => createPublicClient({ transport: http(url, { timeout: WITNESS_MS, retryCount: 0 }) }) as PublicClient

/** `none`: a lab or a fork, where the one node is all there is. Never the meaning of an empty list. */
export type RecoveryWitnesses = readonly { operator: string; client: PublicClient }[] | 'none'

/**
 * Who runs the nodes behind a provider's domain. A domain is not enough: two of them can resell the same nodes. One that is
 * neither here nor in MAMORU_RPC_OPERATORS is run by nobody we know, and does not count.
 */
export const DEFAULT_RPC_OPERATORS = 'alchemy.com=alchemy,quiknode.pro=quicknode'

/** MAMORU_RPC_OPERATORS: `domain=operator`, comma separated, over the defaults. A malformed entry stops the start. */
export function rpcOperators(v: string | undefined): Map<string, string> {
  const out = new Map<string, string>()
  for (const entry of `${DEFAULT_RPC_OPERATORS},${v ?? ''}`.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    const m = /^([a-z0-9-]+(?:\.[a-z0-9-]+)+)=([a-z0-9-]{2,40})$/.exec(entry)
    // Not repeated: whoever puts a URL here by mistake puts a key.
    if (!m || registrableDomain(m[1]!) !== m[1]) throw new Error('MAMORU_RPC_OPERATORS: each entry is a provider domain and who runs it, domain=operator')
    out.set(m[1]!, m[2]!)
  }
  return out
}

/**
 * The trusted endpoints that count, with who runs each, and the domains that do not because nobody said who does. None counts
 * while nobody said who runs an upstream (`unknown`): any of them could be the same company under another domain.
 */
export function independentOf<T extends { url: string }>(upstreams: readonly string[], trusted: readonly T[], operators: ReadonlyMap<string, string>): { witnesses: (T & { operator: string })[]; unnamed: string[]; unknown: string[] } {
  const domain = (url: string) => registrableDomain(new URL(url).hostname).toLowerCase()
  const unnamed = (urls: readonly string[]) => [...new Set(urls.map(domain).filter((d) => !operators.has(d)))]
  const own = new Set(upstreams.map((url) => operators.get(domain(url))))
  const unknown = unnamed(upstreams)
  const named = unknown.length ? [] : trusted.flatMap((t) => (operators.has(domain(t.url)) ? [{ ...t, operator: operators.get(domain(t.url))! }] : []))
  return { witnesses: named.filter((t) => !own.has(t.operator)), unnamed: unnamed(trusted.map((t) => t.url)), unknown }
}

/** Why recoveries cannot be confirmed with these, or null. Short: a log line is cut at 160 characters. */
export function witnessProblem(w: RecoveryWitnesses, unnamed: readonly string[] = []): string | null {
  if (w === 'none') return null
  const have = [...new Set(w.map((x) => x.operator))]
  if (have.length >= WITNESSES_NEEDED) return null
  return `recoveries cannot finish: ${have.length} of ${WITNESSES_NEEDED} independent providers${have.length ? ` (${have.join(', ')})` : ''}, see MAMORU_RPC_TRUSTED${unnamed.length ? `; not named in MAMORU_RPC_OPERATORS: ${unnamed.join(', ')}` : ''}`
}

/**
 * What the operator starts with. `upstream` is the provider's own URL, never the proxy's. MAMORU_RECOVERY_WITNESSES=none is for a fork alone (a loopback upstream): anywhere else, and with
 * any other value, the start is refused.
 */
export function recoveryWitnesses(o: { upstream: string; trusted: readonly string[]; operators?: string; setting?: string; forked: boolean }): { witnesses: RecoveryWitnesses; problem: string | null } {
  const setting = o.setting?.trim()
  if (setting && setting !== 'none') throw new Error('MAMORU_RECOVERY_WITNESSES is none, on a fork, or not set')
  if (setting && !o.forked) throw new Error('MAMORU_RECOVERY_WITNESSES=none is for a fork: here independent providers confirm a recovery')
  if (setting) return { witnesses: 'none', problem: null }
  const { witnesses, unnamed, unknown } = independentOf([o.upstream], o.trusted.map((url) => ({ url })), rpcOperators(o.operators))
  if (unknown.length) return { witnesses: [], problem: `recoveries cannot finish: nobody is named in MAMORU_RPC_OPERATORS for the upstream, ${unknown.join(', ')}` }
  const list = witnesses.map(({ operator, url }) => ({ operator, client: witnessClient(url) }))
  return { witnesses: list, problem: witnessProblem(list, unnamed) }
}
