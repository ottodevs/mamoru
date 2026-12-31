// otto/mamoru#650: a disk cache and one pinned block per chain in front of the upstream of the fork suites.
//
// Anvil asks its upstream for every account, slot and code it first reads, and with a fork of the newest block the next run
// starts at another block, so nothing it learnt is good again. This layer sits in front of the upstream (see startForkProxy):
//   - `latest` is the PIN of the chain: one block, taken once from the upstream and kept in `pins.json` until somebody
//     replaces it (FORK_PIN_REFRESH=1, or FORK_PIN_TTL_HOURS for a daily one). Every run starts from the same state.
//   - A read pinned to a block number or hash (state, code, storage, block, receipts, bounded logs) is kept on disk the
//     first time it is answered, and served from there after. Never an error, never null (a block, receipt or
//     transaction that is not there yet can exist later), never a tag that moves (pending, safe, finalized).
//   - Fee reads (eth_gasPrice, eth_maxPriorityFeePerGas, eth_blobBaseFee) have no block: they are the pin's, taken the first time
//     after it, so a fork of the pin sees one fee for as long as it lives.
//   - FORK_UPSTREAM_CAP (default 100000 calls to the upstream in one process) stops the process with a line saying why.
//
// The upstream URL stays in the process: never in the cache, a log line or an error.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, fstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type RpcCall = { jsonrpc?: string; id?: unknown; method: string; params?: unknown[] }
export type RpcAnswer = { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string } }
/** Sends one request to the upstream (retries and rate limits are the caller's). Returns its answer or throws. */
export type UpstreamCall = (calls: RpcCall[]) => Promise<RpcAnswer[]>

export type Pin = { number: number; hash: string; timestamp: number; pinnedAt: number }
export type CacheStats = { label: string; chainId: number | null; pin: number | null; received: number; hits: number; upstream: number; stored: number; uncacheable: number; offlineMisses: number; /** Methods asked of the upstream and not kept, with how many times. */ passed: Record<string, number>; /** Methods asked of the upstream, with how many times. */ asked: Record<string, number> }

export const DEFAULT_UPSTREAM_CAP = 100_000
export const DEFAULT_MAX_MB = 4_096

export function cacheDir(): string {
  return process.env.FORK_CACHE_DIR?.trim() || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'mamoru-forks')
}
export function cacheEnabled(): boolean {
  return process.env.FORK_CACHE !== '0'
}

const HEX = /^0x[0-9a-fA-F]*$/
const HASH = /^0x[0-9a-fA-F]{64}$/
const toHexNum = (n: number | bigint) => `0x${n.toString(16)}`

/** Methods whose params[idx] is the block they read at. */
const BLOCK_AT: Record<string, number> = {
  eth_getBalance: 1,
  eth_getCode: 1,
  eth_getTransactionCount: 1,
  eth_getStorageAt: 2,
  eth_getProof: 2,
  eth_call: 1,
  eth_getBlockByNumber: 0,
  eth_getBlockReceipts: 0,
  eth_getBlockTransactionCountByNumber: 0,
  eth_getTransactionByBlockNumberAndIndex: 0,
}
/** Methods keyed by a hash that is itself immutable; cached when the answer is not null. */
const BY_HASH = new Set(['eth_getBlockByHash', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getBlockTransactionCountByHash', 'eth_getTransactionByBlockHashAndIndex'])
const FEE_READS = new Set(['eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_blobBaseFee'])

type Plan =
  | { kind: 'error'; code: number; message: string } // a method an upstream node has not got: said here, never asked
  | { kind: 'answer'; result: unknown } // served from the pin or a constant, no upstream
  | { kind: 'cache'; shard: string; key: string; call: RpcCall; nullOk: boolean; /** The same read as it was kept by block hash, before the number of that block was known. */ alt?: { shard: string; key: string } } // forward the rewritten call; keep the answer
  | { kind: 'pass'; call: RpcCall } // forward, keep nothing

function isLiveTag(v: unknown): boolean {
  return v === 'pending' || v === 'safe' || v === 'finalized' || v === 'earliest'
}

function lowerHex(v: unknown): unknown {
  if (typeof v === 'string' && HEX.test(v)) return v.toLowerCase()
  if (Array.isArray(v)) return v.map(lowerHex)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, lowerHex(x)]))
  return v
}

