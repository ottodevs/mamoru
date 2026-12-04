// otto/mamoru#523 phase 1: how far a shadow operator decided what the live one decided over the same window. Pure:
// the runner (operator-shadow.ts) reads both decision logs (apps/mamoru-operator/src/decision-log.ts) and hands the
// lines here. Phase 2 (a deploy policy that acts on the verdict) is not built yet: today the verdict is only reported.

/** One line of a decision log, as the operator writes it. */
export interface DecisionRecord {
  at: string
  chainId: number
  account: string
  block: string
  kind: string
  reason: string
  code?: string
  premiseHash?: string
  proposal: string | null
  held: string | null
  /** Hash of decide's input (decision-log.ts inputHashOf); absent in a log from before it. */
  inputHash?: string
  /** The operator's review period in ms; absent in a log from before it. */
  reviewMs?: number
}

/** A proposal that opened an op on one side (held null) and has no proposal of the same key on the other within the window. */
export interface UnmatchedProposal {
  at: string
  account: string
  chainId: number
  block: string
  proposal: string
}

type Line = Pick<DecisionRecord, 'at' | 'block' | 'kind' | 'reason' | 'proposal' | 'inputHash'>
export interface ReviewDiff {
  account: string
  chainId: number
  live: Line
  shadow: Line
}

export type Verdict = 'agree' | 'diverge' | 'insufficient'

export interface ShadowComparison {
  window: { from: string; to: string }
  liveReviews: number
  shadowReviews: number
  /** Live reviews paired with the nearest shadow review of the same account and chain (PAIR_WINDOW_MS or one review period). */
  pairs: number
  /** Share of the live reviews in the window (those after a live op left out) that found a pair. */
  pairedLivePct: number | null
  /** Pairs with the same kind, reason and proposal. */
  sameDecision: number
  sameDecisionPct: number | null
  /** Pairs that decided differently, both lines (at most DIFFS_KEPT). */
  differing: ReviewDiff[]
  /** Live and shadow reviews with the same input hash and another decision: a build that decides differently on one input. */
  sameInputDifferentDecision: number
  sameInputDiffs: ReviewDiff[]
  /** Secondary: reviews both made at the same account, chain and block, and how many of them decided the same. */
  sameBlock: { pairs: number; same: number }
  /** Reviews left out because they came within AFTER_LIVE_OP_MS after a live proposal for their account. */
  excludedAfterLiveOp: { live: number; shadow: number }
  proposalOnlyLive: UnmatchedProposal[]
  proposalOnlyShadow: UnmatchedProposal[]
  /** Engine errors of the shadow (from its journal): over MAX_SHADOW_ERROR_SHARE of its reviews, the verdict is diverge. */
  shadowErrors: number
  verdict: Verdict
  why: string
}

/** At least this many pairs before anything is concluded. */
export const AGREE_MIN_PAIRS = 30
/** Share of pairs that must decide the same: two reviews seconds apart may see a price move between them. */
export const AGREE_MIN_SAME = 0.97
/** Share of the live reviews (not left out) that must find a pair: a shadow that reviews less is not evidence. */
export const AGREE_MIN_COVERAGE = 0.8
/** Shadow engine errors over this share of its reviews: diverge. */
export const MAX_SHADOW_ERROR_SHARE = 0.1
/** A live review pairs with a shadow review this close, or within one review period when that is longer (Monad: 5 min). */
export const PAIR_WINDOW_MS = 30_000
/** A proposal matches one of the same key on the other side this close in time. */
export const PROPOSAL_WINDOW_MS = 90_000
/**
 * After a live proposal opens an op, the live account has an op in flight and has spent from its hold. A shadow build
 * of boot v3 follows the live state file (SHADOW_FOLLOW_MS, 5 s), so it sees both within seconds of the live save;
 * what is left is the send itself landing on chain while the two read blocks some seconds apart. Reviews of that
 * account (both sides) are left out this long after it. It was 10 min while the shadow ran on a one-time copy.
 */
