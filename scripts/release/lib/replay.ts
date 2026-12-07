// otto/mamoru#523, replay: the pure rules of `operator:replay` (operator-replay.ts, replay-worker.ts). The live operator
// writes each review's decide input and decision (apps/mamoru-operator/src/replay-log.ts); a candidate build's `decide`
// is run on the very same inputs and its decisions compared. `decide` is pure, so on one input any other decision is a
// change of the build: no pairing in time, no exclusion after live ops, no threshold under 100 %.

/** Below this many replayed reviews in the window, the run says nothing. */
export const REPLAY_MIN_LINES = 30
/** The replay log line versions this reader understands (replay-log.ts REPLAY_VERSION). */
export const REPLAY_VERSIONS: readonly number[] = [1]
const DIFFS_KEPT = 20

export type ReplayDecision = { kind: string; reason: string; code: string; premiseHash: string; proposal: string | null }
export type ReplayRecord = { v: number; at: string; chainId: number; account: string; block: string; policyHash: string; decision: ReplayDecision; obs: unknown; /** otto/mamoru#569: keys the review stepped over (spec 016); passed back to decide. */ blocked?: string[] }
export type ReplayPolicy = { v: number; policyHash: string; policy: unknown }

const BIG = '$big'
/** The state file's bigint form back to bigints (replay-log.ts replayReplacer). */
export function replayReviver(_k: string, v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (typeof o[BIG] === 'string' && Object.keys(o).length === 1) return BigInt(o[BIG] as string)
  }
  return v
}

/** The records of a replay log's text; lines that are not a record of a known version are counted, never guessed at. */
export function parseReplayLog(text: string): { records: ReplayRecord[]; bad: number } {
  const records: ReplayRecord[] = []
  let bad = 0
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const r = JSON.parse(raw, replayReviver) as ReplayRecord
      const d = r.decision
      if (!REPLAY_VERSIONS.includes(r.v) || typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at)) || typeof r.chainId !== 'number' || typeof r.account !== 'string' || typeof r.policyHash !== 'string' || !r.obs || typeof r.obs !== 'object') throw new Error('shape')
      if (!d || typeof d.kind !== 'string' || typeof d.reason !== 'string' || typeof d.code !== 'string' || (d.proposal !== null && typeof d.proposal !== 'string')) throw new Error('decision')
      records.push(r)
    } catch {
      bad++
    }
  }
  return { records, bad }
}

/** The policies of a replay policies log by hash (the last line of a hash wins; they are the same policy). */
export function parseReplayPolicies(text: string): Map<string, unknown> {
  const out = new Map<string, unknown>()
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue
    try {
      const p = JSON.parse(raw, replayReviver) as ReplayPolicy
      if (REPLAY_VERSIONS.includes(p.v) && typeof p.policyHash === 'string' && p.policy && typeof p.policy === 'object') out.set(p.policyHash, p.policy)
    } catch {
      // a policy line that cannot be read leaves its reviews without a policy: counted there.
    }
  }
  return out
}

/** What the candidate decided on one recorded input, or why it could not. */
export type Replayed = { record: ReplayRecord; got: { kind: string; reason: string; code: string; proposal: string | null } | { error: string } }

export type ReplayDiff = { at: string; account: string; chainId: number; block: string; live: Omit<ReplayDecision, 'premiseHash'>; candidate: Replayed['got'] }

export type ReplayVerdict = 'agree' | 'diverge' | 'insufficient'

export type ReplayComparison = {
  window: { from: string; to: string }
  replayed: number
  same: number
  differing: number
  /** Inputs the candidate's decide threw on (an observation shape it no longer reads, or a crash). */
  threw: number
  /** Recorded inputs whose policy was not in the policies log. */
  noPolicy: number
  /** Lines of the replay log that could not be read. */
  bad: number
  diffs: ReplayDiff[]
  verdict: ReplayVerdict
  why: string
}

/** Same decision: kind, reason, code and the proposal's key. premiseHash is not compared: a refactor may hash otherwise. */
export function sameDecision(live: ReplayDecision, got: Replayed['got']): boolean {
  return !('error' in got) && got.kind === live.kind && got.reason === live.reason && got.code === live.code && got.proposal === live.proposal
}

/**
 * The verdict of a replay. diverge: any input decided otherwise, or one the candidate's decide threw on (the live
 * operator recorded it, so a build that cannot decide on it would fail in production the same way). insufficient: under
 * REPLAY_MIN_LINES replayed reviews, or any recorded input left out (a line that could not be read, a policy not
 * found): a replay that did not see every input cannot say agree. agree: every recorded input decided the same.
 */
export function compareReplay(results: readonly Replayed[], o: { from: number; to: number; noPolicy?: number; bad?: number }): ReplayComparison {
  let same = 0
  let threw = 0
  const diffs: ReplayDiff[] = []
  for (const r of results) {
    if (sameDecision(r.record.decision, r.got)) {
      same++
      continue
    }
    if ('error' in r.got) threw++
    if (diffs.length < DIFFS_KEPT) {
      const { premiseHash: _p, ...live } = r.record.decision
      diffs.push({ at: r.record.at, account: r.record.account, chainId: r.record.chainId, block: r.record.block, live, candidate: r.got })
    }
  }
  const differing = results.length - same
  let verdict: ReplayVerdict
  let why: string
  if (differing > 0) {
    verdict = 'diverge'
    why = `${differing} of ${results.length} recorded inputs decided otherwise${threw ? ` (${threw} where decide threw)` : ''}`
  } else if (results.length < REPLAY_MIN_LINES) {
    verdict = 'insufficient'
    why = `${results.length} recorded input(s) replayed, under ${REPLAY_MIN_LINES}`
  } else if ((o.noPolicy ?? 0) + (o.bad ?? 0) > 0) {
    verdict = 'insufficient'
    why = `recorded inputs left out: ${o.bad ?? 0} line(s) not read, ${o.noPolicy ?? 0} without their policy`
  } else {
    verdict = 'agree'
    why = `all ${results.length} recorded inputs decided the same`
  }
  return { window: { from: new Date(o.from).toISOString(), to: new Date(o.to).toISOString() }, replayed: results.length, same, differing, threw, noPolicy: o.noPolicy ?? 0, bad: o.bad ?? 0, diffs, verdict, why }
}