export type ForkCacheOptions = {
  /** Where the answers live; default ~/.cache/mamoru-forks. */
  dir?: string
  /** Name of the environment variable the upstream came from: only a hint for the chain when the upstream is switched off. */
  hint: string
  /** The suite's name for the stats line. */
  label?: string
  call: UpstreamCall
  /** Upstream switched off (FORK_CACHE_OFFLINE=1): a miss is an error, never a request. */
  offline?: boolean
  cap?: number
  maxMb?: number
  pinTtlHours?: number
  pinRefresh?: boolean
  /** The suite needs the newest block (its fork clock must be the wall clock's): `latest` is the head of this run, the pin file is not read or written and nothing goes to the disk. */
  newest?: boolean
  /** The pin is the block that old at the time it is taken (default 0). */
  pinBackSeconds?: number
  onStop?: (message: string) => void
}

type Shard = { path: string; map: Map<string, string>; offset: number }

export class ForkCache {
  private readonly dir: string
  private chain: Promise<{ chainId: number; pin: Pin }> | undefined
  private chainDir = ''
  private pinNumber = 0
  /** Blocks whose number is known by their hash (the pin, and every block this process was given): a read by hash is asked by number, which a provider with a short memory of hashes still serves, and which is the key on disk. */
  private byHash = new Map<string, number>()
  private shards = new Map<string, Shard>()
  private inflight = new Map<string, Promise<RpcAnswer>>()
  private bytes = 0
  private full = false
  private stopped = false
  readonly stats: CacheStats

  constructor(private readonly o: ForkCacheOptions) {
    this.dir = o.dir ?? cacheDir()
    this.stats = { label: o.label ?? o.hint, chainId: null, pin: null, received: 0, hits: 0, upstream: 0, stored: 0, uncacheable: 0, offlineMisses: 0, passed: {}, asked: {} }
  }

  // ---- chain and pin -------------------------------------------------------------------------------------------------

  private async upstream1(method: string, params: unknown[] = []): Promise<unknown> {
    const [a] = await this.send([{ jsonrpc: '2.0', id: 1, method, params }])
    if (!a || a.error || a.result === undefined || a.result === null) throw new Error(`fork cache: the upstream did not answer ${method}${a?.error ? `: ${a.error.message}` : ''}`)
    return a.result
  }

  private ready(): Promise<{ chainId: number; pin: Pin }> {
    this.chain ??= this.resolveChain().catch((e) => {
      this.chain = undefined
      throw e
    })
    return this.chain
  }

