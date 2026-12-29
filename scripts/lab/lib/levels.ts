// otto/mamoru#623, `lab:parity`: the three levels over a recorded log. a: the same input gives the same decision. b: at the
// same block and state the Lab builds the same input. c: from the same start it walks the same path. Accounts are numbers.
import { holdLimits, LIVE_POLICIES, observe, runBacktest, vaultsAt, vaultsOf, type Dataset, type SimConfig, type VaultMarkets, type World } from '../../../packages/backtest/src/index.ts'
import { decide, type Observation } from '../../../packages/decide/src/index.ts'
import { DEFAULT_ENGINE_SETTINGS, policyHash, withEngineSettings, type PolicyVersion } from '../../../packages/policy/src/index.ts'
import { proposalKey } from '../../../packages/scenarios/driver/engine.ts'
import { compareReplay, type ReplayComparison, type Replayed } from '../../release/lib/replay.ts'
import { merge, same, type Diff } from './compare.ts'
import { KNOWN, knownOf, type Known } from './known.ts'
import { PRIORITY_FEE, worldOf, type Landings, type Review } from './record.ts'

type Decision = ReturnType<typeof decide>
const keyOf = (d: Decision) => (d.proposal ? proposalKey(d.proposal) : 'hold')
const outcome = (d: Decision) => ({ kind: d.kind, reason: d.reason, code: d.code, proposal: d.proposal ? proposalKey(d.proposal) : null })

/**
 * `base`: per live policy id, whether the policies recorded under it are the Lab's own once the engine settings are taken off
 * both, and `actionPolicy` with them: the deployed contract's address and limits, which the engine needs to build an
 * operation. `decide` reads only its version, and only when it is 4.
 */
export type LevelA = { ok: boolean; replay: Omit<ReplayComparison, 'bad' | 'noPolicy'>; base: Record<string, boolean> }

export function sameInput(reviews: readonly Review[]): LevelA {
  const results = reviews.map((r): Replayed => {
    const record = { v: 1, at: r.at, chainId: r.obs.chainId, account: `#${r.account}`, block: String(r.block), policyHash: r.policyHash, decision: r.decision, obs: null }
    try {
      return { record, got: outcome(decide(r.obs, r.policy)) }
    } catch (e) {
      return { record, got: { error: (e as Error).message.slice(0, 200) } }
    }
  })
  const base: Record<string, boolean> = {}
  const bare = (p: PolicyVersion) => {
    const { actionPolicy, ...rest } = withEngineSettings(p, DEFAULT_ENGINE_SETTINGS)
    return actionPolicy?.contractVersion === 4 ? null : policyHash(rest)
  }
  for (const p of new Map(reviews.map((r) => [r.policyHash, r.policy])).values()) {
    const ours = LIVE_POLICIES[p.policyId]
    if (ours) base[p.policyId] = (base[p.policyId] ?? true) && bare(p) === bare(ours)
  }
  const times = reviews.map((r) => Date.parse(r.at))
  const { bad: _b, noPolicy: _n, ...replay } = compareReplay(results, { from: Math.min(...times), to: Math.max(...times) })
  return { ok: replay.verdict === 'agree' && Object.values(base).every(Boolean), replay, base }
}

/** What the Lab observes at a review, from the account's recorded state and the dataset. */
export function labObservation(r: Review, ds: Dataset, i: number, vaults: VaultMarkets): Observation {
  const w = worldOf(r)
  return observe(ds, i, w, r.policy, PRIORITY_FEE, {
    vaults: vaultsAt(vaults, vaultsOf(r.policy), r.time),
    ...(r.policy.hold ? { holdLimits: holdLimits(r.policy, r.obs.cap?.capUsdc ?? 0n) } : {}),
  })
}

/** `reviews`: where the field differs. `decisions`: where the Lab's value alone makes another decision; `amounts`: the same one, of another size. */
export type FieldRow = { path: string; why: string; cost?: string; fault?: string; reviews: number; accounts: number; decisions: number; amounts: number }
export type LevelB = {
  ok: boolean
  reviews: number
  /** Differences no entry of the table covers, or further off than its bound: how many, by path. */
  unlisted: Record<string, number>
  fields: FieldRow[]
  /** The Lab's whole observation against the recorded one; `free`: only the fields the table says cost nothing. */
  all: { decisions: number; amounts: number }
  free: { decisions: number; amounts: number }
}

