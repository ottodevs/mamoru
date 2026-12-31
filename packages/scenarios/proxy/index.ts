import type { Server } from 'bun'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ForkCache, cacheDir, cacheEnabled, DEFAULT_UPSTREAM_CAP, type CacheStats, type RpcAnswer, type RpcCall } from './fork-cache.ts'
import { createEmulator, type Emulation, type Emulator, type Forward, type RpcMsg } from './emulate.ts'

type JsonRpcRequest = { jsonrpc: '2.0'; id: unknown; method: string; params?: unknown[] }

const LOOPBACK = '127.0.0.1'

/** The most one upstream request through the fork proxy may take before it is asked again. */
export const UPSTREAM_TIMEOUT_MS = 30_000
/** How long the fork proxy keeps asking again after an upstream 429 before anvil gets it. */
export const RATE_LIMIT_WAIT_MS = 40_000

export type ForkProxy = { url: string; requests: () => number; stop: () => void; /** The cache's counters (upstream calls, hits), when the cache is on. */ stats: () => CacheStats | undefined }

/** The upstream call of the fork cache and of the pin command: one POST, a batch when there are several calls, rate limits asked again. */
export function upstreamCall(upstream: string): (calls: RpcCall[]) => Promise<RpcAnswer[]> {
  return async (calls) => {
    const started = Date.now()
    const out: RpcAnswer[] = new Array(calls.length)
    let pending = calls.map((c, i) => ({ c, i }))
    for (let attempt = 0; pending.length; attempt++) {
      const body = pending.length === 1 ? { ...pending[0]!.c, id: 0 } : pending.map((p, j) => ({ ...p.c, id: j }))
      const res = await askUpstream(upstream, JSON.stringify(body))
      if (!res.ok) throw new Error(`upstream HTTP ${res.status}`)
      const json = (await res.json()) as RpcAnswer | RpcAnswer[]
      const answers = Array.isArray(json) ? json : [json]
      const again: typeof pending = []
      pending.forEach((p, j) => {
        const a = answers.find((x) => x.id === j) ?? answers[j]
        // A node that says "rate limit" in a JSON-RPC error (HTTP 200) is asked again here, as a 429 is, not handed to anvil.
        if (a?.error && (a.error.code === -32005 || /rate limit|too many requests/i.test(a.error.message ?? '')) && Date.now() - started < RATE_LIMIT_WAIT_MS) again.push(p)
        else out[p.i] = a ?? { jsonrpc: '2.0', id: p.c.id, error: { code: -32603, message: 'no answer from the upstream' } }
      })
      pending = again
      if (pending.length) await Bun.sleep(Math.min(2_000, 250 * (attempt + 1)))
    }
    return out
  }
}

/** One POST to the upstream, asked again on a timeout or a 429 as before. `body` is one request or a batch. */
async function askUpstream(upstream: string, body: string): Promise<Response> {
  const started = Date.now()
  for (let attempt = 0; ; attempt++) {
    try {
      // Bounded: an upstream request with no answer is asked again here, under anvil's own 45 s fork timeout,
      // instead of holding the fork read behind it until anvil gives up.
      const res = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) })
      // A 429 is asked again here for up to RATE_LIMIT_WAIT_MS rather than handed to anvil after a few tries: a keyed
      // provider answers 429 past ~30 req/s, and a refused fork read reaching anvil is the suspected trigger of the
      // mid-run stalls seen with anvil 1.7.1 on 4 Nov (not proven). Still under anvil's 45 s fork timeout.
      if (res.status === 429 && Date.now() - started < RATE_LIMIT_WAIT_MS) {
        await Bun.sleep(Math.min(2_000, 250 * (attempt + 1)))
        continue
      }
      return res
    } catch {
      if (attempt >= 5) return new Response('upstream unavailable', { status: 502 })
      await Bun.sleep(250 * (attempt + 1))
    }
  }
}

/**
 * Loopback proxy that anvil forks from. The upstream URL is read from the
 * environment inside this process and never leaves it: not in argv, not in
 * logs, not in the URL that anvil receives.
 *
 * With the fork cache on (the default; FORK_CACHE=0 turns it off) `latest` is one pinned block per chain and every read
 * pinned to a block is kept on disk (proxy/fork-cache.ts, otto/mamoru#650). FORK_CACHE_OFFLINE=1 never asks the upstream:
 * a read that is not on disk is an error that names it, and `envVar` need not be set.
 *
 * `newest: true` is for a suite whose fork clock has to be the wall clock's (it signs deadlines against it, reads a price that
 * must be minutes old): it forks the head of the moment, as before, and the cache keeps nothing of it. It needs the upstream.
 */
export function startForkProxy(envVar = 'RPC_URL', opts: { newest?: boolean } = {}): ForkProxy {
  const offline = process.env.FORK_CACHE_OFFLINE === '1' && cacheEnabled() && !opts.newest
  const upstream = process.env[envVar]
  if (!upstream && !offline) throw new Error(`${envVar} is not set`)
  let count = 0
  const cache = cacheEnabled()
    ? new ForkCache({
        hint: envVar,
        label: process.env.FORK_CACHE_LABEL?.trim() || envVar,
        offline,
        cap: process.env.FORK_UPSTREAM_CAP === undefined ? DEFAULT_UPSTREAM_CAP : Number(process.env.FORK_UPSTREAM_CAP),
        maxMb: process.env.FORK_CACHE_MAX_MB ? Number(process.env.FORK_CACHE_MAX_MB) : undefined,
        pinTtlHours: process.env.FORK_PIN_TTL_HOURS ? Number(process.env.FORK_PIN_TTL_HOURS) : undefined,
        newest: opts.newest,
        pinBackSeconds: process.env.FORK_PIN_BACK_SECONDS ? Number(process.env.FORK_PIN_BACK_SECONDS) : undefined,
        call: upstreamCall(upstream as string),
      })
    : undefined
  // Without the cache (FORK_CACHE=0) the same counters are kept, so a run through the old direct proxy can be compared with one
  // through the cache: every request is a request to the upstream.
  const direct: CacheStats = { label: `${process.env.FORK_CACHE_LABEL?.trim() || envVar} (direct)`, chainId: null, pin: null, received: 0, hits: 0, upstream: 0, stored: 0, uncacheable: 0, offlineMisses: 0, passed: {}, asked: {} }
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
  process.once('exit', flush)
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
        try {
          const answers = await cache.answer(calls)
          return Response.json(Array.isArray(parsed) ? answers : answers[0])
        } catch (e) {
          return Response.json({ jsonrpc: '2.0', id: calls[0]?.id ?? null, error: { code: -32603, message: e instanceof Error ? e.message : 'fork cache failed' } })
        }
      }
      direct.received++
      direct.upstream++
      const res = await askUpstream(upstream as string, body)
      return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } })
    },
  })
  return { url: `http://${LOOPBACK}:${server.port}/`, requests: () => count, stats: () => cache?.stats, stop: () => (flush(), server.stop(true)) }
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