  private async resolveChain(): Promise<{ chainId: number; pin: Pin }> {
    mkdirSync(this.dir, { recursive: true })
    const hintsPath = join(this.dir, 'chains.json')
    const hints = readJson<Record<string, number>>(hintsPath) ?? {}
    let chainId: number
    if (this.o.offline) {
      chainId = hints[this.o.hint] ?? 0
      if (!chainId) throw new Error(`fork cache: offline, and no chain is known for ${this.o.hint} (run it once with an upstream)`)
    } else {
      chainId = Number(BigInt((await this.upstream1('eth_chainId')) as string))
      if (hints[this.o.hint] !== chainId) writeAtomic(hintsPath, JSON.stringify({ ...(readJson<Record<string, number>>(hintsPath) ?? {}), [this.o.hint]: chainId }, null, 1))
    }
    this.chainDir = join(this.dir, String(chainId))
    if (this.o.newest) {
      if (this.o.offline) throw new Error('fork cache: this suite needs the newest block, so it cannot run with the upstream switched off')
      const head = (await this.upstream1('eth_getBlockByNumber', ['latest', false])) as { number: string; hash: string; timestamp: string }
      const pin: Pin = { number: Number(head.number), hash: head.hash, timestamp: Number(head.timestamp), pinnedAt: Date.now() }
      this.pinNumber = pin.number
      this.byHash.set(pin.hash.toLowerCase(), pin.number)
      this.stats.chainId = chainId
      this.stats.pin = pin.number
      return { chainId, pin }
    }
    mkdirSync(join(this.chainDir, 'blocks'), { recursive: true })
    this.bytes = dirBytes(this.chainDir)
    const pinsPath = join(this.dir, 'pins.json')
    const read = () => readJson<Record<string, Pin>>(pinsPath) ?? {}
    let pin = read()[String(chainId)]
    const ttl = (this.o.pinTtlHours ?? 0) * 3_600_000
    const expired = pin && ttl > 0 && Date.now() - pin.pinnedAt > ttl
    if (!pin || this.o.pinRefresh || expired) {
      if (this.o.offline) {
        if (!pin) throw new Error(`fork cache: offline, and chain ${chainId} has no pin`)
      } else if (!pin || this.o.pinRefresh || expired) {
        // Two processes may start together: the one that gets the lock takes the pin, the others read it.
        const lock = join(this.dir, `pin-${chainId}.lock`)
        let held = false
        try {
          closeSync(openSync(lock, 'wx'))
          held = true
        } catch {
          for (let i = 0; i < 100 && !held; i++) {
            await Bun.sleep(200)
            const again = read()[String(chainId)]
            if (again && again.pinnedAt !== pin?.pinnedAt) {
              pin = again
              break
            }
            if (!existsSync(lock)) break
          }
          if (existsSync(lock) && statSync(lock).mtimeMs < Date.now() - 60_000) rmSync(lock, { force: true })
        }
        if (held) {
          try {
            const head = (await this.upstream1('eth_getBlockByNumber', ['latest', false])) as { number: string; hash: string; timestamp: string }
            let b = head
            const back = this.o.pinBackSeconds ?? 0
            if (back > 0) {
              const n = Number(head.number)
              for (let step = 100; step < n; step *= 2) {
                b = (await this.upstream1('eth_getBlockByNumber', [toHexNum(n - step), false])) as typeof head
                if (Number(head.timestamp) - Number(b.timestamp) >= back) break
              }
            }
            pin = { number: Number(b.number), hash: b.hash, timestamp: Number(b.timestamp), pinnedAt: Date.now() }
            writeAtomic(pinsPath, JSON.stringify({ ...read(), [String(chainId)]: pin }, null, 1))
          } finally {
            rmSync(lock, { force: true })
          }
        }
        pin ??= read()[String(chainId)]
      }
    }
    if (!pin) throw new Error(`fork cache: no pin for chain ${chainId}`)
    this.pinNumber = pin.number
    this.byHash.set(pin.hash.toLowerCase(), pin.number)
    this.stats.chainId = chainId
    this.stats.pin = pin.number
    return { chainId, pin }
  }

  // ---- upstream with the cap ----------------------------------------------------------------------------------------

  private async send(calls: RpcCall[]): Promise<RpcAnswer[]> {
    if (this.o.offline) throw new Error('fork cache: offline')
    const cap = this.o.cap ?? DEFAULT_UPSTREAM_CAP
    if (cap > 0 && this.stats.upstream + calls.length > cap) this.stop(`FORK_UPSTREAM_CAP of ${cap} calls to the upstream reached (${this.stats.label}, chain ${this.stats.chainId ?? '?'}, ${this.stats.hits} served from the cache); raise FORK_UPSTREAM_CAP or look at what asks so much`)
    this.stats.upstream += calls.length
    for (const c of calls) this.stats.asked[c.method] = (this.stats.asked[c.method] ?? 0) + 1
    return this.o.call(calls)
  }

  private stop(why: string): never {
    if (!this.stopped) {
      this.stopped = true
      const line = `[fork-cache] STOP: ${why}`
      this.o.onStop ? this.o.onStop(line) : (console.error(line), this.flushStats(), process.exit(86))
    }
    throw new Error(`fork cache stopped: ${why}`)
  }

  private note(method: string): void {
    this.stats.uncacheable++
    this.stats.passed[method] = (this.stats.passed[method] ?? 0) + 1
  }

