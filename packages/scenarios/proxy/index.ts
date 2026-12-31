import type { Server } from 'bun'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir, cacheEnabled, CALL_DEADLINE_MS, DEFAULT_PIN_MAX_DAYS, EXIT_UPSTREAM_GAVE_UP, DEFAULT_UPSTREAM_CAP, ForkCache, offlineRefusal, spendRequest, stopProcess, wholeFromEnv, DEFAULT_MAX_MB, type CacheStats, type RpcAnswer, type RpcCall } from './fork-cache.ts'
import { createEmulator, type Emulation, type Emulator, type Forward, type RpcMsg } from './emulate.ts'

type JsonRpcRequest = { jsonrpc: '2.0'; id: unknown; method: string; params?: unknown[] }

const LOOPBACK = '127.0.0.1'

/** The most one upstream request through the fork proxy may take before it is asked again. */
export const UPSTREAM_TIMEOUT_MS = 30_000
/** How long the fork proxy keeps asking again, for a rate limit or for no answer alike, before anvil gets the failure (under anvil's own 45 s). */
export const RATE_LIMIT_WAIT_MS = CALL_DEADLINE_MS
/** An error text that names a rate: only that one is asked again (-32005 alone is not one: some nodes use it for a result that is too big). */
const RATE_TEXT = /\brate\b|rate.?limit|too many requests|throttl/i

export type ForkProxy = { url: string; requests: () => number; stop: () => void; /** The cache's counters (upstream calls, hits), when the cache is on. */ stats: () => CacheStats | undefined }

/** Takes the upstream's URL, host and key out of a text before it goes on (an error text, a body). */
export function scrub(text: string, upstream: string): string {
  const pieces = new Set<string>([upstream])
  try {
    const u = new URL(upstream)
    for (const p of [u.host, u.hostname, u.username, u.password, ...u.pathname.split('/'), ...[...u.searchParams.values()]]) if (p.length >= 6) pieces.add(p)
  } catch {}
  let t = text
  for (const p of [...pieces].sort((a, b) => b.length - a.length)) t = t.split(p).join('<upstream>')
  return t.replace(/https?:\/\/[^\s"')]+/gi, '<url>')
}

/**
 * The upstream call of the fork cache and of pin.ts: one POST, a batch when there are several calls. The answer of EACH call comes
 * back with the id of that call (a call asked again after a rate limit is renumbered on the way; found by its id as text, never by place), as
 * its code and its message with the upstream taken out, nothing else. `guard` runs before every request that goes out, retries
 * included. All the rounds of a call keep within one `deadline`. An upstream that gives up (an HTTP failure, a rate that outlasts the
 * wait) stops the process with its own exit code, 89: not an answer a test that expects a refusal could take for one.
 */
export function upstreamCall(upstream: string, guard?: () => void, onStop?: (line: string) => void): (calls: RpcCall[], deadline?: number) => Promise<RpcAnswer[]> {
  return async (calls, deadline = Date.now() + CALL_DEADLINE_MS) => {
    const gaveUp = (why: string): never => stopProcess(`[fork-cache] STOP: the upstream gave up: ${why}`, EXIT_UPSTREAM_GAVE_UP, onStop)
    const out: RpcAnswer[] = new Array(calls.length)
    let pending = calls.map((c, i) => ({ c, i }))
    for (let attempt = 0; pending.length; attempt++) {
      const body = pending.length === 1 ? { ...pending[0]!.c, id: 0 } : pending.map((p, j) => ({ ...p.c, id: j }))
      const res = await askUpstream(upstream, JSON.stringify(body), guard, deadline)
      if (res.status < 200 || res.status >= 300) gaveUp(`HTTP ${res.status}`)
      let json: RpcAnswer | RpcAnswer[]
      try {
        json = JSON.parse(res.text) as RpcAnswer | RpcAnswer[]
      } catch {
        return gaveUp('no JSON in the answer')
      }
      const answers = Array.isArray(json) ? json : [json]
      const again: typeof pending = []
      pending.forEach((p, j) => {
        const a = answers.find((x) => String(x.id) === String(j))
        if (a?.error && RATE_TEXT.test(a.error.message ?? '')) {
          if (Date.now() >= deadline) gaveUp('a rate limit that outlasted the wait')
          again.push(p)
        } else out[p.i] = a ? (a.error ? { jsonrpc: '2.0', id: p.c.id, error: { code: a.error.code, message: scrub(String(a.error.message ?? ''), upstream) } } : { jsonrpc: '2.0', id: p.c.id, result: a.result }) : { jsonrpc: '2.0', id: p.c.id, error: { code: -32603, message: 'no answer from the upstream' } }
      })
      pending = again
      if (pending.length) await Bun.sleep(Math.min(2_000, 250 * (attempt + 1)))
    }
    return out
  }
}

/** One POST to the upstream, asked again on a timeout or a 429 until `deadline`. The body is read inside the retry. */
async function askUpstream(upstream: string, body: string, guard?: () => void, deadline = Date.now() + CALL_DEADLINE_MS): Promise<{ status: number; text: string }> {
  for (let attempt = 0; ; attempt++) {
    guard?.()
    const left = deadline - Date.now()
    try {
      // Bounded: a request with no answer is asked again here, under anvil's own 45 s fork timeout, instead of holding the read behind it.
      const res = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(Math.max(1_000, Math.min(UPSTREAM_TIMEOUT_MS, left))) })
      // A 429 is asked again here, not handed to anvil: a keyed provider answers 429 past ~30 req/s.
      if (res.status === 429 && left > 0) {
        await Bun.sleep(Math.min(2_000, 250 * (attempt + 1)))
        continue
      }
      return { status: res.status, text: await res.text() }
    } catch {
      if (Date.now() >= deadline) return { status: 502, text: 'upstream unavailable' }
      await Bun.sleep(Math.min(2_000, 250 * (attempt + 1)))
    }
  }
}

