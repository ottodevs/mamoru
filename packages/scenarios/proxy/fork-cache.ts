// otto/mamoru#650: a disk cache and one pinned block per chain in front of the upstream of the fork suites.
//
// Anvil asks its upstream for every account, slot and code it reads the first time, and a fork of the newest block starts at
// another block each run, so nothing it learnt is good for the next one. This layer sits in front of the upstream (startForkProxy):
//   - The PIN of a chain is its upstream's `finalized` block (on Monad 500 blocks under it), taken by pin.ts only and kept in `<dir>/<chain>/pin.json`. `latest`
//     is the pin. What is kept for it lives in `<dir>/<chain>/<first 16 hex digits of its hash>/`, so a process still on an old pin
//     cannot mix its answers with the new one's. A run that finds no pin for its chain (CI) forks the newest block and keeps nothing; so does a suite that asks for it.
//   - A read pinned to a block number or hash is kept on disk the first time it is answered: one line per answer, appended whole.
//     Never an error, never a null, never a tag that moves, never an empty list of logs or receipts (a node that is behind answers
//     [] with no error: kept in memory for this run only), never a block above the pin.
//   - The three fee reads (`eth_gasPrice`, `eth_maxPriorityFeePerGas`, `eth_blobBaseFee`) have no block: they are kept under the pin, so they
//     are the fees of the day of the fill, whatever the pin's age (live fees are not served).
//   - The upstream URL stays in the process: not in the cache, a log line or an error text. An upstream's error text goes on only as upstreamCall scrubs it; no message of this file has a value of the upstream in it.
//   - There is no proxy without the cache: FORK_CACHE=0 is gone (it stops the run, loudly); a suite that needs the head says `newest`.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type RpcCall = { jsonrpc?: string; id?: unknown; method: string; params?: unknown[] }
export type RpcAnswer = { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string } }
/** Sends calls to the upstream and returns the answer of EACH call, with the id of that call. Retries stay under `deadline` (ms since the epoch); an upstream that gives up stops the process. `nullOk` says which block reads may come back null (a block above the pin, a hash this run does not know); the default is none. */
export type UpstreamCall = (calls: RpcCall[], deadline?: number, nullOk?: (call: RpcCall) => boolean) => Promise<RpcAnswer[]>
export type Pin = { number: number; hash: string; timestamp: number; pinnedAt: number }
export type CacheStats = { label: string; chainId: number | null; pin: number | null; received: number; hits: number; upstream: number; stored: number; uncacheable: number; offlineMisses: number; suspect: number; /** HTTP requests that carried more than one call. */ batches: number; passed: Record<string, number>; asked: Record<string, number> }

export const DEFAULT_UPSTREAM_CAP = 100_000
export const DEFAULT_MAX_MB = 4_096
export const DEFAULT_PIN_MAX_DAYS = 14
/** One call to the upstream, and the reads of a start before it, keep within this (anvil gives up at 45 s). */
export const CALL_DEADLINE_MS = 40_000

const HASH = /^0x[0-9a-fA-F]{64}$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
/** A block number: 0x and one to thirteen hex digits (below 2^52). `0x` alone is none. */
const NUM = /^0x[0-9a-fA-F]{1,13}$/
const toHexNum = (n: number | bigint) => `0x${n.toString(16)}`

export function cacheDir(): string {
  return process.env.FORK_CACHE_DIR?.trim() || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'mamoru-forks')
}
export const pinFile = (dir: string, chainId: number) => join(dir, String(chainId), 'pin.json')
export function readPin(dir: string, chainId: number): Pin | undefined {
  try {
    return JSON.parse(readFileSync(pinFile(dir, chainId), 'utf8')) as Pin
  } catch {
    return undefined
  }
}
let tmpCount = 0
/** Writes through a temporary name that is unique for each write, then renames. */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${tmpCount++}.${Date.now()}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