  flushStats(): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(join(this.dir, 'stats.jsonl'), `${JSON.stringify({ ...this.stats, at: new Date().toISOString(), pid: process.pid })}\n`)
    } catch {}
  }

  // ---- shards on disk ------------------------------------------------------------------------------------------------

  private shard(name: string): Shard {
    let s = this.shards.get(name)
    if (!s) {
      s = { path: join(this.chainDir, 'blocks', `${name}.jsonl`), map: new Map(), offset: 0 }
      this.shards.set(name, s)
    }
    if (!this.o.newest) this.catchUp(s)
    return s
  }

  /** Reads the whole lines another process (or an earlier run) appended since this shard was last read. */
  private catchUp(s: Shard): void {
    let fd: number
    try {
      fd = openSync(s.path, 'r')
    } catch {
      return
    }
    try {
      const size = fstatSync(fd).size
      if (size <= s.offset) return
      const buf = Buffer.alloc(size - s.offset)
      let got = 0
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, s.offset + got)
        if (n <= 0) break
        got += n
      }
      const text = buf.subarray(0, got).toString('utf8')
      const end = text.lastIndexOf('\n')
      if (end < 0) return
      for (const line of text.slice(0, end).split('\n')) {
        const t = line.indexOf('\t')
        if (t > 0) s.map.set(line.slice(0, t), line.slice(t + 1))
      }
      s.offset += Buffer.byteLength(text.slice(0, end + 1))
    } finally {
      closeSync(fd)
    }
  }

  private learn(method: string, result: unknown): void {
    if (method !== 'eth_getBlockByNumber' && method !== 'eth_getBlockByHash') return
    const b = result as { hash?: unknown; number?: unknown } | null
    if (b && typeof b.hash === 'string' && typeof b.number === 'string' && HASH.test(b.hash) && HEX.test(b.number)) this.byHash.set(b.hash.toLowerCase(), Number(b.number))
  }

  private put(shardName: string, key: string, resultJson: string): void {
    if (this.full) return
    if (this.o.newest) {
      this.shard(shardName).map.set(key, resultJson)
      this.stats.stored++
      return
    }
    const max = (this.o.maxMb ?? DEFAULT_MAX_MB) * 1_048_576
    const line = `${key}\t${resultJson}\n`
    if (this.bytes + line.length > max) {
      this.evict(max)
      if (this.bytes + line.length > max) {
        this.full = true
        console.error(`[fork-cache] the cache is at its limit of ${this.o.maxMb ?? DEFAULT_MAX_MB} MB: nothing more is kept (FORK_CACHE_MAX_MB)`)
        return
      }
    }
    const s = this.shard(shardName)
    // One write of one whole line with O_APPEND: another process never sees half of it; a torn tail (a crash) is skipped
    // because a line only counts when it ends in a newline.
    appendFileSync(s.path, line)
    s.map.set(key, resultJson)
    this.bytes += line.length
    this.stats.stored++
  }

  /** Over the limit: remove the shards of blocks that no pin names, the oldest first. Pinned blocks of every chain stay. */
  private evict(max: number): void {
    const pins = Object.values(readJson<Record<string, Pin>>(join(this.dir, 'pins.json')) ?? {}).map((p) => String(p.number))
    const dir = join(this.chainDir, 'blocks')
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl') && !pins.includes(f.replace(/\..*$/, '')) && f !== 'static.jsonl')
      .map((f) => ({ f, st: statSync(join(dir, f)) }))
      .sort((a, b) => a.st.mtimeMs - b.st.mtimeMs)
    for (const { f, st } of files) {
      if (this.bytes <= max * 0.9) break
      rmSync(join(dir, f), { force: true })
      this.shards.delete(f.replace(/\.jsonl$/, ''))
      this.bytes -= st.size
    }
  }

  // ---- what a request is -----------------------------------------------------------------------------------------------

  private plan(call: RpcCall): Plan {
    const { method } = call
    const params = (call.params ?? []) as unknown[]
    const pass: Plan = { kind: 'pass', call }
    const pinHex = toHexNum(this.pinNumber)
    const key = (m: string, p: unknown[]) => JSON.stringify([m, lowerHex(p)])
    // Anvil tries these first and falls back to eth_getBalance, eth_getCode and eth_getTransactionCount when they fail. A
    // node of a provider has none of them, so asking only costs a request that always fails (it is a third of a run's calls).
    if (/^(anvil|evm|hardhat|debug)_/.test(method) || method === 'eth_getAccountInfo' || method === 'eth_getBlockAccessList') return { kind: 'error', code: -32601, message: `the method ${method} does not exist/is not available` }
    if (method === 'eth_blockNumber') return { kind: 'answer', result: pinHex }
    if (method === 'eth_chainId') return { kind: 'cache', shard: 'static', key: key(method, []), call, nullOk: false }
    if (method === 'net_version') return { kind: 'cache', shard: 'static', key: key(method, []), call, nullOk: false }
    if (FEE_READS.has(method)) return { kind: 'cache', shard: `pin-${this.pinNumber}`, key: key(method, []), call, nullOk: false }
    if (BY_HASH.has(method)) {
      if (!HASH.test(String(params[0]))) return pass
      return { kind: 'cache', shard: 'static', key: key(method, params), call, nullOk: false }
    }
    if (method === 'eth_feeHistory') {
      const newest = params[1]
      const n = newest === 'latest' ? this.pinNumber : typeof newest === 'string' && HEX.test(newest) ? Number(newest) : -1
      if (n < 0 || n > this.pinNumber) return pass
      const p = [params[0], toHexNum(n), ...params.slice(2)]
      return { kind: 'cache', shard: String(n), key: key(method, p), call: { ...call, params: p }, nullOk: false }
    }
    if (method === 'eth_getLogs') {
      const f = { ...((params[0] ?? {}) as Record<string, unknown>) }
      if (typeof f.blockHash === 'string' && HASH.test(f.blockHash)) return { kind: 'cache', shard: 'static', key: key(method, [f]), call, nullOk: true }
      const norm = (v: unknown, dflt: number) => (v === undefined || v === 'latest' ? dflt : typeof v === 'string' && HEX.test(v) ? Number(v) : -1)
      const from = norm(f.fromBlock, this.pinNumber)
      const to = norm(f.toBlock, this.pinNumber)
      if (from < 0 || to < 0 || from > to || to > this.pinNumber) return pass // unbounded, a live tag or past the pin
      f.fromBlock = toHexNum(from)
      f.toBlock = toHexNum(to)
      return { kind: 'cache', shard: String(to), key: key(method, [f]), call: { ...call, params: [f, ...params.slice(1)] }, nullOk: true }
    }
    const at = BLOCK_AT[method]
    if (at !== undefined) {
      let b = params[at]
      if (b === undefined && method !== 'eth_getBlockByNumber') b = 'latest'
      if (b === 'latest') b = pinHex
      let shard: string | undefined
      let norm: unknown = b
      let alt: { shard: string; key: string } | undefined
      if (typeof b === 'string' && HEX.test(b) && b.length <= 18) {
        norm = toHexNum(BigInt(b))
        shard = String(Number(b))
      } else if (b && typeof b === 'object') {
        const o = b as { blockNumber?: string; blockHash?: string }
        const known = o.blockHash && HASH.test(o.blockHash) ? this.byHash.get(o.blockHash.toLowerCase()) : undefined
        if (known !== undefined) {
          const byHash = [...params]
          while (byHash.length <= at) byHash.push(undefined)
          alt = { shard: 'static', key: key(method, byHash) }
          norm = toHexNum(known)
          shard = String(known)
        } else if (o.blockHash && HASH.test(o.blockHash)) shard = 'static'
        else if (typeof o.blockNumber === 'string' && HEX.test(o.blockNumber)) {
          norm = { blockNumber: toHexNum(BigInt(o.blockNumber)) }
          shard = String(Number(o.blockNumber))
        }
      } else if (typeof b === 'string' && HASH.test(b) && method !== 'eth_getBlockByNumber') shard = 'static'
      if (shard === undefined || isLiveTag(b)) return pass
      const p = [...params]
      while (p.length <= at) p.push(undefined)
      p[at] = norm
      // A block above the pin is not served from the disk: it may be one that does not exist yet.
      if (/^\d+$/.test(shard) && Number(shard) > this.pinNumber) return pass
      return { kind: 'cache', shard, key: key(method, p), call: { ...call, params: p }, nullOk: false, ...(alt ? { alt } : {}) }
    }
    return pass
  }

  // ---- the entry point -----------------------------------------------------------------------------------------------

  /** Answers a batch: what the disk has is served, the rest goes to the upstream in one request. */
  async answer(calls: RpcCall[]): Promise<RpcAnswer[]> {
    await this.ready()
    const out: (RpcAnswer | undefined)[] = new Array(calls.length)
    const todo: { i: number; plan: Plan }[] = []
    for (let i = 0; i < calls.length; i++) {
      this.stats.received++
      const c = calls[i]!
      const plan = this.plan(c)
      if (plan.kind === 'error') {
        out[i] = { jsonrpc: '2.0', id: c.id, error: { code: plan.code, message: plan.message } }
        this.stats.hits++
      } else if (plan.kind === 'answer') {
        out[i] = { jsonrpc: '2.0', id: c.id, result: plan.result }
        this.stats.hits++
      } else if (plan.kind === 'cache') {
        const sh = this.shard(plan.shard)
        const hit = sh.map.get(plan.key) ?? (plan.alt ? this.shard(plan.alt.shard).map.get(plan.alt.key) : undefined)
        if (hit !== undefined) {
          out[i] = { jsonrpc: '2.0', id: c.id, result: JSON.parse(hit) }
          this.learn(c.method, out[i]!.result)
          this.stats.hits++
        } else {
          if (process.env.FORK_CACHE_DEBUG) console.error(`[fork-cache] miss ${c.method} ${JSON.stringify(plan.call.params ?? []).slice(0, 120)} (${sh.path.replace(this.dir, '~')}: ${sh.map.size} kept)`)
          todo.push({ i, plan })
        }
      } else todo.push({ i, plan })
    }
    // A request already on its way for the same key is waited for, not asked twice.
    const wait: Promise<void>[] = []
    const fresh: { i: number; plan: Plan }[] = []
    for (const t of todo) {
      const k = t.plan.kind === 'cache' ? `${t.plan.shard}|${t.plan.key}` : undefined
      const other = k ? this.inflight.get(k) : undefined
      if (other) {
        wait.push(other.then((a) => void (out[t.i] = { ...a, id: calls[t.i]!.id })))
        this.stats.hits++
      } else fresh.push(t)
    }
    if (fresh.length) {
      if (this.o.offline) {
        for (const t of fresh) {
          this.stats.offlineMisses++
          if (this.stats.offlineMisses <= 20 || process.env.FORK_CACHE_DEBUG) console.error(`[fork-cache] offline miss: ${t.plan.kind === 'pass' ? t.plan.call.method : (t.plan as { call: RpcCall }).call.method} ${JSON.stringify((t.plan as { call: RpcCall }).call.params ?? []).slice(0, 160)}`)
          out[t.i] = { jsonrpc: '2.0', id: calls[t.i]!.id, error: { code: -32000, message: `fork cache: not on disk and the upstream is switched off (${(t.plan as { call: RpcCall }).call.method})` } }
        }
      } else {
        const resolvers = new Map<number, (a: RpcAnswer) => void>()
        fresh.forEach((t) => {
          if (t.plan.kind !== 'cache') return
          this.inflight.set(`${t.plan.shard}|${t.plan.key}`, new Promise<RpcAnswer>((res) => resolvers.set(t.i, res)))
        })
        let answers: RpcAnswer[] = []
        let failure: unknown
        try {
          answers = await this.send(fresh.map((t, j) => ({ jsonrpc: '2.0', id: j, method: (t.plan as { call: RpcCall }).call.method, params: (t.plan as { call: RpcCall }).call.params })))
        } catch (e) {
          failure = e
        }
        fresh.forEach((t, j) => {
          const a = answers.find((x) => x.id === j) ?? answers[j]
          const id = calls[t.i]!.id
          const res: RpcAnswer = failure || !a ? { jsonrpc: '2.0', id, error: { code: -32603, message: 'fork cache: the upstream is unavailable' } } : { ...a, id }
          out[t.i] = res
          if (t.plan.kind === 'cache') {
            const ok = !res.error && res.result !== undefined && (res.result !== null || t.plan.nullOk)
            if (ok) {
              this.learn(calls[t.i]!.method, res.result)
              try {
                this.put(t.plan.shard, t.plan.key, JSON.stringify(res.result))
              } catch (e) {
                console.error(`[fork-cache] could not keep an answer: ${e instanceof Error ? e.message : e}`)
              }
            } else this.note(t.plan.call.method)
            const done = resolvers.get(t.i)
            this.inflight.delete(`${t.plan.shard}|${t.plan.key}`)
            done?.(res)
          } else this.note(calls[t.i]!.method)
        })
      }
    }
    await Promise.all(wait)
    return out as RpcAnswer[]
  }
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return undefined
  }
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

function dirBytes(dir: string): number {
  let n = 0
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? dirBytes(join(dir, e.name)) : statSync(join(dir, e.name)).size
  } catch {}
  return n
}