const far = (d: Diff, k: Known) =>
  k.within !== undefined && ((typeof d.live !== 'bigint' && typeof d.live !== 'number') || (typeof d.lab !== 'bigint' && typeof d.lab !== 'number') || Math.abs(Number(d.live) - Number(d.lab)) > k.within * Math.abs(Number(d.live)))

export function sameState(reviews: readonly Review[], ds: Dataset, index: ReadonlyMap<number, number>, vaults: VaultMarkets, known: readonly Known[] = KNOWN): LevelB {
  const rows = new Map(known.map((k) => [k, { accounts: new Set<number>(), row: { path: k.path, why: k.why, ...(k.cost ? { cost: k.cost } : {}), ...(k.fault ? { fault: k.fault } : {}), reviews: 0, accounts: 0, decisions: 0, amounts: 0 } as FieldRow }]))
  const out: LevelB = { ok: false, reviews: 0, unlisted: {}, fields: [], all: { decisions: 0, amounts: 0 }, free: { decisions: 0, amounts: 0 } }
  for (const r of reviews) {
    const i = index.get(r.block)
    if (i === undefined) continue
    out.reviews++
    const lab = labObservation(r, ds, i, vaults)
    const diffs: Diff[] = []
    merge(r.obs, lab, () => false, diffs)
    const seen = new Set<Known>()
    for (const d of diffs) {
      const k = knownOf(d.path, known)
      if (k) seen.add(k)
      if (!k || far(d, k)) out.unlisted[d.path] = (out.unlisted[d.path] ?? 0) + 1
    }
    const live = decide(r.obs, r.policy)
    const count = (at: { decisions: number; amounts: number }, take: (k: Known | undefined) => boolean): boolean => {
      const got = decide(merge(r.obs, lab, (path) => take(knownOf(path, known))) as Observation, r.policy)
      if (same(outcome(got), outcome(live)) && same(got.proposal, live.proposal)) return false
      at[same(outcome(got), outcome(live)) ? 'amounts' : 'decisions']++
      return true
    }
    count(out.all, () => true)
    // The fields without a cost are tried together, and one by one only when that changes something.
    const blame = count(out.free, (k) => k !== undefined && !k.cost)
    for (const k of seen) {
      const x = rows.get(k)!
      x.row.reviews++
      x.accounts.add(r.account)
      if (k.cost || blame) count(x.row, (y) => y === k)
    }
  }
  out.fields = [...rows.values()].map((x) => ({ ...x.row, accounts: x.accounts.size })).filter((x) => x.reviews > 0)
  out.ok = out.reviews > 0 && Object.keys(out.unlisted).length === 0 && out.free.decisions + out.free.amounts === 0
  return out
}

/** Level c passes when every span has the same operations at the same reviews and ends within this of the live value. Set before the first run. */
export const END_WITHIN_BPS = 10

export type Op = { kind: string; pool: string; time: number; block: number }
/** Where the two paths part: the first review at which one of them does something the other does not, and the fields of the
 * Lab's input there that change the decision each on its own (all that differ and are not free, when none does). */
export type Parting = { at: string; review: number; live: string; lab: string; by: string[] }
export type Walk = {
  ops: { live: number; lab: number; sameReview: number; sameOrder: boolean; onlyLive: Op[]; onlyLab: Op[] }
  /** End value of the Lab, raw units of the savings asset with the gas left out, and how far it is from the live one. */
  endValue: string
  diffBps: number
  ok: boolean
  parts?: Parting
}
export type Span = {
  account: number
  policyId: string
  from: string
  to: string
  reviews: number
  /** Why it starts and ends where it does. */
  start: string
  end: string
  deposits: number
  /** Operations of the live account that did not land; the run does not do them either. */
  notLanded: number
  /** Raw units of the savings asset, gas left out. */
  value: { start: string; live: string }
  fault?: string
  /** The run again with each harvest unknown to the books for as long as the operator did not know of it (otto/mamoru#626). It
   * never passes a span; one that passes with it is put down to that fault. */
  delayed?: Walk
  /** That run, with each operation executed on the state right before the block it landed in: of `known` of the live ones, the
   * others at their review. It never passes a span either: it says how much of the difference is when an operation lands. */
  landed?: Walk & { known: number }
} & Walk
export type LevelC = { ok: boolean; spans: Span[]; faults: number; notRun: { account: number; reviews: number; why: string }[] }

