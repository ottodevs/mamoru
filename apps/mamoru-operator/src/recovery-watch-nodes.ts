import { createPublicClient, custom, type EIP1193RequestFn, type PublicClient } from 'viem'
import { WITNESSES_NEEDED } from './recovery-witnesses.ts'
import { isLoopback, ONE_PROVIDER_METHOD, ONE_PROVIDER_READS, registrableDomain } from './rpc-proxy.ts'

// otto/mamoru#652: the providers that the watch of the accounts' Safes on Ethereum reads through. One pass reads through one of them. What a
// single one says of a new request is not taken: the others are asked, each on its own, so each has a client that asks it and nobody else.

/** `operator`: who runs it; null: nobody named it, and it goes by its `domain`. `ours`: not a public one, and asked before those. */
export type WatchNode = {
  operator: string | null
  domain: string
  ours: boolean
  /** Asks this one alone. */
  client: PublicClient
  /** Asks this one first, and the others when it does not answer. */
  first: PublicClient
}

export class WatchNodes {
  private now: WatchNode
  private turn = 0
  /** Whom the next pass asks after the others. */
  private last?: WatchNode
  /** Reads through the provider of the pass, whichever it is: kept by what outlives a pass. */
  readonly client: PublicClient
  constructor(readonly all: readonly WatchNode[]) {
    if (!all.length) throw new Error('the watch needs a provider')
    this.now = all[0]!
    this.client = new Proxy({} as PublicClient, { get: (_, key) => Reflect.get(this.now.first, key) })
  }

  /** Whom the next pass asks, one after the other until one will do: ours and then the public ones, and in each group another one begins each time. */
  order(): WatchNode[] {
    const turn = this.turn++
    const line = [true, false].flatMap((ours) => {
      const group = this.all.filter((n) => n.ours === ours)
      return group.map((_, i) => group[(turn + i) % group.length]!)
    })
    const last = this.last
    delete this.last
    return last ? [...line.filter((n) => n !== last), last] : line
  }

  /** The next pass, and no other, begins with another one than this. */
  notNext(): void {
    this.last = this.now
  }

  /** Each one to be asked on its own. No name of an operator is a domain. */
  get witnesses(): { operator: string; client: PublicClient }[] {
    return this.all.map((n) => ({ operator: n.operator ?? n.domain, client: n.client }))
  }

  /** The operators that somebody named, among those it has. */
  get operators(): string[] {
    return [...new Set(this.all.flatMap((n) => (n.operator === null ? [] : [n.operator])))]
  }

  named(operator: string): boolean {
    return this.all.some((n) => n.operator === operator)
  }

  /** A named operator has one vote. All those that nobody named have one together: they can be one company, or doors to one node. */
  votes(list: readonly { operator: string }[]): number {
    return new Set(list.map(({ operator }) => (this.named(operator) ? operator : null))).size
  }

  /** Whether what `yes` say is taken: two votes at least, and more than those who say another thing have. So it takes a named one, and those with no name never outvote two of these. */
  agreed(yes: readonly { operator: string }[], no: readonly { operator: string }[]): boolean {
    return this.votes(yes) >= WITNESSES_NEEDED && this.votes(yes) > this.votes(no)
  }

  /** What is read from here on goes to that one first. */
  use(node: WatchNode): void {
    this.now = node
  }
}

/** Whom it asks: ours, and then the public ones. A node on this machine, as a fork is, is asked alone. */
export const watchProviders = (upstream: string, trusted: readonly string[], fallbacks: readonly string[]): { url: string; ours: boolean }[] =>
  isLoopback(upstream) ? [{ url: upstream, ours: true }] : [...[upstream, ...trusted].map((url) => ({ url, ours: true })), ...fallbacks.map((url) => ({ url, ours: false }))]

/** Said at each start: how many operators the watch of Ethereum can tell apart. `none`: it can confirm nothing there. `alone`: on a fork, where its one node is believed. */
export const watchLine = (nodes: WatchNodes, alone: boolean): { none: boolean; line: string } => {
  if (alone) return { none: false, line: 'the recovery watch of chain 1 believes the one node that it has (MAMORU_RECOVERY_WITNESSES)' }
  const who = nodes.operators
  const has = `the recovery watch of chain 1 has ${nodes.all.length} provider${nodes.all.length === 1 ? '' : 's'}`
  return who.length
    ? { none: false, line: `${has} and ${who.length} named operator${who.length === 1 ? '' : 's'} (${who.join(', ')})` }
    : { none: true, line: `${has} and no named operator: no new recovery there is told to its owner, only to ops` }
}

type Ask = (method: string, params: unknown) => Promise<unknown>

/** An error that is what the chain says, and not one of the provider: these come with data of their own too, on a quota. */
const reverted = (e: unknown): boolean => {
  const { code, data } = e as { code?: unknown; data?: unknown }
  return code === 3 || (typeof data === 'string' && /^0x[0-9a-f]*$/i.test(data))
}

/**
 * The providers of the loopback proxy at `url`, whose names there are `labels`: its counters and the state of their quotas are the ones of every
 * other read. What is not a read of one block (the events) goes to the proxy, which has its own rules for it.
 */
export function watchNodes(o: { url: string; providers: readonly { url: string; ours: boolean }[]; labelOf: (url: string) => string; operators: ReadonlyMap<string, string>; timeoutMs: number }): WatchNode[] {
  const proxied: Ask = async (method, params) => {
    const res = await fetch(o.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(o.timeoutMs) })
    const { result, error } = (await res.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } }
    if (error) throw Object.assign(new Error(error.message), { code: error.code, data: error.data })
    return result
  }
  const client = (ask: Ask) => createPublicClient({ transport: custom({ request: (({ method, params }: { method: string; params?: unknown }) => ask(method, params ?? [])) as EIP1193RequestFn }, { retryCount: 0 }) }) as PublicClient
  const one = [...new Map(o.providers.map((p) => [o.labelOf(p.url), p])).entries()].map(([provider, { url, ours }]) => {
    const domain = registrableDomain(new URL(url).hostname).toLowerCase()
    const ask: Ask = (method, params) => (ONE_PROVIDER_READS.has(method) ? proxied(ONE_PROVIDER_METHOD, [{ provider, method, params }]) : proxied(method, params))
    return { operator: o.operators.get(domain) ?? null, domain, ours, ask }
  })
  return one.map(({ operator, domain, ours, ask }, i) => {
    const line = [...one.slice(i), ...one.slice(0, i)]
    const first: Ask = async (method, params) => {
      if (!ONE_PROVIDER_READS.has(method)) return proxied(method, params)
      let last: unknown
      for (const [k, next] of line.entries()) {
        try {
          const said = await next.ask(method, params)
          // A block that this one does not have: another one can.
          if (said !== null || k === line.length - 1) return said
        } catch (e) {
          if (reverted(e)) throw e
          last = e
        }
      }
      throw last
    }
    return { operator, domain, ours, client: client(ask), first: client(first) }
  })
}
