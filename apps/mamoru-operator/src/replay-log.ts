import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Observation } from '@mamoru/decide'
import { policyHash, type PolicyVersion } from '@mamoru/policy'

/**
 * otto/mamoru#523, replay: what each engine review gave `decide` (the observation and the policy) and what it decided,
 * written by the live operator, so the release runner can give the very same input to a candidate build's `decide`
 * and compare (scripts/release/operator-replay.ts). `decide` is pure: on the same input, any other decision is a
 * change of the build, with none of the timing noise of a shadow that reviews at other moments.
 *
 * `replay.log` holds one JSON line per review that reached a decision; the policy of each line is in
 * `replay-policies.log`, one line per policy (by policyHash), written the first time this process uses it. Both are
 * `.log` files: the standby push and the shadow's copy of the state leave them out. Bigints are written as
 * `{"$big":"…"}` (the state file's form), so a reader gets them back as bigints.
 */
export const REPLAY_LOG = 'replay.log'
export const REPLAY_LOG_OLD = 'replay.1.log'
export const REPLAY_POLICIES = 'replay-policies.log'
export const REPLAY_POLICIES_OLD = 'replay-policies.1.log'
/**
 * The policies file holds each distinct policy once (the hashes already in it are read at start, so a restart does not
 * write them again). Past this size it is renamed to one older file and the next lines write their policy again.
 */
export const REPLAY_POLICIES_MAX_BYTES = 8 * 1024 * 1024
/** One older file is kept past this size: two at most on disk. */
export const REPLAY_LOG_MAX_BYTES = 64 * 1024 * 1024
export const REPLAY_VERSION = 1

export type ReplayDecision = { kind: string; reason: string; code: string; premiseHash: string; proposal: string | null }

export type ReplayLine = {
  v: number
  at: string
  chainId: number
  account: string
  block: string
  policyHash: string
  decision: ReplayDecision
  obs: Observation
  /**
   * otto/mamoru#569 (spec 016): the candidate keys the review stepped over because they waited out their backoff
   * (`Decision.skipped`). `decide(obs, policy, { blocked })` with exactly these gives the same decision. Absent: none.
   */
  blocked?: string[]
}

export type ReplayPolicyLine = { v: number; policyHash: string; policy: PolicyVersion }

const BIG = '$big'

export function replayReplacer(_k: string, v: unknown): unknown {
  return typeof v === 'bigint' ? { [BIG]: v.toString() } : v
}

export function replayReviver(_k: string, v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (typeof o[BIG] === 'string' && Object.keys(o).length === 1) return BigInt(o[BIG] as string)
  }
  return v
}

type Fs = { appendFileSync: typeof appendFileSync; statSync: typeof statSync; renameSync: typeof renameSync; readFileSync?: (p: string, enc: 'utf8') => string }

export class ReplayLog {
  /** Lines that could not be written. Writing never breaks a review: a failure is counted and dropped. */
  errors = 0
  private size: number | null = null
  private readonly file: string
  private readonly old: string
  private readonly policies: string
  private readonly policiesOld: string
  private readonly policiesWritten = new Set<string>()

  constructor(
    dir: string,
    private readonly maxBytes = REPLAY_LOG_MAX_BYTES,
    private readonly fs: Fs = { appendFileSync, statSync, renameSync, readFileSync },
    private readonly policiesMaxBytes = REPLAY_POLICIES_MAX_BYTES,
  ) {
    this.file = join(dir, REPLAY_LOG)
    this.old = join(dir, REPLAY_LOG_OLD)
    this.policies = join(dir, REPLAY_POLICIES)
    this.policiesOld = join(dir, REPLAY_POLICIES_OLD)
    // The policies already on file are not written again by this process.
    try {
      for (const raw of (this.fs.readFileSync?.(this.policies, 'utf8') ?? '').split('\n')) {
        const m = /"policyHash":"(0x[0-9a-f]+)"/.exec(raw)
        if (m) this.policiesWritten.add(m[1]!)
      }
    } catch {
      // no file yet
    }
  }

  private writePolicy(hash: string, policy: PolicyVersion): void {
    const text = `${JSON.stringify({ v: REPLAY_VERSION, policyHash: hash, policy } satisfies ReplayPolicyLine, replayReplacer)}\n`
    let size = 0
    try {
      size = this.fs.statSync(this.policies).size
    } catch {
      size = 0
    }
    if (size > 0 && size + text.length > this.policiesMaxBytes) {
      this.fs.renameSync(this.policies, this.policiesOld)
      this.policiesWritten.clear()
    }
    this.fs.appendFileSync(this.policies, text, { mode: 0o600 })
    this.policiesWritten.add(hash)
  }

  append(o: { at: string; chainId: number; account: string; obs: Observation; policy: PolicyVersion; decision: ReplayDecision; blocked?: string[] }): void {
    try {
      const hash = policyHash(o.policy)
      // The policy goes to its file before the line that names it: a reader that has a line can find its policy.
      if (!this.policiesWritten.has(hash)) this.writePolicy(hash, o.policy)
      const line: ReplayLine = { v: REPLAY_VERSION, at: o.at, chainId: o.chainId, account: o.account, block: o.obs.block.number.toString(), policyHash: hash, decision: o.decision, obs: o.obs, ...(o.blocked?.length ? { blocked: o.blocked } : {}) }
      const text = `${JSON.stringify(line, replayReplacer)}\n`
      if (this.size === null) {
        try {
          this.size = this.fs.statSync(this.file).size
        } catch {
          this.size = 0
        }
      }
      if (this.size > 0 && this.size + text.length > this.maxBytes) {
        this.fs.renameSync(this.file, this.old)
        this.size = 0
      }
      this.fs.appendFileSync(this.file, text, { mode: 0o600 })
      this.size += text.length
    } catch {
      this.errors++
      this.size = null
    }
  }
}