export const AFTER_LIVE_OP_MS = 2 * 60_000
/**
 * Monad: whether an op has landed is read by each process's own snapshot loop, every 5 min on phases of its own
 * (otto/mamoru#343), so the two sides can disagree about it for up to that long.
 */
export const AFTER_LIVE_OP_MS_BY_UNIT: Readonly<Record<string, number>> = { 'mamoru-operator': AFTER_LIVE_OP_MS, 'mamoru-operator-monad': 6 * 60_000 }

/** What a shadow said on /metrics about following the live state (apps/mamoru-operator/src/shadow.ts FollowStats). */
export type FollowReport = { reloads: number; failures: number; parseFailures?: number; longestGapMs?: number; failingNow?: number; lastAt: string | null; lastError: string | null }

/** The longest a shadow may go without a good take of the live state, anywhere in the run, and still say `agree`. */
export const FOLLOW_MAX_GAP_MS = 60_000

export type FollowGap = { verdict: 'diverge' | 'insufficient'; why: string }

/**
 * Whether a run can say `agree` on how its shadow followed the live state. A shadow of boot v3 takes the live state
 * every 5 s. diverge: the new build could not parse a live state file it read (the build would not load its own state
 * on a restart: a regression in itself). insufficient: it did not say how it followed, was failing at the end, last
 * took the state long before the end, or went over FOLLOW_MAX_GAP_MS without a good take anywhere in the run (fields
 * absent count as failing: an older report is not trusted). Otherwise null.
 */
export function followGap(follow: FollowReport | null, to: number): FollowGap | null {
  if (!follow) return { verdict: 'insufficient', why: 'the shadow did not say how it followed the live state' }
  if (follow.parseFailures === undefined || follow.longestGapMs === undefined || follow.failingNow === undefined) return { verdict: 'insufficient', why: 'the shadow said how it followed the live state without parseFailures, longestGapMs or failingNow' }
  if (follow.parseFailures > 0) return { verdict: 'diverge', why: `the shadow build could not parse the live state ${follow.parseFailures} time(s) (last: ${follow.lastError})` }
  if (follow.failingNow > 0) return { verdict: 'insufficient', why: `the shadow could not read the live state at the end (${follow.failingNow} read(s) in a row: ${follow.lastError})` }
  const last = follow.lastAt ? Date.parse(follow.lastAt) : Number.NaN
  if (!Number.isFinite(last) || to - last > FOLLOW_MAX_GAP_MS / 2) return { verdict: 'insufficient', why: `the shadow last took the live state at ${follow.lastAt ?? 'never'}` }
  if (follow.longestGapMs > FOLLOW_MAX_GAP_MS) return { verdict: 'insufficient', why: `the shadow went ${Math.round(follow.longestGapMs / 1000)} s without the live state (over ${FOLLOW_MAX_GAP_MS / 1000} s)` }
  return null
}
const DIFFS_KEPT = 20

/** The records of a decision log's text; lines that are not a record are counted, never guessed at. */
export function parseDecisionLog(text: string): { records: DecisionRecord[]; bad: number } {
  const records: DecisionRecord[] = []
  let bad = 0
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const r = JSON.parse(raw) as DecisionRecord
      if (typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at)) || typeof r.chainId !== 'number' || typeof r.account !== 'string' || typeof r.block !== 'string' || typeof r.kind !== 'string' || typeof r.reason !== 'string') throw new Error('shape')
      records.push({
        ...r,
        proposal: typeof r.proposal === 'string' ? r.proposal : null,
        held: typeof r.held === 'string' ? r.held : null,
        ...(typeof r.inputHash === 'string' ? { inputHash: r.inputHash } : { inputHash: undefined }),
        ...(typeof r.reviewMs === 'number' && r.reviewMs > 0 ? { reviewMs: r.reviewMs } : { reviewMs: undefined }),
      })
    } catch {
      bad++
    }
  }
  return { records, bad }
}

