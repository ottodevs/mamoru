// otto/mamoru#623, `lab:parity`: the three levels over a recorded log. a: the same input gives the same decision. b: at the
// same block and state the Lab builds the same input. c: from the same start it walks the same path. Accounts are numbers.
import { holdLimits, LIVE_POLICIES, observe, runBacktest, vaultsAt, vaultsOf, type Dataset, type SimConfig, type VaultMarkets, type World } from '../../../packages/backtest/src/index.ts'
import { decide, type Observation } from '../../../packages/decide/src/index.ts'
import { DEFAULT_ENGINE_SETTINGS, policyHash, withEngineSettings, type PolicyVersion } from '../../../packages/policy/src/index.ts'
import { proposalKey } from '../../../packages/scenarios/driver/engine.ts'
import { compareReplay, type ReplayComparison, type Replayed } from '../../release/lib/replay.ts'
import { merge, same, type Diff } from './compare.ts'
import { far, KNOWN, knownOf, type Known } from './known.ts'
import { movedBetween, offBy, proposalsOff, within } from './ops.ts'
import { PRIORITY_FEE, worldOf, type Landings, type Review } from './record.ts'

type Decision = ReturnType<typeof decide>
const outcome = (d: Decision) => ({ kind: d.kind, reason: d.reason, code: d.code, proposal: d.proposal ? proposalKey(d.proposal) : null })
const sameOutcome = (a: Decision, b: Decision) => same(outcome(a), outcome(b))
const sameWhole = (a: Decision, b: Decision) => sameOutcome(a, b) && same(a.proposal, b.proposal)

/** Per account: the reviews read, how many a level compared, and why it left the others out. `ok`: each is in exactly one of the two. */
export type Coverage = { ok: boolean; accounts: { account: number; read: number; compared: number; left: Record<string, number> }[] }

export function coverage(reviews: readonly Review[], compared: ReadonlySet<Review>, left: ReadonlyMap<Review, string>): Coverage {
  const accounts = byAccount(reviews).map(([account, all]) => {
    const why: Record<string, number> = {}
    for (const r of all) if (left.has(r)) why[left.get(r)!] = (why[left.get(r)!] ?? 0) + 1
    return { account, read: all.length, compared: all.filter((r) => compared.has(r)).length, left: why }
  })
  return { ok: reviews.length > 0 && reviews.every((r) => compared.has(r) !== left.has(r)), accounts }
}

/**
 * `whole`: decisions that are the recorded one in every token, amount and tick, by its premise hash. The record has no more
 * of a proposal than that hash, its kind and its pool; why a re-range moves and the range it leaves are in none of the three.
 * `base`: per live policy id, whether the policies recorded under it are the Lab's own once the engine settings are taken off
 * both, and of `actionPolicy` all but its version: the deployed contract's address and limits are what the engine builds an
 * operation with, and `decide` reads none of them.
 */
export type LevelA = { ok: boolean; replay: Omit<ReplayComparison, 'bad' | 'noPolicy'>; whole: number; base: Record<string, boolean>; coverage: Coverage }

const bare = (p: PolicyVersion) => {
  const { actionPolicy, ...rest } = withEngineSettings(p, DEFAULT_ENGINE_SETTINGS)
  return policyHash({ ...rest, ...(actionPolicy ? { actionPolicy: { contractVersion: actionPolicy.contractVersion } } : {}) } as PolicyVersion)
}
export const samePolicy = (a: PolicyVersion, b: PolicyVersion): boolean => bare(a) === bare(b)

export function sameInput(reviews: readonly Review[]): LevelA {
  let whole = 0
  const results = reviews.map((r): Replayed => {
    const record = { v: 1, at: r.at, chainId: r.obs.chainId, account: `#${r.account}`, block: String(r.block), policyHash: r.policyHash, decision: r.decision, obs: null }
    try {
      const got = decide(r.obs, r.policy)
      if (got.premiseHash === r.decision.premiseHash) whole++
      return { record, got: outcome(got) }
    } catch (e) {
      return { record, got: { error: (e as Error).message.slice(0, 200) } }
    }
  })
  const base: Record<string, boolean> = {}
  for (const p of new Map(reviews.map((r) => [r.policyHash, r.policy])).values()) {
    const ours = LIVE_POLICIES[p.policyId]
    if (ours) base[p.policyId] = (base[p.policyId] ?? true) && samePolicy(p, ours)
  }
  const times = reviews.map((r) => Date.parse(r.at))
  const { bad: _b, noPolicy: _n, ...replay } = compareReplay(results, { from: Math.min(...times), to: Math.max(...times) })
  const cover = coverage(reviews, new Set(reviews), new Map())
  return { ok: replay.verdict === 'agree' && whole === reviews.length && Object.values(base).every(Boolean) && cover.ok, replay, whole, base, coverage: cover }
}

