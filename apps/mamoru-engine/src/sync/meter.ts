/**
 * JSON-RPC requests of one run by provider label and method (otto/mamoru#599). The label is a position or a fixed
 * name ("state:0", "publicnode"), never a URL: a URL can carry a key. Counted per HTTP request sent (countFetches), so
 * retries and the request that failed before the next provider took over are counted under the provider they went to.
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

/**
 * Hook for viem http's `onFetchRequest`: counts each JSON-RPC call of every HTTP request actually sent under `label`
 * (a batch is several calls in one request), so a retry the transport makes is counted again, as the provider bills it.
 */
export function countFetches(meter: RpcMeter | undefined, label: string): ((request: Request, init: RequestInit) => void) | undefined {
  if (!meter) return undefined
  return (_request, init) => {
    try {
      const body = JSON.parse(String(init.body)) as { method?: unknown } | { method?: unknown }[]
      for (const call of Array.isArray(body) ? body : [body]) meter.count(label, typeof call.method === 'string' ? call.method : 'unknown')
    } catch {
      meter.count(label, 'unknown')
    }
  }
}