const t = (r: DecisionRecord) => Date.parse(r.at)
const who = (r: DecisionRecord) => `${r.account}|${r.chainId}`
const same = (a: DecisionRecord, b: DecisionRecord) => a.kind === b.kind && a.reason === b.reason && a.proposal === b.proposal
const line = (r: DecisionRecord): Line => ({ at: r.at, block: r.block, kind: r.kind, reason: r.reason, proposal: r.proposal, ...(r.inputHash ? { inputHash: r.inputHash } : {}) })
const diff = (l: DecisionRecord, s: DecisionRecord): ReviewDiff => ({ account: l.account, chainId: l.chainId, live: line(l), shadow: line(s) })
/** A proposal that would have opened an op: one the review did not hold (REVIEW_DEDUPED, RELAYER_NATIVE_LOW). */
const acting = (r: DecisionRecord): r is DecisionRecord & { proposal: string } => r.proposal !== null && r.held === null

/**
 * A proposal matches one of the same key on the other side within PROPOSAL_WINDOW_MS, or within one review period when
 * either log says it is longer: each side reviews an account on its own phase (Base reviews an account every 15 min,
 * Base shadow of 4 Dec 2026: the shadow proposed a harvest at 09:57, the live one at its next review, 10:05).
 */
function unmatched(mine: DecisionRecord[], theirs: DecisionRecord[]): UnmatchedProposal[] {
  const other = theirs.filter(acting)
  const reach = (p: DecisionRecord, q: DecisionRecord) => Math.max(PROPOSAL_WINDOW_MS, p.reviewMs ?? 0, q.reviewMs ?? 0)
  return mine
    .filter(acting)
    .filter((p) => !other.some((q) => who(q) === who(p) && q.proposal === p.proposal && Math.abs(t(q) - t(p)) <= reach(p, q)))
    .map((p) => ({ at: p.at, account: p.account, chainId: p.chainId, block: p.block, proposal: p.proposal }))
}

/**
 * Compares the live and shadow records inside [from, to] (ms).
 * - Reviews within AFTER_LIVE_OP_MS after a live acting proposal of their account are left out on both sides (counted).
 * - Each remaining live review is paired with the nearest shadow review (any) of the same account and chain within
 *   PAIR_WINDOW_MS, or one review period when the log says it is longer, as many pairs as possible (pairOneToOne); a pair
 *   compares kind, reason and proposal.
 * - Any live and shadow records with the same input hash and another decision, over the whole window (left-out reviews
 *   included), are counted apart: decide is pure, so one is a divergence of the build on its own.
 * - Every acting proposal of either side needs one of the same key on the other within ±PROPOSAL_WINDOW_MS, or one
 *   review period when that is longer.
 * Agree: at least AGREE_MIN_PAIRS pairs (one to one), at least AGREE_MIN_COVERAGE of the live reviews paired, at least
 * AGREE_MIN_SAME of the pairs the same, no same-input divergence, shadow errors within MAX_SHADOW_ERROR_SHARE of its
 * reviews, no unmatched proposal. A same-input divergence or too many errors: diverge whatever else is seen. Too few
 * pairs or too little coverage: insufficient.
 */