/**
 * Loopback proxy that anvil forks from. The upstream URL is read from the environment inside this process and never leaves it: not in
 * argv, not in logs, not in an error text, not in the URL that anvil receives. `envVar` has no default: unset, it stops and names it.
 *
 * With the fork cache on (the default; FORK_CACHE=0 turns it off) `latest` is the chain's pin and every read pinned to a block is kept on
 * disk (proxy/fork-cache.ts, otto/mamoru#650). `chainId` is the chain the suite forks: compared with the upstream's, and with the
 * upstream switched off (FORK_CACHE_OFFLINE=1: the first read that is not on disk stops the process, exit 87) the only way to know it.
 * `newest: true` is for a suite whose fork clock has to be the wall clock's: it forks the head of the moment and keeps nothing.
 */
export function startForkProxy(envVar = 'RPC_URL', opts: { newest?: boolean; chainId?: number } = {}): ForkProxy {
  const offlineAsked = process.env.FORK_CACHE_OFFLINE === '1'
  const refusal = offlineRefusal(offlineAsked, opts.newest, cacheEnabled())
  if (refusal) stopProcess(`[fork-cache] STOP: ${envVar}: ${refusal}`, 87)
  const offline = offlineAsked
  const upstream = process.env[envVar]
  if (!upstream && !offline) throw new Error(`${envVar} is not set: name a node that is not one of the operators' (docs/process/rpc-providers.md)`)
  const label = process.env.FORK_CACHE_LABEL?.trim() || envVar
  const cap = wholeFromEnv('FORK_UPSTREAM_CAP') ?? DEFAULT_UPSTREAM_CAP
  const guard = () => spendRequest(cap, label)
  let count = 0
  const cache = cacheEnabled()
    ? new ForkCache({
        label,
        offline,
        newest: opts.newest,
        expectChainId: opts.chainId,
        maxMb: wholeFromEnv('FORK_CACHE_MAX_MB') ?? DEFAULT_MAX_MB,
        pinMaxDays: wholeFromEnv('FORK_PIN_MAX_DAYS') ?? DEFAULT_PIN_MAX_DAYS,
        call: upstreamCall(upstream as string, guard),
      })
    : undefined
  // Without the cache (FORK_CACHE=0) the same counters are kept: every request is a request to the upstream.
  const direct: CacheStats = { label: `${label} (direct)`, chainId: null, pin: null, received: 0, batches: 0, hits: 0, upstream: 0, stored: 0, uncacheable: 0, offlineMisses: 0, suspect: 0, passed: {}, asked: {} }
  let directChain: Promise<void> | undefined
  let flushed = false
  const flush = () => {
    if (flushed) return
    flushed = true
    if (cache) cache.flushStats()
    else
      try {
        const dir = cacheDir()
        mkdirSync(dir, { recursive: true })
        appendFileSync(join(dir, 'stats.jsonl'), `${JSON.stringify({ ...direct, at: new Date().toISOString(), pid: process.pid })}\n`)
      } catch {}
  }
  process.on('exit', flush)
  const server: Server<undefined> = Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 })
      count++
      const body = await req.text()
      if (cache) {
        let parsed: RpcCall | RpcCall[]
        try {
          parsed = JSON.parse(body) as RpcCall | RpcCall[]
        } catch {
          return new Response('bad json', { status: 400 })
        }
        const calls = Array.isArray(parsed) ? parsed : [parsed]
        if (calls.length > 1) cache.stats.batches++
        try {
          const answers = await cache.answer(calls)
          return Response.json(Array.isArray(parsed) ? answers : answers[0])
        } catch (e) {
          // One answer for each call, with its id, so a batch is never half answered.
          const message = scrub(e instanceof Error ? e.message : 'fork cache failed', upstream ?? '')
          const errors = calls.map((c) => ({ jsonrpc: '2.0', id: c.id ?? null, error: { code: -32603, message } }))
          return Response.json(Array.isArray(parsed) ? errors : errors[0])
        }
      }
      directChain ??= (async () => {
        if (!opts.chainId) return
        const r = await askUpstream(upstream as string, JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'eth_chainId', params: [] }), guard)
        const got = Number(BigInt(((JSON.parse(r.text) as { result?: string }).result ?? '0x0') as string))
        if (got !== opts.chainId) stopProcess(`[fork-cache] STOP: ${envVar}: the upstream is chain ${got} and this suite forks chain ${opts.chainId}`, 88)
      })()
      await directChain
      direct.received++
      direct.upstream++
      const res = await askUpstream(upstream as string, body, guard)
      return new Response(scrub(res.text, upstream as string), { status: res.status, headers: { 'content-type': 'application/json' } })
    },
  })
  return {
    url: `http://${LOOPBACK}:${server.port}/`,
    requests: () => count,
    stats: () => cache?.stats,
    stop: () => {
      flush()
      process.off('exit', flush)
      server.stop(true)
    },
  }
}

