// otto/mamoru#623, `lab:parity`: the live operator's replay log (apps/mamoru-operator/src/replay-log.ts) as the Lab reads
// it: the reviews in order with their accounts numbered, a dataset of the chain at the reviewed blocks, and an account's
// state as a run's world. Read only. An address never leaves this process: accounts are numbers everywhere else.
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { keepsBooks, makeDataset, newBooks, newHold, type Dataset, type PoolSample, type Sample, type VaultMarkets, type World } from '../../../packages/backtest/src/index.ts'
import type { Observation } from '../../../packages/decide/src/index.ts'
import type { PolicyVersion } from '../../../packages/policy/src/index.ts'
import { baseRegistry, entry, type RegistryName } from '../../../packages/registry/src/index.ts'
import { parseReplayLog, parseReplayPolicies, type ReplayDecision } from '../../release/lib/replay.ts'

/** What the engine adds to twice the base fee (packages/scenarios/driver/engine.ts MAX_PRIORITY_FEE_PER_GAS). */
export const PRIORITY_FEE = 1_000_000n
const Q256 = 1n << 256n

export type Review = {
  /** Number of the account, from 1, in the order the record first names it. */
  account: number
  at: string
  block: number
  time: number
  policyHash: string
  policy: PolicyVersion
  decision: ReplayDecision
  obs: Observation
}
/** `unread`: when each line was written that cannot be read. `twice`: reviews of one account at one block, after the first. */
export type Recorded = { reviews: Review[]; accounts: number; unread: string[]; noPolicy: number; otherChain: number; twice: number }

/** Reviews in block order. `texts`: the log files, older first. */
export function readRecord(texts: readonly string[], policiesText: string, chainId = 8453): Recorded {
  const policies = parseReplayPolicies(policiesText) as Map<string, PolicyVersion>
  const numbers = new Map<string, number>()
  const out: Recorded = { reviews: [], accounts: 0, unread: [], noPolicy: 0, otherChain: 0, twice: 0 }
  const had = new Set<string>()
  for (const text of texts) {
    // A write cut short leaves half a record with the next one on the same line: the half is lost, the next is read.
    for (const line of text.replace(/(?<=.)\{"v":1,"at":/g, '\n$&').split('\n')) {
      const { records: [r], bad } = parseReplayLog(line)
      if (bad) out.unread.push(/"at":"([^"]+)"/.exec(line)?.[1] ?? 'unknown')
      if (!r) continue
      if (r.chainId !== chainId) {
        out.otherChain++
        continue
      }
      const policy = policies.get(r.policyHash)
      if (!policy) {
        out.noPolicy++
        continue
      }
      if (!numbers.has(r.account)) numbers.set(r.account, numbers.size + 1)
      const obs = r.obs as Observation
      const id = `${r.account}|${obs.block.number}`
      if (had.has(id)) {
        out.twice++
        continue
      }
      had.add(id)
      out.reviews.push({ account: numbers.get(r.account)!, at: r.at, block: Number(obs.block.number), time: Number(obs.block.timestamp), policyHash: r.policyHash, policy, decision: r.decision, obs })
    }
  }
  out.accounts = numbers.size
  out.reviews.sort((a, b) => a.block - b.block)
  return out
}

/** What `read` gives, or `none` for a file that is not there. Any other failure is the caller's: it is no empty file. */
function ifThere<T>(read: () => T, none: T): T {
  try {
    return read()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return none
    throw e
  }
}

/** The log's files as one snapshot: read again when a rotation or a write fell between the first look and the last. */
export function readLogs(dir: string): { texts: string[]; policies: string } {
  const files = ['replay.1.log', 'replay.log']
  const text = (f: string) => ifThere(() => readFileSync(join(dir, f), 'utf8'), '')
  const inodes = () => files.map((f) => ifThere(() => statSync(join(dir, f)).ino, 0)).join()
  for (let k = 0; k < 10; k++) {
    const before = inodes()
    const texts = files.map(text)
    // The policies last: each is written before the first line that names it.
    if (inodes() === before && texts.some((t) => t)) return { texts, policies: `${text('replay-policies.1.log')}\n${text('replay-policies.log')}` }
  }
  throw new Error(`no replay log could be read in ${dir}`)
}