export function compareShadow(live: DecisionRecord[], shadow: DecisionRecord[], o: { from: number; to: number; shadowErrors?: number; afterLiveOpMs?: number; /** followGap(): diverge wins over anything but a same-input divergence; insufficient replaces an `agree`. */ followGap?: FollowGap | null }): ShadowComparison {
  const afterOp = o.afterLiveOpMs ?? AFTER_LIVE_OP_MS
  const inWindow = (r: DecisionRecord) => t(r) >= o.from && t(r) <= o.to
  const L0 = live.filter(inWindow)
  const S0 = shadow.filter(inWindow)
  // The live ops of each account, from the whole live log: one opened just before the window still has effects in it.
  const ops = live.filter(acting)
  const afterLiveOp = (r: DecisionRecord) => ops.some((p) => who(p) === who(r) && t(r) > t(p) && t(r) - t(p) <= afterOp)
  const L = L0.filter((r) => !afterLiveOp(r))
  const S = S0.filter((r) => !afterLiveOp(r))

  // Candidates include the shadow reviews left out: the live review that opened an op pairs with the shadow review
  // seconds after it, which is inside its own exclusion. Any other live review there is left out itself.
  // Review of #482, P1 5: one to one; each review is used once, so a few shadow reviews cannot stand in for many live
  // ones. Per account, the most pairs within reach in time order, then the least total distance (pairOneToOne).
  const byWho = new Map<string, DecisionRecord[]>()
  for (const s of S0) byWho.set(who(s), [...(byWho.get(who(s)) ?? []), s])
  const liveByWho = new Map<string, DecisionRecord[]>()
  for (const l of L) liveByWho.set(who(l), [...(liveByWho.get(who(l)) ?? []), l])
  let pairs = 0
  let sameCount = 0
  const differing: ReviewDiff[] = []
  for (const [k, ls] of liveByWho) {
    for (const [l, s] of pairOneToOne(ls, byWho.get(k) ?? [])) {
      pairs++
      if (same(l, s)) sameCount++
      else if (differing.length < DIFFS_KEPT) differing.push(diff(l, s))
    }
  }

  // Review of #482, P1 4: over the whole window, exclusions or not. Decide is pure: an op in flight changes its input,
  // never what it decides for one input.
  const shadowByInput = new Map<string, DecisionRecord[]>()
  for (const s of S0) if (s.inputHash) shadowByInput.set(s.inputHash, [...(shadowByInput.get(s.inputHash) ?? []), s])
  let sameInputDifferent = 0
  const sameInputDiffs: ReviewDiff[] = []
  for (const l of L0) {
    for (const s of (l.inputHash && shadowByInput.get(l.inputHash)) || []) {
      if (who(s) !== who(l) || same(l, s)) continue
      sameInputDifferent++
      if (sameInputDiffs.length < DIFFS_KEPT) sameInputDiffs.push(diff(l, s))
    }
  }

  const blockKey = (r: DecisionRecord) => `${who(r)}|${r.block}`
  const shadowAtBlock = new Map<string, DecisionRecord>()
  for (const s of S) if (!shadowAtBlock.has(blockKey(s))) shadowAtBlock.set(blockKey(s), s)
  const sameBlock = { pairs: 0, same: 0 }
  const seenBlocks = new Set<string>()
  for (const l of L) {
    const s = shadowAtBlock.get(blockKey(l))
    if (!s || seenBlocks.has(blockKey(l))) continue
    seenBlocks.add(blockKey(l))
    sameBlock.pairs++
    if (same(l, s)) sameBlock.same++
  }

  // A proposal kept on one side is matched against every proposal of the other in the window, excluded ones included:
  // the shadow's proposal seconds after the live op it matches is itself inside that op's exclusion.
  const proposalOnlyLive = unmatched(L, S0)
  const proposalOnlyShadow = unmatched(S, L0)
  const pct = pairs ? sameCount / pairs : null
  const coverage = L.length ? pairs / L.length : null
  const errors = o.shadowErrors ?? 0
  let verdict: Verdict
  let why: string
  if (sameInputDifferent > 0) {
    verdict = 'diverge'
    why = `${sameInputDifferent} review(s) with the same input decided differently`
  } else if (o.followGap?.verdict === 'diverge') {
    verdict = 'diverge'
    why = o.followGap.why
  } else if (errors > MAX_SHADOW_ERROR_SHARE * S0.length) {
    // A build that fails more than one review in ten is a regression to report, not a lack of data.
    verdict = 'diverge'
    why = `${errors} shadow engine error(s) over ${S0.length} review(s), over ${MAX_SHADOW_ERROR_SHARE * 100}%`
  } else if (pairs < AGREE_MIN_PAIRS) {
    verdict = 'insufficient'
    why = `${pairs} pair(s), under ${AGREE_MIN_PAIRS}`
  } else if (coverage! < AGREE_MIN_COVERAGE) {
    verdict = 'insufficient'
    why = `${pairs} of ${L.length} live reviews paired (${(coverage! * 100).toFixed(1)}%, under ${AGREE_MIN_COVERAGE * 100}%)`
  } else if (pct! < AGREE_MIN_SAME) {
    verdict = 'diverge'
    why = `${sameCount} of ${pairs} pairs decided the same (${(pct! * 100).toFixed(1)}%, under ${AGREE_MIN_SAME * 100}%)`
  } else if (proposalOnlyLive.length || proposalOnlyShadow.length) {
    verdict = 'diverge'
    why = `proposals on one side only: ${proposalOnlyLive.length} live, ${proposalOnlyShadow.length} shadow`
  } else if (o.followGap) {
    verdict = 'insufficient'
    why = o.followGap.why
  } else {
    verdict = 'agree'
    why = `${sameCount} of ${pairs} pairs decided the same; no same-input divergence; every proposal matched`
  }
  return {
    window: { from: new Date(o.from).toISOString(), to: new Date(o.to).toISOString() },
    liveReviews: L0.length,
    shadowReviews: S0.length,
    pairs,
    pairedLivePct: coverage === null ? null : Math.round(coverage * 10_000) / 100,
    sameDecision: sameCount,
    sameDecisionPct: pct === null ? null : Math.round(pct * 10_000) / 100,
    differing,
    sameInputDifferentDecision: sameInputDifferent,
    sameInputDiffs,
    sameBlock,
    excludedAfterLiveOp: { live: L0.length - L.length, shadow: S0.length - S.length },
    proposalOnlyLive,
    proposalOnlyShadow,
    shadowErrors: o.shadowErrors ?? 0,
    verdict,
    why,
  }
}

