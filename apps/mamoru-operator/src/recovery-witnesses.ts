import { createPublicClient, http, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import type { Registry } from '@mamoru/registry'
import { readGuardian, type GuardianClient, type GuardianRead } from '@mamoru/account/guardian'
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

/** The name of the setting, when it is why: a log line takes a word this long for a key and leaves it out, so it goes in the part that is not looked at. */
export const namesSetting = (why: string): string => (why.includes('MAMORU_RECOVERY_WITNESSES') ? ' (MAMORU_RECOVERY_WITNESSES)' : '')

/** Said at each start, for whoever deploys it: how many independent providers each chain has, and who they are. */
export const witnessLine = (chains: readonly (readonly [chainId: number, w: RecoveryWitnesses | null])[]): string =>
  `independent providers that confirm recoveries (${WITNESSES_NEEDED} needed): ${chains
    .map(([chainId, w]) => {
      const who = Array.isArray(w) ? [...new Set((w as Exclude<RecoveryWitnesses, 'none'>).map((x) => x.operator))] : []
      return `chain ${chainId}: ${w === null ? 'no provider' : w === 'none' ? 'its one node, a fork' : `${who.length}${who.length ? ` (${who.join(', ')})` : ''}`}`
    })
    .join('; ')}`

/** What one of them answered, or why it did not. `early`: it says that it cannot say so yet. */
export type Said<T> = { operator: string; answer: T | null; why: string; early?: boolean }

export const within = <T>(ms: number, run: Promise<T>, why = () => new Error(`no answer in ${ms} ms`)): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(why()), ms)
  })
  return Promise.race([run, late]).finally(() => clearTimeout(timer))
}

/** Each of them asked the same thing on its own, within its time. Throws with too few. */
export async function askWitnesses<T>(witnesses: RecoveryWitnesses, question: (client: PublicClient) => Promise<T>, o: { ms?: number; scrub?: (text: string) => string; early?: (e: unknown) => boolean } = {}): Promise<Said<T>[]> {
  const problem = witnessProblem(witnesses)
  if (problem) throw new Error(problem)
  const scrub = o.scrub ?? ((t: string) => t)
  return Promise.all(
    (witnesses === 'none' ? [] : witnesses).map(async ({ operator, client }) => {
      try {
        return { operator, answer: await within(o.ms ?? WITNESS_MS, question(client)), why: '' }
      } catch (e) {
        const line = e instanceof Error ? e.message.split('\n')[0]! : String(e)
        return { operator, answer: null, why: `no answer: ${scrub(line).slice(0, 120)}`, early: !!o.early?.(e) }
      }
    }),
  )
}

/** Who says so and who says not, one answer of each. Two keys of one operator are one opinion, and none when they differ. */
export const opinions = <T extends { operator: string }>(said: readonly T[], is: (s: T) => boolean): { yes: T[]; no: T[] } => {
  const [yes, no] = [true, false].map((so) => new Map(said.flatMap((s) => (is(s) === so ? [[s.operator, s] as const] : [])))) as [Map<string, T>, Map<string, T>]
  return { yes: [...yes.values()].filter((s) => !no.has(s.operator)), no: [...no.values()].filter((s) => !yes.has(s.operator)) }
}

/**
 * What the Safe's guardians are now, by two independent providers that are more than those that say otherwise: for what cannot be left to one, which
 * may be behind or lie. Each is asked at its last block, one of this last minute. Throws when they do not agree: nothing is known then.
 */
export async function guardiansNow(net: { client: PublicClient; witnesses: RecoveryWitnesses }, safe: Address, registry: Registry, o: { scrub?: (text: string) => string } = {}): Promise<Exclude<GuardianRead, { kind: 'unread' }>> {
  const read = async (client: PublicClient, fork = false) => {
    const { number, hash, timestamp } = await client.getBlock()
    if (number === null || !hash) throw new Error('its last block has no number or hash')
    const age = Math.floor(Date.now() / 1000) - Number(timestamp)
    if (!fork && age > GUARDIANS_NOW_MAX_AGE_S) throw new Error(`its last block is ${age} s old`)
    // By a clock that is behind, one that is old would pass as new.
    if (!fork && -age > GUARDIANS_NOW_MAX_AHEAD_S) throw new Error(`its last block is ${-age} s ahead of this clock`)
    const c = client as unknown as GuardianClient
    const at = { blockHash: hash, requireCanonical: true }
    const r = await readGuardian({ getCode: (a) => c.getCode({ ...a, ...at }), readContract: (a) => c.readContract({ ...a, ...at }) }, safe, registry)
    if (r.kind === 'unread') throw new Error(r.error)
    return r
  }
  // A lab or a fork: the one node is all there is.
  if (net.witnesses === 'none') return read(net.client, true)
  const said = await askWitnesses(net.witnesses, (client) => read(client), { scrub: o.scrub })
  const answers = said.flatMap((s) => (s.answer ? [{ operator: s.operator, answer: s.answer }] : []))
  for (const word of new Set(answers.map((a) => guardiansWord(a.answer)))) {
    const { yes, no } = opinions(answers, (a) => guardiansWord(a.answer) === word)
    if (yes.length >= WITNESSES_NEEDED && yes.length > no.length) return yes[0]!.answer
  }
  throw new Error(`the guardians are not confirmed by ${WITNESSES_NEEDED} independent providers (${said.map((s) => `${s.operator}: ${s.answer ? guardiansWord(s.answer) : s.why}`).join(', ')})`)
}

/** How old the last block of a provider may be to say what is there now: five of Ethereum's. */
export const GUARDIANS_NOW_MAX_AGE_S = 60
/** How far ahead of this operator's clock it may be. */
export const GUARDIANS_NOW_MAX_AHEAD_S = 30

/** What two of them have to say the same of: the nonce says whether a set-up that was sent has run, and the modules that are on whether any of the guardians has power. */
const guardiansWord = (r: Exclude<GuardianRead, { kind: 'unread' }>): string =>
  r.kind === 'none' ? 'no Safe' : [`nonce ${r.nonce}`, `${r.guardianThreshold} of ${r.guardians.toSorted().join('+') || 'none'}`, `on: ${r.recoveryModulesOn.toSorted().join('+') || 'none'}`, ...r.requests.map((q) => `waits: ${q.module} until ${q.executeAfter}`)].join(', ')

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