/** What the Lab observes at a review, from the account's recorded state and the dataset. */
export function labObservation(r: Review, ds: Dataset, i: number, vaults: VaultMarkets): Observation {
  const w = worldOf(r)
  return observe(ds, i, w, r.policy, PRIORITY_FEE, {
    vaults: vaultsAt(vaults, vaultsOf(r.policy), r.time),
    ...(r.policy.hold ? { holdLimits: holdLimits(r.policy, r.obs.cap?.capUsdc ?? 0n) } : {}),
  })
}

type Changed = { decisions: number; amounts: number }
/** `reviews`: where the entry's fields differ. `decisions`: where the Lab's values of them alone make another decision; `amounts`: the same one, of another size. */
export type FieldRow = Pick<Known, 'paths' | 'why' | 'cost' | 'atMost' | 'ticket'> & { ok: boolean; reviews: number; accounts: number } & Changed
export type LevelB = {
  ok: boolean
  reviews: number
  /** Differences no entry of the table covers, or further off than its bound: how many, by path. */
  unlisted: Record<string, number>
  fields: FieldRow[]
  /** The Lab's whole input against the recorded one. */
  all: Changed
  /** The recorded input with every field the table says costs nothing, together, from the Lab. None may change. */
  free: Changed
  /** The Lab's whole input against the recorded one with only the fields that have a cost from the Lab. None may change. */
  rest: Changed
  coverage: Coverage
}

const OUTSIDE = 'outside the dataset'

export function sameState(reviews: readonly Review[], ds: Dataset, index: ReadonlyMap<number, number>, vaults: VaultMarkets, known: readonly Known[] = KNOWN): LevelB {
  const rows = new Map(known.map(({ paths, why, cost, atMost, ticket }, n) => [known[n]!, { accounts: new Set<number>(), row: { paths, why, ...(cost ? { cost } : {}), ...(atMost ? { atMost } : {}), ...(ticket ? { ticket } : {}), ok: false, reviews: 0, accounts: 0, decisions: 0, amounts: 0 } as FieldRow }]))
  const none = (): Changed => ({ decisions: 0, amounts: 0 })
  const out: LevelB = { ok: false, reviews: 0, unlisted: {}, fields: [], all: none(), free: none(), rest: none(), coverage: { ok: false, accounts: [] } }
  const compared = new Set<Review>()
  const left = new Map<Review, string>()
  for (const r of reviews) {
    const i = index.get(r.block)
    if (i === undefined) {
      left.set(r, OUTSIDE)
      continue
    }
    compared.add(r)
    out.reviews++
    const lab = labObservation(r, ds, i, vaults)
    const diffs: Diff[] = []
    merge(r.obs, lab, () => false, diffs)
    const seen = new Set<Known>()
    for (const d of diffs) {
      const k = knownOf(d, r, known)
      if (k) seen.add(k)
      if (!k || far(d, k)) out.unlisted[d.path] = (out.unlisted[d.path] ?? 0) + 1
    }
    const withLab = (take: (k: Known | undefined) => boolean) => decide(merge(r.obs, lab, (d) => take(knownOf(d, r, known))) as Observation, r.policy)
    const count = (at: Changed, got: Decision, against: Decision) => {
      if (!sameWhole(got, against)) at[sameOutcome(got, against) ? 'amounts' : 'decisions']++
    }
    const live = decide(r.obs, r.policy)
    const whole = decide(lab, r.policy)
    count(out.all, whole, live)
    count(out.free, withLab((k) => k !== undefined && !k.cost), live)
    count(out.rest, whole, withLab((k) => !!k?.cost))
    // Each on its own as well: two that change a decision each way would hide one another.
    for (const k of seen) {
      const x = rows.get(k)!
      x.row.reviews++
      x.accounts.add(r.account)
      count(x.row, withLab((y) => y === k), live)
    }
  }
  const still = (x: Changed, most: Changed = none()) => x.decisions <= most.decisions && x.amounts <= most.amounts
  out.fields = [...rows.values()].map((x) => ({ ...x.row, ok: still(x.row, x.row.atMost), accounts: x.accounts.size })).filter((x) => x.reviews > 0)
  out.coverage = coverage(reviews, compared, left)
  out.ok = out.reviews > 0 && Object.keys(out.unlisted).length === 0 && still(out.free) && still(out.rest) && out.fields.every((f) => f.ok) && out.coverage.ok
  return out
}