/** Per account, for each review whose operation landed: the block it landed in. */
export type Landings = ReadonlyMap<number, ReadonlyMap<number, number>>

/**
 * From the operator's state file, which the record does not say: the one confirmed operation of that kind and pool between a
 * review and the next one of the account. Null when `dir` has no state file.
 */
export function readLandings(dir: string, reviews: readonly Review[]): Landings | null {
  const text = ifThere(() => readFileSync(join(dir, 'accounts.json'), 'utf8'), null)
  if (text === null) return null
  const { accounts } = JSON.parse(text) as { accounts: Record<string, { ctx: { address: string }; ops: { opId: string; state: string; block?: number; step?: string; pool?: string }[] }> }
  const ops = new Map(Object.values(accounts).map((a) => [a.ctx.address.toLowerCase(), a.ops.filter((o) => o.opId.startsWith('eng-') && o.state === 'confirmed' && o.block !== undefined)]))
  const out = new Map<number, Map<number, number>>()
  const last = new Map<number, Review>()
  for (const r of reviews) {
    const x = last.get(r.account)
    last.set(r.account, r)
    if (!x?.decision.proposal) continue
    const [kind, ...pool] = x.decision.proposal.split('|')
    const hit = (ops.get(x.obs.account.address.toLowerCase()) ?? []).filter((o) => o.block! > x.block && o.block! <= r.block && o.step === kind && o.pool === pool.join('|'))
    if (hit.length === 1) out.set(r.account, (out.get(r.account) ?? new Map<number, number>()).set(x.block, hit[0]!.block!))
  }
  return out
}

/**
 * The fee counters of the ticks that bound the recorded positions, one line a block after the first (`mamoru-ticks-v1`). For
 * a dataset of reads, before `liveDataset`: against a pool counter that is only estimated, one of a tick can go backwards.
 */
export function withTicks(ds: Dataset, text: string): { ds: Dataset; read: number } {
  const [head, ...lines] = text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown)
  const { format, ticks } = head as { format?: string; ticks: { pool: RegistryName; tick: number }[] }
  if (format !== 'mamoru-ticks-v1') throw new Error(`unknown format of ticks ${String(format)}`)
  const at = new Map((lines as { block: number; hash: string; ticks: (string[] | null)[] }[]).map((l) => [l.block, l]))
  let read = 0
  const samples = ds.samples.map((s) => {
    const l = at.get(s.block)
    if (!l) return s
    if (l.hash !== s.hash) throw new Error(`block ${s.block} has another hash in the ticks`)
    read++
    return { ...s, pools: s.pools.map((p, k) => {
      // One not initialized yet has no counter: what a position earns up to its mint is estimated as without ticks.
      const outside = Object.fromEntries(ticks.flatMap((t, i) => (t.pool === ds.pools[k] && l.ticks[i]?.[3] === '1' ? [[t.tick, [BigInt(l.ticks[i][1]!), BigInt(l.ticks[i][2]!)] as const]] : [])))
      return p && { ...p, outside }
    }) }
  })
  return { ds: makeDataset(ds.chainId, ds.pools, samples), read }
}

/**
 * The chain at every reviewed block, over `chain`: a dataset of public reads (cli/backfill.ts) that starts at least a day
 * and a half hour before the reviews it covers. Price, mean tick, active liquidity and base fee are the recorded ones. The
 * record has neither the fee growth counters nor the oracle's running tick: they come from the two reads of `chain` around
 * the block, the counters along a straight line, the running tick along the recorded ticks in between. A read of a reviewed
 * block that has another price or liquidity than the record is not used (`misread`): public nodes do answer with the state
 * of another block now and then, and its counters are as wrong. `index`: the sample of each block, without the reviewed ones
 * that are outside.
 */
