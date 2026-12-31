import type { Server } from 'bun'
import { CALL_DEADLINE_MS, DEFAULT_MAX_MB, DEFAULT_PIN_MAX_DAYS, DEFAULT_UPSTREAM_CAP, EXIT_UPSTREAM_GAVE_UP, ForkCache, offlineRefusal, spendRequest, stopProcess, validBlock, wholeFromEnv, type CacheStats, type RpcAnswer, type RpcCall, type UpstreamCall } from './fork-cache.ts'
import { createEmulator, type Emulation, type Emulator, type Forward, type RpcMsg } from './emulate.ts'

type JsonRpcRequest = { jsonrpc: '2.0'; id: unknown; method: string; params?: unknown[] }

const LOOPBACK = '127.0.0.1'

/** The most one upstream request through the fork proxy may take before it is asked again. */
export const UPSTREAM_TIMEOUT_MS = 30_000
/** An error that names a rate (code 429, as a number or as text, or its text), not a revert: asked again until the deadline. -32005 alone is not one: some nodes use it for a result that is too big. */
const isRate = (e: { code?: unknown; message?: unknown }) => {
  const text = String(e.message ?? '')
  return !/revert/i.test(text) && (String(e.code) === '429' || /\brate\b|rate.?limit|too many requests|throttl/i.test(text))
}

/** The forms of the reads that cannot fail for a good reason: `0x` alone is no slot, no balance and no nonce (a node that lacks the state says it). */
const QTY = /^0x[0-9a-fA-F]+$/
const MUST_ANSWER: Record<string, (r: unknown) => boolean> = {
  eth_getStorageAt: (r) => typeof r === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(r),
  eth_getCode: (r) => typeof r === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(r), // `0x` is code of nothing (a SUSPECT one is looked at by the cache)
  eth_getBalance: (r) => typeof r === 'string' && QTY.test(r),
  eth_getTransactionCount: (r) => typeof r === 'string' && QTY.test(r),
  eth_getProof: (r) => {
    const x = r as { address?: unknown; balance?: unknown; nonce?: unknown; storageHash?: unknown; storageProof?: unknown } | null
    return !!x && typeof x === 'object' && typeof x.address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x.address) && typeof x.balance === 'string' && QTY.test(x.balance) && typeof x.nonce === 'string' && QTY.test(x.nonce) && typeof x.storageHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(x.storageHash) && Array.isArray(x.storageProof)
  },
  eth_getBlockByNumber: (r) => validBlock(r),
  eth_getBlockByHash: (r) => validBlock(r),
}

/**
 * Is `a` the answer to `call`? It carries an id, and a result or an error that is an object with a code or a message. For the reads above:
 * no error, a result of the right form, a block that is the one asked for, and a null block only where `nullOk` says a block may be missing
 * (above the pin, a hash this run does not know).
 */
function isAnswer(call: RpcCall, a: RpcAnswer, nullOk: (c: RpcCall) => boolean): boolean {
  if (a.error !== undefined) {
    const e = a.error as unknown as { code?: unknown; message?: unknown } | null
    if (!e || typeof e !== 'object' || (typeof e.code !== 'number' && typeof e.code !== 'string' && typeof e.message !== 'string') || isRate(e)) return false
  } else if (a.result === undefined) return false
  const must = MUST_ANSWER[call.method]
  if (!must) return true
  if (a.error) return false
  if (a.result === null) return (call.method === 'eth_getBlockByNumber' || call.method === 'eth_getBlockByHash') && nullOk(call)
  if (!must(a.result)) return false
  const b = a.result as { number?: string; hash?: string }
  const asked = call.params?.[0]
  if (call.method === 'eth_getBlockByNumber' && typeof asked === 'string' && /^0x[0-9a-fA-F]+$/.test(asked) && Number(b.number) !== Number(asked)) return false
  if (call.method === 'eth_getBlockByHash' && String(b.hash).toLowerCase() !== String(asked).toLowerCase()) return false
  return true
}

export type ForkProxy = { url: string; requests: () => number; stop: () => void; /** The cache's counters (upstream calls, hits). */ stats: () => CacheStats }

/** Takes the upstream's URL, host and key out of a text before it goes on (an error text). */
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
 * The upstream call of the fork cache and of pin.ts: one POST, a batch when there are several calls. An answer is a JSON object that
 * carries the id of its call (as text) and a result or an error; for a state or block read (MUST_ANSWER) no error, a result of the right
 * form, and a block that is the one asked for. The answer of EACH call comes back with the id of that call, as its result or as its code and
 * its message with the upstream taken out, nothing else. Anything else (`id: null` from a gateway that limits before it reads the body, a
 * batch with one missing or two replies of one id, a body that is not an object, a rate error, "missing trie node") is not an answer: the
 * call is asked again until `deadline`, then the upstream has given up and the process stops with exit 89.
 * `guard` runs before every request that goes out, retries included.
 */