/** Level c passes when every span does the same operations at the same reviews and ends within this of the live value. Set before the first run. */
export const END_WITHIN_BPS = 10

export type Op = { kind: string; pool: string; time: number; block: number }
/** An operation of both sides that is not the same one: what of it, and how far off (`offBy`, `proposalsOff`). */
export type Other = Op & { off: Record<string, string> }
/** Where the two paths part: the first review at which one of them does something the other does not, and the fields of the
 * Lab's input there that change the decision each on its own (all that differ and are not free, when none does). `ticket`: of
 * the entry of the table one of them is in. */
export type Parting = { at: string; review: number; live: string; lab: string; by: string[]; ticket?: string }
export type Walk = {
  /** `sameReview`: at the review the live one was. `same`: of those, the same operation: direction, tokens, range and amounts, against what it moved in the live account. */
  ops: { live: number; lab: number; sameReview: number; same: number; sameOrder: boolean; onlyLive: Op[]; onlyLab: Op[]; other: Other[] }
  /** Proposals of the live account that did not land: neither side executes them, and the Lab has to propose the same. */
  notLanded: { live: number; same: number; other: Other[] }
  /** End value of the Lab, raw units of the savings asset with the gas left out, and how far it is from the live one (rounded: `ok` compares the values). */
  endValue: string
  diffBps: number
  /** What each side gained on what the account had and was given, over the span. */
  gainBps: { live: number; lab: number }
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
  /** Raw units of the savings asset, gas left out. */
  value: { start: string; deposited: string; live: string }
  /** What the difference is put down to, for whoever reads it: it never passes the span. */
  ticket?: string
  /** The run again with each harvest unknown to the books for as long as the operator did not know of it (otto/mamoru#626). It
   * never passes a span; one that passes with it is put down to that ticket. */
  delayed?: Walk
  /** That run, with each operation executed on the state right before the block it landed in: of `known` of the live ones, the
   * others at their review. It never passes a span either: it says how much of the difference is when an operation lands. */
  landed?: Walk & { known: number }
} & Walk
export type LevelC = { ok: boolean; spans: Span[]; coverage: Coverage }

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
  const live = decide(r.obs, r.policy)
  const diffs: Diff[] = []
  merge(r.obs, lab, () => false, diffs)
  const paths = [...new Set(diffs.map((d) => d.path))]
  const alone = paths.filter((p) => !sameWhole(decide(merge(r.obs, lab, (d) => d.path === p) as Observation, r.policy), live))
  const by = alone.length ? alone : [...new Set(diffs.filter((d) => (knownOf(d, r, known) ?? { cost: '' }).cost !== undefined).map((d) => d.path))]
  const ticket = diffs.filter((d) => alone.includes(d.path)).map((d) => knownOf(d, r, known)?.ticket).find(Boolean)
  const got = decide(lab, r.policy)
  return { at: r.at, review: n, live: outcome(live).proposal ?? r.decision.reason, lab: outcome(got).proposal ?? got.reason, by, ...(ticket ? { ticket } : {}) }
}