/** A whole number from the environment: unset is undefined; empty, negative, fractional or anything else is refused. */
export function wholeFromEnv(name: string, env: Record<string, string | undefined> = process.env): number | undefined {
  const v = env[name]
  if (v === undefined) return undefined
  const n = Number(v.trim())
  if (!/^\d+$/.test(v.trim()) || !Number.isSafeInteger(n)) throw new Error(`${name} must be a whole number (0 or more, below 2^53), got ${JSON.stringify(v)}`)
  return n
}

/** Why FORK_CACHE_OFFLINE=1 cannot go with this proxy, or undefined. */
export function offlineRefusal(offlineAsked: boolean, newest: boolean | undefined): string | undefined {
  return offlineAsked && newest ? 'this suite asks for the newest block, which only an upstream has: run it without FORK_CACHE_OFFLINE=1' : undefined
}

/** A block as an upstream gives it: number, hash and timestamp are hex strings of the right form. Anything else is not an answer. */
export function validBlock(b: unknown): boolean {
  const x = b as { number?: unknown; hash?: unknown; timestamp?: unknown } | null
  return !!x && typeof x === 'object' && typeof x.number === 'string' && NUM.test(x.number) && typeof x.hash === 'string' && HASH.test(x.hash) && typeof x.timestamp === 'string' && NUM.test(x.timestamp)
}

/** Every request that went out of this process to an upstream, retries included, for all the proxies together. */
export const outgoing = { requests: 0 }

/** Counts one request about to go out; past the cap the process stops with a line that says why (exit 86). */
export function spendRequest(cap: number, label: string, onStop?: (line: string) => void): void {
  outgoing.requests++
  if (cap > 0 && outgoing.requests > cap) stopProcess(`[fork-cache] STOP: FORK_UPSTREAM_CAP of ${cap} requests to the upstream reached (${label}; retries count, all the proxies of this process together); raise FORK_UPSTREAM_CAP or look at what asks so much`, 86, onStop)
}

/**
 * Says why and ends the process: its direct children (the suite's anvil) are stopped first, since `process.exit` skips the suite's
 * own clean-up; the proxies' `exit` listeners write their counters. A test hands `onStop` in to see the line and keep going.
 */
export function stopProcess(line: string, code: number, onStop?: (line: string) => void): never {
  if (onStop) {
    onStop(line)
    throw new Error(line)
  }
  console.error(line)
  try {
    // 1 is "no child": fine. Anything else means a child (the suite's anvil) may be left running.
    const r = Bun.spawnSync(['pkill', '-TERM', '-P', String(process.pid)])
    if (r.exitCode !== 0 && r.exitCode !== 1) console.error(`[fork-cache] pkill ended with ${r.exitCode}: the suite's anvil may be left running`)
  } catch (e) {
    console.error(`[fork-cache] pkill is not there or failed (${e instanceof Error ? e.message : e}): the suite's anvil may be left running`)
  }
  process.exit(code)
}

/** An upstream that gave up (HTTP failure, a rate that outlasted the wait): its own exit code, so a test that expects a refusal does not take it for one. */
export const EXIT_UPSTREAM_GAVE_UP = 89

const BLOCK_AT: Record<string, number> = { eth_getBalance: 1, eth_getCode: 1, eth_getTransactionCount: 1, eth_getStorageAt: 2, eth_getProof: 2, eth_call: 1, eth_getBlockByNumber: 0, eth_getBlockReceipts: 0, eth_getBlockTransactionCountByNumber: 0, eth_getTransactionByBlockNumberAndIndex: 0 }
/** Read at a block and not kept: a missing, null or `latest` block is the pin, never the live head. */
const BLOCK_AT_UNKEPT: Record<string, number> = { eth_estimateGas: 1, eth_createAccessList: 1, eth_simulateV1: 1, eth_getUncleCountByBlockNumber: 0 }
const BY_HASH = new Set(['eth_getBlockByHash', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getBlockTransactionCountByHash', 'eth_getTransactionByBlockHashAndIndex'])
const FEE_READS = new Set(['eth_gasPrice', 'eth_maxPriorityFeePerGas', 'eth_blobBaseFee'])
const EMPTY_NOT_ON_DISK = new Set(['eth_getLogs', 'eth_getBlockReceipts'])
const LIVE = new Set(['pending', 'safe', 'finalized'])

type Plan =
  | { kind: 'error'; code: number; message: string } // said here, never asked
  | { kind: 'answer'; result: unknown } // the pin or a constant
  | { kind: 'cache'; shard: string; key: string; call: RpcCall; keep?: (result: unknown) => boolean }
  | { kind: 'pass'; call: RpcCall } // asked, nothing kept

function lowerHex(v: unknown): unknown {
  if (typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v)) return v.toLowerCase()
  if (Array.isArray(v)) return v.map(lowerHex)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, lowerHex(x)]))
  return v
}