export function liveDataset(reviews: readonly Review[], chain: Dataset): { ds: Dataset; index: ReadonlyMap<number, number>; outside: number; misread: number; estimated: number } {
  const first = chain.samples[0]!
  const last = chain.samples.at(-1)!
  const recorded = new Map<number, Sample>()
  const early = new Set<number>()
  let outside = 0
  for (const r of reviews) {
    if (r.time < first.time + 88_200 || r.block > last.block) {
      outside++
      early.add(r.block)
      continue
    }
    if (recorded.has(r.block)) {
      const s = recorded.get(r.block)!
      if (s.hash !== r.obs.block.hash) throw new Error(`block ${r.block} is recorded with two hashes`)
      continue
    }
    const pools = chain.pools.map((name): PoolSample | null => {
      const p = r.obs.pools.find((x) => x.name === name)
      return p ? { sqrtPriceX96: p.sqrtPriceX96, tick: p.tick, liquidity: p.liquidity, feeGrowthGlobal0X128: 0n, feeGrowthGlobal1X128: 0n, tickCumulative: null, ...(p.twapTick === null ? {} : { twap: { tick: p.twapTick, seconds: r.policy.execution.twapWindowSeconds } }) } : null
    })
    recorded.set(r.block, { block: r.block, hash: r.obs.block.hash, time: r.time, baseFeeWei: (r.obs.gas.maxFeePerGas - PRIORITY_FEE) / 2n, pools })
  }
  const agrees = (s: Sample) => {
    const r = recorded.get(s.block)
    return !r || (r.hash === s.hash && s.pools.every((p, k) => !p || !r.pools[k] || (p.sqrtPriceX96 === r.pools[k].sqrtPriceX96 && p.liquidity === r.pools[k].liquidity)))
  }
  const reads = chain.samples.filter(agrees)
  const read = new Set(reads.map((s) => s.block))
  const between = [...recorded.values()].filter((s) => !read.has(s.block)).sort((a, b) => a.block - b.block)
  let j = 0
  for (let g = 0; g + 1 < reads.length; g++) {
    const a = reads[g]!
    const b = reads[g + 1]!
    const inside: Sample[] = []
    while (j < between.length && between[j]!.block < b.block) inside.push(between[j++]!)
    if (inside.length === 0) continue
    const span = BigInt(b.time - a.time)
    chain.pools.forEach((name, k) => {
      const pa = a.pools[k]
      const pb = b.pools[k]
      if (!pa || !pb || pa.tickCumulative === null || pb.tickCumulative === null) throw new Error(`${name} was not read at block ${pa ? b.block : a.block}`)
      const grown = (x: bigint, y: bigint, t: number) => (x + ((((y - x) % Q256) + Q256) % Q256) * BigInt(t - a.time) / span) % Q256
      // The tick at each end of a step is known: half of the step at each, then what is missing spread evenly.
      let at = 0
      let prev = { time: a.time, tick: pa.tick }
      const raw = [...inside, b].map((s) => {
        const tick = s.pools[k]?.tick ?? prev.tick
        at += ((prev.tick + tick) / 2) * (s.time - prev.time)
        prev = { time: s.time, tick }
        return at
      })
      const missing = Number(pb.tickCumulative - pa.tickCumulative) - raw.at(-1)!
      inside.forEach((s, n) => {
        const p = s.pools[k]
        if (!p) return
        p.feeGrowthGlobal0X128 = grown(pa.feeGrowthGlobal0X128, pb.feeGrowthGlobal0X128, s.time)
        p.feeGrowthGlobal1X128 = grown(pa.feeGrowthGlobal1X128, pb.feeGrowthGlobal1X128, s.time)
        p.tickCumulative = pa.tickCumulative! + BigInt(Math.round(raw[n]! + (missing * (s.time - a.time)) / Number(span)))
      })
    })
  }
  // A reviewed block that `chain` read keeps its counters and takes the mean tick the operator had.
  const known = reads.map((s) => {
    const seen = recorded.get(s.block)
    return seen ? { ...s, pools: s.pools.map((p, k) => (p && seen.pools[k]?.twap ? { ...p, twap: seen.pools[k].twap } : p)) } : s
  })
  const samples = [...known, ...between].sort((a, b) => a.block - b.block)
  return { ds: makeDataset(chain.chainId, chain.pools, samples), index: new Map(samples.flatMap((s, i) => (early.has(s.block) ? [] : [[s.block, i] as const]))), outside, misread: chain.samples.length - reads.length, estimated: between.length }
}

