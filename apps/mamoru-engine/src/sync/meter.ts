import type { Transport } from 'viem'

/**
 * JSON-RPC requests of one run by provider label and method (otto/mamoru#599). The label is a position or a fixed
 * name ("state:0", "publicnode"), never a URL: a URL can carry a key. A retry the transport makes inside itself is
 * not counted; a request that failed and moved on to the next provider is, under the provider that failed it.
 */
export class RpcMeter {
  private counts = new Map<string, Map<string, number>>()

  count(label: string, method: string): void {
    const methods = this.counts.get(label) ?? new Map<string, number>()
    methods.set(method, (methods.get(method) ?? 0) + 1)
    this.counts.set(label, methods)
  }

  /** `{ label: { method: n } }`, for the log line. */
  snapshot(): Record<string, Record<string, number>> {
    const out: Record<string, Record<string, number>> = {}
    for (const [label, methods] of this.counts) out[label] = Object.fromEntries(methods)
    return out
  }

  total(): number {
    let n = 0
    for (const methods of this.counts.values()) for (const c of methods.values()) n += c
    return n
  }

  /** Requests of one method across providers. */
  method(method: string): number {
    let n = 0
    for (const methods of this.counts.values()) n += methods.get(method) ?? 0
    return n
  }
}

/** The transport with every request counted under `label`, as the client issues it: identical in-flight reads that viem dedupes below this are counted each. */
export function metered(transport: Transport, meter: RpcMeter | undefined, label: string): Transport {
  if (!meter) return transport
  return (opts) => {
    const t = transport(opts)
    return { ...t, request: ((args: { method: string }, opts?: unknown) => (meter.count(label, args.method), (t.request as (a: unknown, o?: unknown) => unknown)(args, opts))) as typeof t.request }
  }
}
