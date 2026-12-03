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
}

/** A proposal that opened an op on one side (held null) and has no proposal of the same key on the other within the window. */
export interface UnmatchedProposal {
  at: string
  account: string
  chainId: number
  block: string
  proposal: string
}

export interface ReviewDiff {
  account: string
  chainId: number
  block: string
  live: Pick<DecisionRecord, 'kind' | 'reason' | 'proposal'>
  shadow: Pick<DecisionRecord, 'kind' | 'reason' | 'proposal'>
}

export type Verdict = 'agree' | 'diverge' | 'insufficient'

export interface ShadowComparison {
  window: { from: string; to: string }
  liveReviews: number
  shadowReviews: number
  /** Reviews both made on the same account, chain and block. */
  matchedReviews: number
  /** Matched reviews with the same kind, reason and proposal. */
  sameDecision: number
  sameDecisionPct: number | null
  /** The first matched reviews that differ (at most DIFFS_KEPT), for a reader to start from. */
  differing: ReviewDiff[]
  proposalOnlyLive: UnmatchedProposal[]
  proposalOnlyShadow: UnmatchedProposal[]
  /** Engine errors of the shadow (from its log or /metrics): reported, not part of the verdict in phase 1. */
  shadowErrors: number
  verdict: Verdict
  why: string
}

/** At least this many matched reviews before anything is concluded. */
export const AGREE_MIN_MATCHED = 30
/** Share of matched reviews that must decide the same. */
export const AGREE_MIN_SAME = 0.99
/** A proposal matches one of the same key on the other side this close in time (the two review on their own clocks). */
export const PROPOSAL_WINDOW_MS = 90_000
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
      records.push({ ...r, proposal: typeof r.proposal === 'string' ? r.proposal : null, held: typeof r.held === 'string' ? r.held : null })
    } catch {
      bad++
    }
  }
  return { records, bad }
}

const reviewKey = (r: DecisionRecord) => `${r.account}|${r.chainId}|${r.block}`
const same = (a: DecisionRecord, b: DecisionRecord) => a.kind === b.kind && a.reason === b.reason && a.proposal === b.proposal
/** A proposal that would have opened an op: one the review did not hold (REVIEW_DEDUPED, RELAYER_NATIVE_LOW). */
const acting = (r: DecisionRecord): r is DecisionRecord & { proposal: string } => r.proposal !== null && r.held === null

function unmatched(mine: DecisionRecord[], theirs: DecisionRecord[], windowMs: number): UnmatchedProposal[] {
  const other = theirs.filter(acting)
  return mine.filter(acting).filter((p) => {
    const t = Date.parse(p.at)
    return !other.some((q) => q.account === p.account && q.chainId === p.chainId && q.proposal === p.proposal && Math.abs(Date.parse(q.at) - t) <= windowMs)
  }).map((p) => ({ at: p.at, account: p.account, chainId: p.chainId, block: p.block, proposal: p.proposal! }))
}

/**
 * Compares the live and shadow records inside [from, to] (ms). Reviews are paired on exact (account, chainId, block);
 * a block reviewed twice on one side counts its first record. Every acting proposal of either side must have one of the
 * same key on the other within ±PROPOSAL_WINDOW_MS (proposals are matched by time, not block: the two operators review
 * on their own schedules). Agree: at least AGREE_MIN_MATCHED matched reviews, at least AGREE_MIN_SAME of them the same,
 * no unmatched proposal on either side. Fewer matched reviews: insufficient, whatever else is seen.
 */
export function compareShadow(live: DecisionRecord[], shadow: DecisionRecord[], o: { from: number; to: number; shadowErrors?: number }): ShadowComparison {
  const inWindow = (r: DecisionRecord) => {
    const t = Date.parse(r.at)
    return t >= o.from && t <= o.to
  }
  const L = live.filter(inWindow)
  const S = shadow.filter(inWindow)
  const firstOf = (rs: DecisionRecord[]) => {
    const m = new Map<string, DecisionRecord>()
    for (const r of rs) if (!m.has(reviewKey(r))) m.set(reviewKey(r), r)
    return m
  }
  const lByKey = firstOf(L)
  const sByKey = firstOf(S)
  let matched = 0
  let sameCount = 0
  const differing: ReviewDiff[] = []
  for (const [k, l] of lByKey) {
    const s = sByKey.get(k)
    if (!s) continue
    matched++
    if (same(l, s)) sameCount++
    else if (differing.length < DIFFS_KEPT) differing.push({ account: l.account, chainId: l.chainId, block: l.block, live: { kind: l.kind, reason: l.reason, proposal: l.proposal }, shadow: { kind: s.kind, reason: s.reason, proposal: s.proposal } })
  }
  const proposalOnlyLive = unmatched(L, S, PROPOSAL_WINDOW_MS)
  const proposalOnlyShadow = unmatched(S, L, PROPOSAL_WINDOW_MS)
  const pct = matched ? sameCount / matched : null
  let verdict: Verdict
  let why: string
  if (matched < AGREE_MIN_MATCHED) {
    verdict = 'insufficient'
    why = `${matched} matched review(s), under ${AGREE_MIN_MATCHED}`
  } else if (pct! < AGREE_MIN_SAME) {
    verdict = 'diverge'
    why = `${sameCount} of ${matched} matched reviews decided the same (${(pct! * 100).toFixed(1)}%, under ${AGREE_MIN_SAME * 100}%)`
  } else if (proposalOnlyLive.length || proposalOnlyShadow.length) {
    verdict = 'diverge'
    why = `proposals on one side only: ${proposalOnlyLive.length} live, ${proposalOnlyShadow.length} shadow`
  } else {
    verdict = 'agree'
    why = `${sameCount} of ${matched} matched reviews decided the same; every proposal matched`
  }
  return {
    window: { from: new Date(o.from).toISOString(), to: new Date(o.to).toISOString() },
    liveReviews: L.length,
    shadowReviews: S.length,
    matchedReviews: matched,
    sameDecision: sameCount,
    sameDecisionPct: pct === null ? null : Math.round(pct * 10_000) / 100,
    differing,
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
