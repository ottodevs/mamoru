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
  /** Engine errors of the shadow (from its log or /metrics): reported, not part of the verdict in phase 1. */
  shadowErrors: number
  verdict: Verdict
  why: string
}

/** At least this many pairs before anything is concluded. */
export const AGREE_MIN_PAIRS = 30
/** Share of pairs that must decide the same: two reviews seconds apart may see a price move between them. */
export const AGREE_MIN_SAME = 0.97
/** A live review pairs with a shadow review this close, or within one review period when that is longer (Monad: 5 min). */
export const PAIR_WINDOW_MS = 30_000
/** A proposal matches one of the same key on the other side this close in time. */
export const PROPOSAL_WINDOW_MS = 90_000
/**
 * After a live proposal opens an op, the live account has an op in flight and has spent from its hold; the shadow sees
 * neither until the chain does. Reviews of that account (both sides) are left out this long after it.
 */
export const AFTER_LIVE_OP_MS = 10 * 60_000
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

function unmatched(mine: DecisionRecord[], theirs: DecisionRecord[]): UnmatchedProposal[] {
  const other = theirs.filter(acting)
  return mine
    .filter(acting)
    .filter((p) => !other.some((q) => who(q) === who(p) && q.proposal === p.proposal && Math.abs(t(q) - t(p)) <= PROPOSAL_WINDOW_MS))
    .map((p) => ({ at: p.at, account: p.account, chainId: p.chainId, block: p.block, proposal: p.proposal }))
}

/**
 * Compares the live and shadow records inside [from, to] (ms).
 * - Reviews within AFTER_LIVE_OP_MS after a live acting proposal of their account are left out on both sides (counted).
 * - Each remaining live review is paired with the nearest shadow review (any) of the same account and chain within
 *   PAIR_WINDOW_MS, or one review period when the log says it is longer; a pair compares kind, reason and proposal.
 * - Any live and shadow records with the same input hash and another decision are counted apart: decide is pure, so one
 *   is a divergence of the build on its own, whatever else is seen.
 * - Every acting proposal of either side needs one of the same key on the other within ±PROPOSAL_WINDOW_MS.
 * Agree: at least AGREE_MIN_PAIRS pairs, at least AGREE_MIN_SAME of them the same, no same-input divergence, no
 * unmatched proposal. Fewer pairs: insufficient, unless a same-input divergence already says diverge.
 */
export function compareShadow(live: DecisionRecord[], shadow: DecisionRecord[], o: { from: number; to: number; shadowErrors?: number; afterLiveOpMs?: number }): ShadowComparison {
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
  const byWho = new Map<string, DecisionRecord[]>()
  for (const s of S0) byWho.set(who(s), [...(byWho.get(who(s)) ?? []), s])
  let pairs = 0
  let sameCount = 0
  const differing: ReviewDiff[] = []
  for (const l of L) {
    const reach = Math.max(PAIR_WINDOW_MS, l.reviewMs ?? 0)
    let best: DecisionRecord | null = null
    for (const s of byWho.get(who(l)) ?? []) {
      const d = Math.abs(t(s) - t(l))
      if (d <= reach && (!best || d < Math.abs(t(best) - t(l)))) best = s
    }
    if (!best) continue
    pairs++
    if (same(l, best)) sameCount++
    else if (differing.length < DIFFS_KEPT) differing.push(diff(l, best))
  }

  const shadowByInput = new Map<string, DecisionRecord[]>()
  for (const s of S) if (s.inputHash) shadowByInput.set(s.inputHash, [...(shadowByInput.get(s.inputHash) ?? []), s])
  let sameInputDifferent = 0
  const sameInputDiffs: ReviewDiff[] = []
  for (const l of L) {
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
  let verdict: Verdict
  let why: string
  if (sameInputDifferent > 0) {
    verdict = 'diverge'
    why = `${sameInputDifferent} review(s) with the same input decided differently`
  } else if (pairs < AGREE_MIN_PAIRS) {
    verdict = 'insufficient'
    why = `${pairs} pair(s), under ${AGREE_MIN_PAIRS}`
  } else if (pct! < AGREE_MIN_SAME) {
    verdict = 'diverge'
    why = `${sameCount} of ${pairs} pairs decided the same (${(pct! * 100).toFixed(1)}%, under ${AGREE_MIN_SAME * 100}%)`
  } else if (proposalOnlyLive.length || proposalOnlyShadow.length) {
    verdict = 'diverge'
    why = `proposals on one side only: ${proposalOnlyLive.length} live, ${proposalOnlyShadow.length} shadow`
  } else {
    verdict = 'agree'
    why = `${sameCount} of ${pairs} pairs decided the same; no same-input divergence; every proposal matched`
  }
  return {
    window: { from: new Date(o.from).toISOString(), to: new Date(o.to).toISOString() },
    liveReviews: L0.length,
    shadowReviews: S0.length,
    pairs,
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

/** Engine errors in a shadow's journal: reviews that threw or failed to observe, and ticks that threw. */
export function shadowErrorsIn(journal: string): number {
  return [...journal.matchAll(/^\[engine [^\]]+\] (review error|tick error|observation failed)/gm)].length
}