const holdings = (r: Review) => ({ balances: r.obs.balances, positions: r.obs.positions.map((p) => [p.tokenId, p.liquidity]), shares: (r.obs.vaults ?? []).filter((v) => v.shares > 0n).map((v) => [v.name, v.shares]) })

type Cut = { reviews: Review[]; start: string; end: string; topUps: { at: number; amount: bigint }[]; live: Op[]; refuse: number[] }

/**
 * An account's reviews cut where its state moved by something other than an operation of the engine or a deposit. `landed`:
 * the block each operation landed in, by the block of its review. What the operator lists as a deposit in that block is what
 * the action policy gives back of an operation; without `landed`, so is any that comes between the two reviews.
 */
export function cutSpans(reviews: readonly Review[], index: ReadonlyMap<number, number>, landed?: ReadonlyMap<number, number>): Cut[] {
  const out: Cut[] = []
  let cur: Cut | null = null
  for (const [n, y] of reviews.entries()) {
    const at = index.get(y.block)
    const x = reviews[n - 1]
    if (at === undefined) {
      if (cur) cur.end = 'the dataset ends'
      cur = null
      continue
    }
    let why = 'the record starts'
    if (cur && x) {
      const savings = x.policy.savingsAsset
      const a = holdings(x)
      const b = holdings(y)
      const moved = !same(a, b)
      const sent = x.obs.account.nonceKey === y.obs.account.nonceKey ? y.obs.account.nonce - x.obs.account.nonce : -1n
      const got = (b.balances[savings] ?? 0n) - (a.balances[savings] ?? 0n)
      const own = (block: bigint) => landed?.get(x.block) === undefined || BigInt(landed.get(x.block)!) === block
      const arrived = y.obs.deposits.filter((d) => d.token === savings && d.block > BigInt(x.block) && d.block <= BigInt(y.block) && !own(d.block)).reduce((s, d) => s + d.amount, 0n)
      const deposit = sent === 0n && got > 0n && same({ ...a, balances: { ...a.balances, [savings]: 0n } }, { ...b, balances: { ...b.balances, [savings]: 0n } })
      why = ''
      if (x.policyHash !== y.policyHash) why = 'its policy changed'
      else if (sent < 0n || sent > 1n || (sent === 1n && !x.decision.proposal)) why = 'an operation the record does not show'
      else if (moved && sent === 0n && !deposit) why = 'money moved without an operation'
      if (!why) {
        if (deposit || arrived > 0n) cur.topUps.push({ at, amount: deposit ? got : arrived })
        if (x.decision.proposal) {
          const [kind, ...pool] = x.decision.proposal.split('|')
          if (sent === 1n && moved) cur.live.push({ kind: kind!, pool: pool.join('|'), time: x.time, block: x.block })
          else cur.refuse.push(index.get(x.block)!)
        }
        cur.reviews.push(y)
        continue
      }
      cur.end = why
    }
    cur = { reviews: [y], start: why, end: 'the record ends', topUps: [], live: [], refuse: [] }
    out.push(cur)
  }
  return out
}

function partingOf(r: Review, n: number, lab: Observation, known: readonly Known[]): Parting {
  const live = outcome(decide(r.obs, r.policy))
  const diffs: Diff[] = []
  merge(r.obs, lab, () => false, diffs)
  const paths = [...new Set(diffs.map((d) => d.path))]
  const alone = paths.filter((p) => !same(outcome(decide(merge(r.obs, lab, (x) => x === p) as Observation, r.policy)), live))
  const by = alone.length ? alone : paths.filter((p) => (knownOf(p, known) ?? { cost: '' }).cost !== undefined)
  const got = decide(lab, r.policy)
  return { at: r.at, review: n, live: live.proposal ?? r.decision.reason, lab: outcome(got).proposal ?? got.reason, by }
}

