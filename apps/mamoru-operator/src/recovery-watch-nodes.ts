import { createPublicClient, custom, type EIP1193RequestFn, type PublicClient } from 'viem'
import { isLoopback, ONE_PROVIDER_METHOD, ONE_PROVIDER_READS, registrableDomain } from './rpc-proxy.ts'

// otto/mamoru#652: the providers that the watch of the accounts' Safes on Ethereum reads through. One pass reads through one of them. What a
// single one says of a new request is not taken: the others are asked, each on its own, so each has a client that asks it and nobody else.

/** `operator`: who runs it, or its domain when nobody said: two of one name are one opinion. `named`: one of ours, before the public ones. */
export type WatchNode = {
  operator: string
  named: boolean
  /** Asks this one alone. */
  client: PublicClient
  /** Asks this one first, and the others when it does not answer. */
  first: PublicClient
}

export class WatchNodes {
  private now: WatchNode
  private turn = 0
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
    return [true, false].flatMap((named) => {
      const group = this.all.filter((n) => n.named === named)
      return group.map((_, i) => group[(turn + i) % group.length]!)
    })
  }

  /** What is read from here on goes to that one first. */
  use(node: WatchNode): void {
    this.now = node
  }
}

/** Whom it asks: ours, and then the public ones. A node on this machine, as a fork is, is asked alone. */
export const watchProviders = (upstream: string, trusted: readonly string[], fallbacks: readonly string[]): { url: string; named: boolean }[] =>
  isLoopback(upstream) ? [{ url: upstream, named: true }] : [...[upstream, ...trusted].map((url) => ({ url, named: true })), ...fallbacks.map((url) => ({ url, named: false }))]

type Ask = (method: string, params: unknown) => Promise<unknown>

/** An error that is what the chain says, and not one of the provider. */
const reverted = (e: unknown): boolean => (e as { code?: unknown }).code === 3 || (e as { data?: unknown }).data != null

/**
 * The providers of the loopback proxy at `url`, whose names there are `labels`: its counters and the state of their quotas are the ones of every
 * other read. What is not a read of one block (the events) goes to the proxy, which has its own rules for it.
 */
export function watchNodes(o: { url: string; providers: readonly { url: string; named: boolean }[]; labelOf: (url: string) => string; operators: ReadonlyMap<string, string>; timeoutMs: number }): WatchNode[] {
  const proxied: Ask = async (method, params) => {
    const res = await fetch(o.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(o.timeoutMs) })
    const { result, error } = (await res.json()) as { result?: unknown; error?: { code: number; message: string; data?: unknown } }
    if (error) throw Object.assign(new Error(error.message), { code: error.code, data: error.data })
    return result
  }
  const client = (ask: Ask) => createPublicClient({ transport: custom({ request: (({ method, params }: { method: string; params?: unknown }) => ask(method, params ?? [])) as EIP1193RequestFn }, { retryCount: 0 }) }) as PublicClient
  const one = [...new Map(o.providers.map((p) => [o.labelOf(p.url), p])).entries()].map(([provider, { url, named }]) => {
    const domain = registrableDomain(new URL(url).hostname).toLowerCase()
    const ask: Ask = (method, params) => (ONE_PROVIDER_READS.has(method) ? proxied(ONE_PROVIDER_METHOD, [{ provider, method, params }]) : proxied(method, params))
    return { operator: o.operators.get(domain) ?? domain, named, ask }
  })
  return one.map(({ operator, named, ask }, i) => {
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
    return { operator, named, client: client(ask), first: client(first) }
  })
}