export type ForkCacheOptions = {
  /** Where the answers live; default ~/.cache/mamoru-forks. */
  dir?: string
  /** The suite's name for the stats line. */
  label: string
  call: UpstreamCall
  /** The chain the suite forks. Compared with the upstream's eth_chainId; with the upstream off it is the only way to know the chain. */
  expectChainId?: number
  /** Upstream switched off (FORK_CACHE_OFFLINE=1): the first read that is not on disk stops the process. */
  offline?: boolean
  /** The suite needs the newest block (its fork clock must be the wall clock's): nothing is read from the pin or kept. */
  newest?: boolean
  /** The limit of the whole folder; past it nothing more is kept. */
  maxMb?: number
  /** A pin older than this many days stops the run (0: never; default 14). */
  pinMaxDays?: number
  onStop?: (line: string) => void
}

type Shard = { path: string; map: Map<string, string>; offset: number }

export class ForkCache {
  private readonly dir: string
  private ready_: Promise<void> | undefined
  private chainDir = ''
  private pinDir = ''
  private pinNumber = 0
  private pinHash = ''
  /** Nothing is read from or kept on disk: a suite that asked for the newest block, or a chain with no pin. */
  private memoryOnly = false
  /** Blocks whose number is known by hash: the pin and every block that eth_getBlockByNumber gave this run. */
  private byHash = new Map<string, number>()
  private codeAt = new Map<string, number>()
  private shards = new Map<string, Shard>()
  private inflight = new Map<string, Promise<RpcAnswer>>()
  private bytes = 0
  private full = false
  readonly stats: CacheStats

  constructor(private readonly o: ForkCacheOptions) {
    this.dir = o.dir ?? cacheDir()
    this.stats = { label: o.label, chainId: null, pin: null, received: 0, hits: 0, upstream: 0, stored: 0, uncacheable: 0, offlineMisses: 0, suspect: 0, batches: 0, passed: {}, asked: {} }
  }

  private stopped = false
  /** Writes its line once. */
  private stop(line: string, code = 87): never {
    if (this.stopped) throw new Error(`fork cache stopped: ${line}`)
    this.stopped = true
    return stopProcess(`[fork-cache] STOP: ${line}`, code, this.o.onStop)
  }

  // ---- chain and pin ------------------------------------------------------------------------------------------------

  private async upstream1(method: string, params: unknown[], deadline: number): Promise<unknown> {
    const a = (await this.send([{ jsonrpc: '2.0', id: 0, method, params }], deadline)).find((x) => String(x.id) === '0')
    if (!a || a.error || a.result === undefined || a.result === null) throw new Error(`fork cache: the upstream did not answer ${method}`)
    return a.result
  }

  private ready(deadline: number): Promise<void> {
    this.ready_ ??= this.resolve(deadline).catch((e) => {
      this.ready_ = undefined
      throw e
    })
    return this.ready_
  }