export function upstreamCall(upstream: string, guard?: () => void, onStop?: (line: string) => void): UpstreamCall {
  return async (calls, deadline = Date.now() + CALL_DEADLINE_MS, nullOk = () => false) => {
    let methods = ''
    const gaveUp = (why: string): never => stopProcess(`[fork-cache] STOP: the upstream gave up on ${methods}: ${why}`, EXIT_UPSTREAM_GAVE_UP, onStop)
    const out: RpcAnswer[] = new Array(calls.length)
    let pending = calls.map((c, i) => ({ c, i }))
    for (let attempt = 0; pending.length; attempt++) {
      methods = [...new Set(pending.map((p) => p.c.method))].join(', ')
      const body = pending.length === 1 ? { ...pending[0]!.c, id: 0 } : pending.map((p, j) => ({ ...p.c, id: j }))
      const res = await askUpstream(upstream, JSON.stringify(body), guard, deadline)
      if (res.status < 200 || res.status >= 300) gaveUp(`HTTP ${res.status}`)
      let json: unknown
      try {
        json = JSON.parse(res.text)
      } catch {}
      let answers = (Array.isArray(json) ? json : [json]).filter((x): x is RpcAnswer => !!x && typeof x === 'object' && x.id !== null && x.id !== undefined)
      if (new Set(answers.map((x) => String(x.id))).size !== answers.length) answers = [] // two replies of one id: that body is no answer
      const again: typeof pending = []
      pending.forEach((p, j) => {
        const a = answers.find((x) => String(x.id) === String(j))
        if (!a || !isAnswer(p.c, a, nullOk)) again.push(p)
        else out[p.i] = a.error ? { jsonrpc: '2.0', id: p.c.id, error: { code: Number.isFinite(Number(a.error.code)) ? Number(a.error.code) : -32603, message: scrub(String(a.error.message ?? ''), upstream) } } : { jsonrpc: '2.0', id: p.c.id, result: a.result }
      })
      pending = again
      if (pending.length) {
        if (Date.now() >= deadline) gaveUp('no usable answer before the deadline')
        await Bun.sleep(Math.min(2_000, 250 * (attempt + 1)))
      }
    }
    return out
  }
}

/** One POST to the upstream, asked again on a timeout or a 429 until `deadline`. The body is read inside the retry. */
async function askUpstream(upstream: string, body: string, guard?: () => void, deadline = Date.now() + CALL_DEADLINE_MS): Promise<{ status: number; text: string }> {
  for (let attempt = 0; ; attempt++) {
    const left = deadline - Date.now()
    if (left <= 0) return { status: 502, text: 'upstream unavailable' } // no fetch starts after the deadline
    guard?.()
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
 * `latest` is the chain's pin and every read pinned to a block is kept on disk (proxy/fork-cache.ts, otto/mamoru#650). `chainId` is the
 * chain the suite forks: compared with the upstream's (a different one stops the run, exit 88), and with the upstream switched off
 * (FORK_CACHE_OFFLINE=1: the first read that is not on disk stops the process, exit 87) the only way to know it.
 * `newest: true` is for a suite whose fork clock has to be the wall clock's: it forks the head of the moment and keeps nothing.
 */
export function startForkProxy(envVar = 'RPC_URL', opts: { newest?: boolean; chainId?: number } = {}): ForkProxy {
  if (process.env.FORK_CACHE !== undefined) stopProcess('[fork-cache] STOP: FORK_CACHE is gone (it delegated to a proxy with no cache): unset it; a suite that needs the head of the moment says `newest`', 87)
  const asked = process.env.FORK_CACHE_OFFLINE
  if (asked !== undefined && asked !== '' && asked !== '1') stopProcess(`[fork-cache] STOP: FORK_CACHE_OFFLINE takes 1 or nothing`, 87)
  const offline = asked === '1'
  const refusal = offlineRefusal(offline, opts.newest)
  if (refusal) stopProcess(`[fork-cache] STOP: ${envVar}: ${refusal}`, 87)
  const upstream = process.env[envVar]
  if (!upstream && !offline) throw new Error(`${envVar} is not set: name a node that is not one of the operators' (docs/process/rpc-providers.md)`)
  const label = process.env.FORK_CACHE_LABEL?.trim() || envVar
  const cap = wholeFromEnv('FORK_UPSTREAM_CAP') ?? DEFAULT_UPSTREAM_CAP
  let count = 0
  const cache = new ForkCache({
    label,
    offline,
    newest: opts.newest,
    expectChainId: opts.chainId,
    maxMb: wholeFromEnv('FORK_CACHE_MAX_MB') ?? DEFAULT_MAX_MB,
    pinMaxDays: wholeFromEnv('FORK_PIN_MAX_DAYS') ?? DEFAULT_PIN_MAX_DAYS,
    call: upstreamCall(upstream as string, () => spendRequest(cap, label)),
  })
  const flush = () => cache.flushStats()
  process.on('exit', flush)
  const server: Server<undefined> = Bun.serve({
    hostname: LOOPBACK,
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response('method not allowed', { status: 405 })
      count++
      let parsed: RpcCall | RpcCall[]
      try {
        parsed = JSON.parse(await req.text()) as RpcCall | RpcCall[]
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
    },
  })
  return {
    url: `http://${LOOPBACK}:${server.port}/`,
    requests: () => count,
    stats: () => cache.stats,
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