/**
 * The pairs of one account's live and shadow reviews: as many as possible, each live review with a shadow review within
 * its reach (PAIR_WINDOW_MS or one review period), in time order, and among those the least total distance. Nearest
 * first was not enough: with reviews every 15 min on phases 7 min apart, taking each nearest pair first left one live
 * review in three without a partner (Base shadow of 4 Dec 2026, 72.5 % paired).
 */
export function pairOneToOne(live: readonly DecisionRecord[], shadow: readonly DecisionRecord[]): [DecisionRecord, DecisionRecord][] {
  const L = [...live].sort((a, b) => t(a) - t(b))
  const S = [...shadow].sort((a, b) => t(a) - t(b))
  const n = L.length
  const m = S.length
  // best[i][j]: [pairs, total distance] over L[i..] and S[j..].
  const best: [number, number][][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => [0, 0] as [number, number]))
  const better = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] < b[1])
  const reach = (l: DecisionRecord) => Math.max(PAIR_WINDOW_MS, l.reviewMs ?? 0)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      let b = best[i + 1]![j]!
      if (better(best[i]![j + 1]!, b)) b = best[i]![j + 1]!
      const d = Math.abs(t(S[j]!) - t(L[i]!))
      if (d <= reach(L[i]!)) {
        const rest = best[i + 1]![j + 1]!
        const take: [number, number] = [rest[0] + 1, rest[1] + d]
        if (better(take, b)) b = take
      }
      best[i]![j] = b
    }
  }
  const out: [DecisionRecord, DecisionRecord][] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    const d = Math.abs(t(S[j]!) - t(L[i]!))
    const rest = best[i + 1]![j + 1]!
    const here = best[i]![j]!
    if (d <= reach(L[i]!) && rest[0] + 1 === here[0] && rest[1] + d === here[1]) {
      out.push([L[i]!, S[j]!])
      i++
      j++
    } else if (best[i + 1]![j]![0] === here[0] && best[i + 1]![j]![1] === here[1]) i++
    else j++
  }
  return out
}

/** Engine errors in a shadow's journal: reviews that threw or failed to observe, and ticks that threw. */
export function shadowErrorsIn(journal: string): number {
  return [...journal.matchAll(/^\[engine [^\]]+\] (review error|tick error|observation failed)/gm)].length
}