  private async resolve(deadline: number): Promise<void> {
    const want = this.o.expectChainId
    let chainId: number
    if (this.o.offline) {
      if (!want) this.stop('the upstream is switched off and this suite did not say which chain it forks (the chainId option of startForkProxy)')
      chainId = want
    } else {
      chainId = Number(BigInt((await this.upstream1('eth_chainId', [], deadline)) as string))
      if (want && chainId !== want) this.stop(`the upstream is not chain ${want}, the chain this suite forks`, 88)
    }
    this.chainDir = join(this.dir, String(chainId))
    this.stats.chainId = chainId
    const pin = this.o.newest ? undefined : readPin(this.dir, chainId)
    if (!pin) {
      if (this.o.offline) this.stop(`chain ${chainId} has no pin (bun packages/scenarios/proxy/pin.ts), so nothing is on disk to read`)
      if (!this.o.newest) console.error(`[fork-cache] chain ${chainId}: no pin (pin.ts takes one): forking the newest block and keeping nothing`)
      this.memoryOnly = true
      const head = (await this.upstream1('eth_getBlockByNumber', ['latest', false], deadline)) as { number: string; hash: string }
      this.setPin(Number(head.number), head.hash)
      return
    }
    this.pinDir = join(this.chainDir, pin.hash.slice(2, 18).toLowerCase())
    mkdirSync(this.pinDir, { recursive: true })
    this.bytes = dirBytes(this.dir)
    await this.checkPin(chainId, pin, deadline)
    this.setPin(pin.number, pin.hash)
  }

  private setPin(number: number, hash: string): void {
    this.pinNumber = number
    this.pinHash = hash.toLowerCase()
    this.byHash.set(this.pinHash, number)
    this.stats.pin = number
  }

  /**
   * What a suite starts from, said at its start: the block and its age; a warning at three days on Monad (the free upstream serves it
   * only some days back) and seven on the others; a stop at fourteen (FORK_PIN_MAX_DAYS). With an upstream, one read compares the pin's
   * hash with the chain's: a pin taken back by a reorg would leave on disk the state of a block that is not on the chain.
   */
  private async checkPin(chainId: number, pin: Pin, deadline: number): Promise<void> {
    const ageS = Math.max(0, Math.floor(Date.now() / 1000) - pin.timestamp)
    const days = ageS / 86_400
    console.error(`[fork-cache] chain ${chainId}: pinned block ${pin.number}, ${days >= 1 ? `${days.toFixed(1)} days` : `${Math.floor(ageS / 3_600)} h ${Math.floor((ageS % 3_600) / 60)} min`} old${this.o.offline ? ', upstream switched off' : ''}`)
    const renew = `NAME=<node> bun packages/scenarios/proxy/pin.ts NAME renews chain ${chainId}`
    const max = this.o.pinMaxDays ?? DEFAULT_PIN_MAX_DAYS
    if (max > 0 && days > max) this.stop(`the pin of chain ${chainId} is ${days.toFixed(1)} days old, over ${max} (FORK_PIN_MAX_DAYS); ${renew}`)
    if (days > (chainId === 143 ? 3 : 7)) console.error(`[fork-cache] WARNING chain ${chainId}: the pin is ${days.toFixed(1)} days old, so this run checks a chain that old${chainId === 143 ? ' and the free upstream may not serve it' : ''}; ${renew}`)
    if (this.o.offline) return
    const without = '; FORK_CACHE_OFFLINE=1 runs without this compare'
    const a = (await this.send([{ jsonrpc: '2.0', id: 0, method: 'eth_getBlockByNumber', params: [toHexNum(pin.number), false] }], deadline)).find((x) => String(x.id) === '0')
    if (!a || a.error) this.stop(`the pin of chain ${chainId} could not be compared with the chain (the upstream gave an error or no answer)${without}`, EXIT_UPSTREAM_GAVE_UP)
    const b = a.result as { hash?: string; number?: string } | null
    if (!b) this.stop(`the upstream has no block ${pin.number}, the pin of chain ${chainId}: the pin is not on this chain; rm -r ${this.chainDir} and take a new pin${without}`, 88)
    if (b.number === undefined || Number(b.number) !== pin.number) this.stop(`the upstream answered another block than the pin's number ${pin.number} on chain ${chainId}${without}`, 88)
    if (b.hash?.toLowerCase() !== pin.hash.toLowerCase()) this.stop(`the pin of chain ${chainId} (block ${pin.number}) is not on the chain any more: the upstream has another block there. What is on disk is the state of a block that is not on the chain: rm -r ${this.chainDir} and take a new pin${without}`, 88)
  }