/**
 * Share price and limits of the vaults, from the recorded holdings. A holding gives its price to one part in its assets, so
 * each quarter hour takes the largest one seen in it. A limit is what a review read, from that review on; what a vault can
 * pay out shows only in a holding it cannot pay whole.
 */
export function recordedVaults(reviews: readonly Review[], from: number, to: number): VaultMarkets {
  const best = new Map<RegistryName, Map<number, { time: number; assets: bigint; shares: bigint }>>()
  const limits = new Map<RegistryName, { time: number; maxDeposit: bigint; liquidity: bigint }[]>()
  for (const r of reviews) {
    for (const v of r.obs.vaults ?? []) {
      const read = limits.get(v.name) ?? []
      limits.set(v.name, read)
      const was = read.at(-1)
      const short = v.maxWithdraw * 1_000_000n < v.assets * 999_990n
      const now = { time: r.time, maxDeposit: v.maxDeposit, liquidity: short ? v.maxWithdraw : 2n ** 128n }
      if (was?.time === r.time) read[read.length - 1] = { ...now, liquidity: was.liquidity < now.liquidity ? was.liquidity : now.liquidity }
      else if (was?.maxDeposit !== now.maxDeposit || was.liquidity !== now.liquidity) read.push(now)
      if (v.shares === 0n) continue
      const slots = best.get(v.name) ?? new Map()
      best.set(v.name, slots)
      const slot = Math.floor(r.time / 900)
      const cur = slots.get(slot)
      if (!cur || v.assets > cur.assets) slots.set(slot, { time: r.time, assets: v.assets, shares: v.shares })
    }
  }
  const out: VaultMarkets = {}
  for (const [name, slots] of best) {
    const e = entry(name, baseRegistry)
    const scale = 10 ** (e.decimals! - entry(e.asset!, baseRegistry).decimals!)
    const rows = [...slots.values()].sort((a, b) => a.time - b.time)
    // Half a unit: `assets` is rounded down.
    const prices = rows.map((x) => ({ time: x.time, price: ((Number(x.assets) + 0.5) / Number(x.shares)) * scale }))
    // The price at each end is held flat to the edge of the reviews: minutes of a few percent a year.
    if (prices[0]!.time > from) prices.unshift({ time: from, price: prices[0]!.price })
    if (prices.at(-1)!.time < to) prices.push({ time: to, price: prices.at(-1)!.price })
    out[name] = { prices, limits: limits.get(name)! }
  }
  return out
}

/** The account's state at a review, as a run holds it. */
export function worldOf(r: Review): World {
  const o = r.obs
  const hold = r.policy.hold ? newHold() : undefined
  if (hold && typeof o.hold?.due === 'bigint') hold.due = o.hold.due
  return {
    account: o.account.address,
    balances: { ...o.balances },
    positions: o.positions.flatMap((p) => (p.pool === null ? [] : [{ tokenId: p.tokenId, pool: p.pool, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, owed0: p.collectable0, owed1: p.collectable1, outSince: p.outOfRangeSince === undefined || p.outOfRangeSince === null ? null : Number(p.outOfRangeSince) }])),
    nextTokenId: o.positions.reduce((n, p) => (p.tokenId >= n ? p.tokenId + 1n : n), 1n),
    lastRerangeAt: o.lastRerangeAt ?? null,
    ...(o.recentReranges ? { reranges: o.recentReranges.map((x) => ({ pool: x.pool, at: x.at, ...(x.merge ? { merge: true as const } : {}) })) } : {}),
    vaults: Object.fromEntries((o.vaults ?? []).filter((v) => v.shares > 0n).map((v) => [v.name, v.shares])),
    ...(keepsBooks(r.policy) || o.harvested || o.savings ? { books: { ...newBooks(), ...(o.harvested ? { harvested: structuredClone(o.harvested) } : {}), ...(o.savings ? { savings: structuredClone(o.savings) } : {}) } } : {}),
    ...(hold ? { hold } : {}),
    ...(o.exitOptIn ? { exitOptIn: true } : {}),
    ...(o.cap ? { cap: { ...o.cap, reinvestUsdc: 0n } } : {}),
  }
}