/** `fault`: the entry of the table that explains why the operator did not do in this span what the Lab does. */
function faultOf(reviews: readonly Review[], ds: Dataset, index: ReadonlyMap<number, number>, vaults: VaultMarkets, known: readonly Known[]): string | undefined {
  for (const k of known) {
    if (!k.fault) continue
    for (const r of reviews) {
      const diffs: Diff[] = []
      if (!r.policy.hold && k.path === 'hold') continue
      const lab = labObservation(r, ds, index.get(r.block)!, vaults)
      merge(r.obs, lab, () => false, diffs)
      if (diffs.some((d) => knownOf(d.path, known) === k) && !same(outcome(decide(merge(r.obs, lab, (p) => knownOf(p, known) === k) as Observation, r.policy)), outcome(decide(r.obs, r.policy)))) return k.fault
    }
  }
  return undefined
}

/** otto/mamoru#626: the operator learnt of a harvest minutes after it landed. */
const UNREAD_HARVEST = 'otto/mamoru#626'

/**
 * For each harvest that landed, the sample of the review whose books first had it (none: after the last one). The operator
 * gives `harvested` only when it has read every harvest; when nothing is left of what they brought, what says so is
 * `pending` growing with no operation that made it.
 */
export function harvestsReadAt(c: Pick<Cut, 'reviews' | 'live'>, index: ReadonlyMap<number, number>): Map<number, number> {
  const out = new Map<number, number>()
  const landed = new Set(c.live.map((o) => o.block))
  const at = (r: Review) => index.get(r.block)!
  const pending = (r: Review) => r.obs.savings?.pending ?? 0n
  let unread: Review[] = []
  for (const [k, y] of c.reviews.entries()) {
    const x = c.reviews[k - 1]
    if (x && unread.length) {
      const p = landed.has(x.block) ? decide(x.obs, x.policy).proposal : null
      const saved = p?.kind === 'vault_deposit' && p.savings ? p.assets : 0n
      const before = unread.filter((h) => h !== x)
      const read = y.obs.harvested ? unread : pending(y) > pending(x) - saved ? (before.length ? before : unread) : []
      for (const h of read) out.set(at(h), at(y))
      unread = unread.filter((h) => !read.includes(h))
    }
    if (landed.has(y.block) && y.decision.proposal?.startsWith('harvest|')) unread.push(y)
  }
  for (const h of unread) out.set(at(h), Number.MAX_SAFE_INTEGER)
  return out
}

function byAccount(reviews: readonly Review[]): [number, Review[]][] {
  const by = new Map<number, Review[]>()
  for (const r of reviews) by.set(r.account, [...(by.get(r.account) ?? []), r])
  return [...by].sort((a, b) => a[0] - b[0])
}

/** The blocks `samePath` passes through: every reviewed one, of whatever account, and the one before each landing. */
export function walkedBlocks(reviews: readonly Review[], index: ReadonlyMap<number, number>, landings: Landings | null = null): number[] {
  const spans = byAccount(reviews).filter(([, all]) => !all.some((r) => r.obs.remote)).flatMap(([account, all]) => cutSpans(all, index, landings?.get(account))).filter((c) => c.reviews.length > 1)
  return [...new Set([...reviews.map((r) => r.block), ...spans.flatMap((c) => c.live.flatMap((o) => landings?.get(c.reviews[0]!.account)?.get(o.block) ?? []).map((b) => b - 1))])].sort((a, b) => a - b)
}