const LAB_ONLY_PREFIXES = ['anvil_', 'evm_', 'hardhat_']

export function isLabOnlyMethod(method: string): boolean {
  return LAB_ONLY_PREFIXES.some((p) => method.startsWith(p))
}

export type EnginePortStats = { forwarded: number; rejectedLabMethods: number; rejected: string[] }

export type EnginePort = { url: string; stats: () => EnginePortStats; stop: () => void }

export type ResponseRewrite = (method: string, result: unknown) => unknown

/**
 * The port the engine and its adapters talk to. It forwards to anvil and
 * refuses anvil_*, evm_* and hardhat_* (INV-NO-ANVIL-IN-ENGINE). `refuse`
 * removes more methods, as a provider without them would (LAB-08 b). `emulation` (otto/mamoru#273) puts a recorded
 * provider profile in front of anvil (proxy/emulate.ts); without it nothing changes.
 */
export function startEnginePort(target: string, rewrite?: ResponseRewrite, refuse: string[] = [], emulation?: Emulation): EnginePort {
  const emulator: Emulator | undefined = emulation && createEmulator(emulation)
  const stats: EnginePortStats = { forwarded: 0, rejectedLabMethods: 0, rejected: [] }
  const handleOne = async (msg: JsonRpcRequest): Promise<unknown> => {
    const lab = isLabOnlyMethod(msg.method)
    if (lab || refuse.includes(msg.method)) {
      if (lab) stats.rejectedLabMethods++
      stats.rejected.push(msg.method)
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method ${msg.method} is not available on the engine port` } }
    }
    const forward: Forward = async (m: RpcMsg) => {
      stats.forwarded++
      const res = await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(m) })
      const json = (await res.json()) as { result?: unknown }
      if (rewrite && 'result' in json) json.result = rewrite(m.method, json.result)
      return json
    }
    if (emulator) return emulator.handle(msg, forward)
    return forward(msg)
  }
  const server: Server<undefined> = Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 })
      if (emulator?.rateLimited()) return Response.json({ jsonrpc: '2.0', id: null, error: { code: 429, message: 'Too Many Requests' } }, { status: 429 })
      const payload = (await req.json()) as JsonRpcRequest | JsonRpcRequest[]
      const out = Array.isArray(payload) ? await Promise.all(payload.map(handleOne)) : await handleOne(payload)
      return Response.json(out)
    },
  })
  return { url: `http://${LOOPBACK}:${server.port}/`, stats: () => ({ ...stats, rejected: [...stats.rejected] }), stop: () => server.stop(true) }
}