/** The operator learnt of a harvest minutes after it landed. */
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
  const out: LevelC = { ok: false, spans: [], coverage: { ok: false, accounts: [] } }
  const compared = new Set<Review>()
  const left = new Map<Review, string>()
  const id = (o: Op) => `${o.block}|${o.kind}|${o.pool}`
  const names = (ops: readonly Op[]) => ops.map((o) => `${o.kind}|${o.pool}`)
  for (const [account, all] of byAccount(reviews)) {
    if (all.some((r) => r.obs.remote)) {
      for (const r of all) left.set(r, 'the account has a sleeve on another chain')
      continue
    }
    for (const r of all) if (!index.has(r.block)) left.set(r, OUTSIDE)
    for (const c of cutSpans(all, index, landings?.get(account))) {
      const first = c.reviews[0]!
      const last = c.reviews.at(-1)!
      if (c.reviews.length < 2) {
        left.set(first, `one review between two cuts (${c.start}; ${c.end})`)
        continue
      }
      for (const r of c.reviews) compared.add(r)
      const at = (r: Review) => index.get(r.block)!
      const savings = first.policy.savingsAsset
      const slippage = first.policy.execution.slippageBps
      const run = (from: number, to: number, seed: World, more: Partial<NonNullable<SimConfig['replay']>> = {}, topUps: Cut['topUps'] = []) =>
        runBacktest(ds, first.policy, { deposit: 1n, from, to, vaults, gas: { priorityFeeWei: PRIORITY_FEE }, capUsdc: first.obs.cap?.capUsdc ?? 0n, topUps, replay: { seed, reviewAt: new Set(), ...more } })
      const worth = (r: Review) => run(at(r), at(r), worldOf(r)).series.value[0]!
      const [start, live] = [worth(first), worth(last)]
      const deposited = c.topUps.reduce((n, t) => n + t.amount, 0n)
      const gain = (end: bigint) => (start + deposited === 0n ? 0 : Number(((end - start - deposited) * 1_000_000n) / (start + deposited)) / 100)
      const liveIds = new Set(c.live.map(id))
      const place = new Map(c.reviews.map((r, n) => [r.block, n]))
      // What the last review decided is not known to have landed: neither side acts on it.
      const refuse = new Set([...c.refuse, at(last)])
      const walk = (readAt?: ReadonlyMap<number, number>, landAt?: ReadonlyMap<number, number>): Walk => {
        const seen = new Map<number, Observation>()
        const got = run(at(first), at(last), worldOf(first), { reviewAt: new Set(c.reviews.map(at)), refuseAt: refuse, ...(readAt ? { readAt } : {}), ...(landAt ? { landAt } : {}), onReview: (i, obs) => void seen.set(i, obs) }, c.topUps)
        const lab = got.ops.filter((o) => o.ok).map((o): Op => ({ kind: o.kind, pool: o.pool, time: o.time, block: o.block }))
        const labIds = new Set(lab.map(id))
        const labAt = (n: number) => seen.get(at(c.reviews[n]!))!
        const both = c.live.filter((o) => labIds.has(id(o)))
        const other = both.flatMap((o): Other[] => {
          const n = place.get(o.block)!
          const deposit = { token: savings, amount: c.topUps.filter((t) => t.at === at(c.reviews[n + 1]!)).reduce((sum, t) => sum + t.amount, 0n) }
          const off = offBy(movedBetween(c.reviews[n]!.obs, c.reviews[n + 1]!.obs, deposit), movedBetween(labAt(n), labAt(n + 1), deposit), slippage)
          return Object.keys(off).length ? [{ ...o, off }] : []
        })
        const lost = c.reviews.filter((r) => c.refuse.includes(at(r)))
        const lostOther = lost.flatMap((r): Other[] => {
          const [p, o] = [decide(r.obs, r.policy).proposal, seen.get(at(r))!]
          const off = p ? proposalsOff({ p, o: r.obs }, { p: decide(o, r.policy).proposal, o }, slippage) : { proposal: 'not the recorded one' }
          return Object.keys(off).length ? [{ kind: p?.kind ?? r.decision.kind, pool: p?.pool ?? '', time: r.time, block: r.block, off }] : []
        })
        const end = got.series.value.at(-1)! + got.metrics.gas
        const ops = { live: c.live.length, lab: lab.length, sameReview: both.length, same: both.length - other.length, sameOrder: same(names(c.live), names(lab)), onlyLive: c.live.filter((o) => !labIds.has(id(o))), onlyLab: lab.filter((o) => !liveIds.has(id(o))), other }
        const notLanded = { live: lost.length, same: lost.length - lostOther.length, other: lostOther }
        const ok = ops.onlyLive.length + ops.onlyLab.length + other.length + lostOther.length === 0 && within(live, end, END_WITHIN_BPS)
        const odd = new Set([...ops.onlyLive, ...ops.onlyLab, ...other, ...lostOther].map((o) => o.block))
        const n = c.reviews.findIndex((r) => odd.has(r.block))
        return { ops, notLanded, endValue: end.toString(), diffBps: live === 0n ? (end === 0n ? 0 : Number.MAX_SAFE_INTEGER) : Number(((end - live) * 1_000_000n) / live) / 100, gainBps: { live: gain(live), lab: gain(end) }, ok, ...(n >= 0 ? { parts: partingOf(c.reviews[n]!, n, labAt(n), known) } : {}) }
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
      const ticket = strict.ok ? undefined : delayed?.ok ? UNREAD_HARVEST : strict.parts?.ticket
      out.spans.push({ account, policyId: first.policy.policyId, from: first.at, to: last.at, reviews: c.reviews.length, start: c.start, end: c.end, deposits: c.topUps.length, value: { start: start.toString(), deposited: deposited.toString(), live: live.toString() }, ...strict, ...(ticket ? { ticket } : {}), ...(delayed ? { delayed } : {}), ...(landed ? { landed } : {}) })
    }
  }
  out.coverage = coverage(reviews, compared, left)
  out.ok = out.spans.length > 0 && out.spans.every((s) => s.ok) && out.coverage.ok
  return out
}