  /** A block read may come back null only for a block that may not exist: above the pin (above the head this run took, with `newest`), or a hash this run does not know. */
  private nullAllowed(c: RpcCall): boolean {
    const p0 = c.params?.[0]
    if (c.method === 'eth_getBlockByNumber') return typeof p0 === 'string' && NUM.test(p0) && this.pinNumber > 0 && Number(p0) > this.pinNumber
    if (c.method === 'eth_getBlockByHash') return typeof p0 === 'string' && !this.byHash.has(p0.toLowerCase())
    return true
  }

  // ---- the upstream -------------------------------------------------------------------------------------------------

  private async send(calls: RpcCall[], deadline: number): Promise<RpcAnswer[]> {
    if (this.o.offline) throw new Error('fork cache: offline')
    this.stats.upstream += calls.length
    for (const c of calls) this.stats.asked[c.method] = (this.stats.asked[c.method] ?? 0) + 1
    return this.o.call(calls, deadline, (c) => this.nullAllowed(c))
  }

  flushStats(): void {
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(join(this.dir, 'stats.jsonl'), `${JSON.stringify({ ...this.stats, at: new Date().toISOString(), pid: process.pid })}\n`)
    } catch {}
  }

  // ---- shards on disk -----------------------------------------------------------------------------------------------

  private shard(name: string): Shard {
    let s = this.shards.get(name)
    if (!s) {
      s = { path: join(this.pinDir, `${name}.jsonl`), map: new Map(), offset: 0 }
      this.shards.set(name, s)
    }
    if (!this.memoryOnly) this.catchUp(s)
    return s
  }

  /** Reads the whole lines appended since this shard was last read. Offsets are bytes. A file shorter than the offset is read again from 0. */
  private catchUp(s: Shard): void {
    let fd: number
    try {
      fd = openSync(s.path, 'r')
    } catch {
      return
    }
    try {
      const size = fstatSync(fd).size
      if (size < s.offset) {
        s.offset = 0
        s.map.clear()
      }
      if (size === s.offset) return
      const buf = Buffer.alloc(size - s.offset)
      let got = 0
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, s.offset + got)
        if (n <= 0) break
        got += n
      }
      const end = buf.subarray(0, got).lastIndexOf(0x0a)
      if (end < 0) return
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        const t = line.indexOf('\t')
        if (t <= 0) continue
        const key = line.slice(0, t)
        const value = line.slice(t + 1)
        if (value.length < 8) {
          // A null, or an empty list of logs or receipts that an older version kept: compared after the parse ("null\r" is null too).
          let v: unknown
          try {
            v = JSON.parse(value)
          } catch {}
          if (v === null || (Array.isArray(v) && v.length === 0 && (key.startsWith('["eth_getLogs"') || key.startsWith('["eth_getBlockReceipts"')))) continue
        }
        s.map.set(key, value)
      }
      s.offset += end + 1
    } finally {
      closeSync(fd)
    }
  }

  private put(shardName: string, key: string, method: string, result: unknown): void {
    const json = JSON.stringify(result)
    const s = this.shard(shardName)
    s.map.set(key, json) // held for this run in any case: also when it is not written, or cannot be
    if (this.memoryOnly || (EMPTY_NOT_ON_DISK.has(method) && json === '[]') || this.full) return
    const max = (this.o.maxMb ?? DEFAULT_MAX_MB) * 1_048_576
    const line = `\n${key}\t${json}\n`
    if (this.bytes + line.length > max) {
      this.full = true
      console.error(`[fork-cache] the folder is at its limit of ${this.o.maxMb ?? DEFAULT_MAX_MB} MB (FORK_CACHE_MAX_MB): nothing more is kept`)
      return
    }
    // Every append starts and ends with a new line: half a line left by a crash is a line of its own, which does not parse and is not served.
    appendFileSync(s.path, line)
    this.bytes += line.length
    this.stats.stored++
  }

  // ---- what a request is --------------------------------------------------------------------------------------------

  /** A block parameter as a number: the pin for a missing, null or `latest` one; 'live' for a tag that moves; undefined for any other. */
  private blockOf(v: unknown): number | 'live' | undefined {
    if (v === undefined || v === null || v === 'latest') return this.pinNumber
    if (typeof v === 'string' && LIVE.has(v)) return 'live'
    return typeof v === 'string' && NUM.test(v) ? Number(v) : undefined
  }

  /** A hash whose block this run knows, at or under the pin. */
  private knownHash = (h: string): boolean => (this.byHash.get(h.toLowerCase()) ?? Infinity) <= this.pinNumber

  private numOk = (v: unknown): boolean => typeof v === 'string' && NUM.test(v) && Number(v) <= this.pinNumber

  private plan(call: RpcCall): Plan {
    const { method } = call
    const params = (call.params ?? []) as unknown[]
    const pass: Plan = { kind: 'pass', call }
    const key = (m: string, p: unknown[]) => JSON.stringify([m, lowerHex(p)])
    const live = (v: unknown): Plan => ({ kind: 'error', code: -32602, message: `fork cache: the block tag ${String(v)} is not served, a fork reads the pin` })
    if (/^(anvil|evm|hardhat|debug)_/.test(method) || method === 'eth_getAccountInfo' || method === 'eth_getBlockAccessList') return { kind: 'error', code: -32601, message: `the method ${method} does not exist/is not available` }
    if (/^eth_send/.test(method)) return { kind: 'error', code: -32601, message: `fork cache: ${method} is not served, a fork reads and never writes to the upstream` }
    if (method === 'eth_blockNumber') return { kind: 'answer', result: toHexNum(this.pinNumber) }
    if (method === 'eth_chainId' || method === 'net_version') return { kind: 'cache', shard: 'static', key: key(method, []), call }
    if (FEE_READS.has(method)) return { kind: 'cache', shard: `pin-${this.pinNumber}`, key: key(method, []), call }
    if (BY_HASH.has(method)) {
      const h = String(params[0]).toLowerCase()
      if (!HASH.test(h)) return pass
      const keep: Record<string, (r: unknown) => boolean> = {
        eth_getBlockByHash: (r) => this.numOk((r as { number?: unknown })?.number),
        eth_getBlockTransactionCountByHash: () => (this.byHash.get(h) ?? Infinity) <= this.pinNumber,
      }
      return { kind: 'cache', shard: 'static', key: key(method, params), call, keep: keep[method] ?? ((r) => this.numOk((r as { blockNumber?: unknown })?.blockNumber)) }
    }
    if (method === 'eth_feeHistory') {
      const n = this.blockOf(params[1])
      if (n === 'live') return live(params[1])
      if (n === undefined || n > this.pinNumber) return pass
      const p = [params[0], toHexNum(n), ...params.slice(2)]
      return { kind: 'cache', shard: String(n), key: key(method, p), call: { ...call, params: p } }
    }
    if (method === 'eth_getLogs') {
      const f = { ...((params[0] ?? {}) as Record<string, unknown>) }
      if (typeof f.blockHash === 'string' && HASH.test(f.blockHash)) return this.knownHash(f.blockHash) ? { kind: 'cache', shard: 'static', key: key(method, [f]), call } : pass
      const from = this.blockOf(f.fromBlock)
      const to = this.blockOf(f.toBlock)
      if (from === 'live' || to === 'live') return live(from === 'live' ? f.fromBlock : f.toBlock)
      if (from === undefined || to === undefined || from > to || to > this.pinNumber) return pass
      f.fromBlock = toHexNum(from)
      f.toBlock = toHexNum(to)
      return { kind: 'cache', shard: String(to), key: key(method, [f]), call: { ...call, params: [f, ...params.slice(1)] } }
    }
    const at = BLOCK_AT[method] ?? BLOCK_AT_UNKEPT[method]
    if (at === undefined) return pass
    const b = params[at]
    const p = [...params]
    while (p.length <= at) p.push(undefined)
    let shard: string | undefined
    if (b && typeof b === 'object') {
      const o = b as { blockNumber?: unknown; blockHash?: unknown }
      if (typeof o.blockHash === 'string' && HASH.test(o.blockHash)) {
        const known = this.byHash.get(o.blockHash.toLowerCase())
        if (known === undefined || known > this.pinNumber) return pass // a block this run was not told of: asked, not kept
        p[at] = toHexNum(known)
        shard = String(known)
      } else {
        const n = this.blockOf(o.blockNumber)
        if (n === 'live') return live(o.blockNumber)
        if (n !== undefined) [p[at], shard] = [{ blockNumber: toHexNum(n) }, String(n)]
      }
    } else {
      const n = this.blockOf(b)
      if (n === 'live') return live(b)
      if (n !== undefined) [p[at], shard] = [toHexNum(n), String(n)]
    }
    if (shard === undefined) return pass
    // A block above the pin is not served from disk (it may not exist yet) and a call that is not kept is only asked.
    if ((/^\d+$/.test(shard) && Number(shard) > this.pinNumber) || BLOCK_AT_UNKEPT[method] !== undefined) return { kind: 'pass', call: { ...call, params: p } }
    return { kind: 'cache', shard, key: key(method, p), call: { ...call, params: p } }
  }

  /** `0x` as the code of an address that this run has seen with code at that block or an earlier one: a node that lacks the state. Stops the run (exit 90). */
  private checkCode(method: string, params: unknown[] | undefined, shard: string, result: unknown): void {
    const addr = params?.[0]
    if (method !== 'eth_getCode' || !/^\d+$/.test(shard) || typeof addr !== 'string' || !ADDRESS.test(addr) || typeof result !== 'string') return
    const a = addr.toLowerCase()
    const n = Number(shard)
    const seen = this.codeAt.get(a)
    if (result !== '0x') {
      if (seen === undefined || n < seen) this.codeAt.set(a, n)
      return
    }
    if (seen === undefined || seen > n) return
    this.stats.suspect++
    this.stop(`SUSPECT: ${a} has no code at block ${n} and this run has seen it with code at ${seen}: a node without that state answers 0x. If it is on disk, drop the pin's folder of that chain (docs/process/rpc-providers.md)`, 90)
  }

  /** The number of a block is learnt from eth_getBlockByNumber alone; another hash for the pin's number stops the run. */
  private learn(method: string, result: unknown): void {
    const b = result as { hash?: unknown; number?: unknown } | null
    if (method !== 'eth_getBlockByNumber' || !b || typeof b.hash !== 'string' || typeof b.number !== 'string' || !HASH.test(b.hash) || !NUM.test(b.number)) return
    const n = Number(b.number)
    if (n === this.pinNumber && b.hash.toLowerCase() !== this.pinHash) this.stop(`the upstream says another hash for block ${n}, the pin's number: the pin is not on the chain`, 88)
    this.byHash.set(b.hash.toLowerCase(), n)
  }

  // ---- the entry point ----------------------------------------------------------------------------------------------

  /** Answers calls, one answer for each, in order: what the disk has is served, the rest goes to the upstream in one request. */
  async answer(calls: RpcCall[]): Promise<RpcAnswer[]> {
    const deadline = Date.now() + CALL_DEADLINE_MS // one for the call, shared with the reads of a start that come before it
    await this.ready(deadline)
    const out: RpcAnswer[] = new Array(calls.length)
    const todo: { i: number; plan: Plan & { call: RpcCall } }[] = []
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
        const hit = sh.map.get(plan.key)
        let result: unknown
        let ok = hit !== undefined
        try {
          if (hit !== undefined) result = JSON.parse(hit)
        } catch {
          ok = false // a torn or joined line: not served, asked again, and the answer replaces it
          sh.map.delete(plan.key)
        }
        if (ok) {
          out[i] = { jsonrpc: '2.0', id: c.id, result }
          this.learn(c.method, result)
          this.checkCode(c.method, plan.call.params, plan.shard, result)
          this.stats.hits++
        } else todo.push({ i, plan })
      } else todo.push({ i, plan })
    }
    // A request already on its way for the same key is waited for, not asked twice.
    const wait: Promise<void>[] = []
    const fresh: typeof todo = []
    for (const t of todo) {
      const other = t.plan.kind === 'cache' ? this.inflight.get(`${t.plan.shard}|${t.plan.key}`) : undefined
      if (other) {
        wait.push(other.then((a) => void (out[t.i] = { ...a, id: calls[t.i]!.id })))
        this.stats.hits++
      } else fresh.push(t)
    }
    if (fresh.length && this.o.offline) {
      const t = fresh[0]!
      this.stats.offlineMisses++
      this.stop(`not on disk and the upstream is switched off: ${t.plan.call.method} ${JSON.stringify(t.plan.call.params ?? []).slice(0, 200)}`)
    }
    if (fresh.length) {
      const resolvers = new Map<number, (a: RpcAnswer) => void>()
      for (const t of fresh) if (t.plan.kind === 'cache') this.inflight.set(`${t.plan.shard}|${t.plan.key}`, new Promise<RpcAnswer>((r) => resolvers.set(t.i, r)))
      try {
        let answers: RpcAnswer[] = []
        try {
          answers = await this.send(fresh.map((t, j) => ({ jsonrpc: '2.0', id: j, method: t.plan.call.method, params: t.plan.call.params })), deadline)
        } catch {}
        fresh.forEach((t, j) => {
          // By id, as text (some nodes send it back as a string), never by place.
          const a = answers.find((x) => String(x.id) === String(j))
          const res: RpcAnswer = a ? { ...a, id: calls[t.i]!.id } : { jsonrpc: '2.0', id: calls[t.i]!.id, error: { code: -32603, message: 'fork cache: the upstream is unavailable' } }
          out[t.i] = res
          if (t.plan.kind !== 'cache') return this.note(t.plan.call.method)
          if (res.error || res.result === undefined || res.result === null || !(t.plan.keep?.(res.result) ?? true)) return this.note(t.plan.call.method)
          this.learn(t.plan.call.method, res.result)
          this.checkCode(t.plan.call.method, t.plan.call.params, t.plan.shard, res.result)
          try {
            this.put(t.plan.shard, t.plan.key, t.plan.call.method, res.result)
          } catch (e) {
            console.error(`[fork-cache] could not keep an answer: ${e instanceof Error ? e.message : e}`)
          }
        })
      } finally {
        // However the batch was handled, every call in flight is settled and removed.
        for (const t of fresh) {
          if (t.plan.kind !== 'cache') continue
          this.inflight.delete(`${t.plan.shard}|${t.plan.key}`)
          resolvers.get(t.i)?.(out[t.i] ?? { jsonrpc: '2.0', id: calls[t.i]!.id, error: { code: -32603, message: 'fork cache: the batch failed' } })
        }
      }
    }
    await Promise.all(wait)
    return out
  }

  private note(method: string): void {
    this.stats.uncacheable++
    this.stats.passed[method] = (this.stats.passed[method] ?? 0) + 1
  }
}

function dirBytes(dir: string): number {
  let n = 0
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? dirBytes(join(dir, e.name)) : statSync(join(dir, e.name)).size
  } catch {}
  return n
}