export function samePath(reviews: readonly Review[], ds: Dataset, index: ReadonlyMap<number, number>, vaults: VaultMarkets, known: readonly Known[] = KNOWN, landings: Landings | null = null): LevelC {
  const out: LevelC = { ok: false, spans: [], faults: 0, notRun: [] }
  const id = (o: Op) => `${o.block}|${o.kind}|${o.pool}`
  const names = (ops: readonly Op[]) => ops.map((o) => `${o.kind}|${o.pool}`)
  for (const [account, all] of byAccount(reviews)) {
    if (all.some((r) => r.obs.remote)) {
      out.notRun.push({ account, reviews: all.length, why: 'it has a sleeve on another chain' })
      continue
    }
    for (const c of cutSpans(all, index, landings?.get(account))) {
      const first = c.reviews[0]!
      const last = c.reviews.at(-1)!
      if (c.reviews.length < 2) {
        out.notRun.push({ account, reviews: 1, why: `one review between two cuts (${c.start}; ${c.end})` })
        continue
      }
      const at = (r: Review) => index.get(r.block)!
      const run = (from: number, to: number, seed: World, more: Partial<NonNullable<SimConfig['replay']>> = {}, topUps: Cut['topUps'] = []) =>
        runBacktest(ds, first.policy, { deposit: 1n, from, to, vaults, gas: { priorityFeeWei: PRIORITY_FEE }, capUsdc: first.obs.cap?.capUsdc ?? 0n, topUps, replay: { seed, reviewAt: new Set(), ...more } })
      const worth = (r: Review) => run(at(r), at(r), worldOf(r)).series.value[0]!
      const [start, live] = [worth(first), worth(last)]
      const liveIds = new Set(c.live.map(id))
      // What the last review decided is not known to have landed: neither side acts on it.
      const reviewed = c.reviews.slice(0, -1)
      const walk = (readAt?: ReadonlyMap<number, number>, landAt?: ReadonlyMap<number, number>): Walk => {
        const seen = new Map<number, Observation>()
        const got = run(at(first), at(last), worldOf(first), { reviewAt: new Set(reviewed.map(at)), refuseAt: new Set(c.refuse), ...(readAt ? { readAt } : {}), ...(landAt ? { landAt } : {}), onReview: (i, obs) => void seen.set(i, obs) }, c.topUps)
        const lab = got.ops.filter((o) => o.ok).map((o): Op => ({ kind: o.kind, pool: o.pool, time: o.time, block: o.block }))
        const labIds = new Set(lab.map(id))
        const end = got.series.value.at(-1)! + got.metrics.gas
        const diffBps = live === 0n ? 0 : Number(((end - live) * 1_000_000n) / live) / 100
        const ops = { live: c.live.length, lab: lab.length, sameReview: c.live.filter((o) => labIds.has(id(o))).length, sameOrder: same(names(c.live), names(lab)), onlyLive: c.live.filter((o) => !labIds.has(id(o))), onlyLab: lab.filter((o) => !liveIds.has(id(o))) }
        const ok = ops.onlyLive.length + ops.onlyLab.length === 0 && ops.sameOrder && Math.abs(diffBps) <= END_WITHIN_BPS
        const odd = new Set([...ops.onlyLive, ...ops.onlyLab].map((o) => o.block))
        const n = reviewed.findIndex((r) => odd.has(r.block))
        return { ops, endValue: end.toString(), diffBps, ok, ...(n >= 0 ? { parts: partingOf(reviewed[n]!, n, seen.get(at(reviewed[n]!))!, known) } : {}) }
      }
      const strict = walk()
      const late = strict.ok ? new Map<number, number>() : harvestsReadAt(c, index)
      const next = new Map(c.reviews.slice(1).map((r, k) => [at(c.reviews[k]!), at(r)]))
      const delayed = [...late].some(([h, read]) => read > next.get(h)!) ? walk(late) : undefined
      const landAt = new Map(strict.ok ? [] : c.live.flatMap((o) => {
        const on = index.get((landings?.get(account)?.get(o.block) ?? 0) - 1)
        return on === undefined || on <= index.get(o.block)! ? [] : [[index.get(o.block)!, on] as const]
      }))
      const landed = landAt.size ? { ...walk(late, landAt), known: landAt.size } : undefined
      const fault = strict.ok ? undefined : delayed?.ok ? UNREAD_HARVEST : faultOf(c.reviews, ds, index, vaults, known)
      if (fault) out.faults++
      out.spans.push({ account, policyId: first.policy.policyId, from: first.at, to: last.at, reviews: c.reviews.length, start: c.start, end: c.end, deposits: c.topUps.length, notLanded: c.refuse.length, value: { start: start.toString(), live: live.toString() }, ...strict, ...(fault ? { fault } : {}), ...(delayed ? { delayed } : {}), ...(landed ? { landed } : {}) })
    }
  }
  out.ok = out.spans.some((s) => s.ok) && out.spans.every((s) => s.ok || s.fault)
  return out
}
