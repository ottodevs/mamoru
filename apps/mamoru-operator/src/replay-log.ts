import { appendFileSync, renameSync, statSync } from 'node:fs'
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

type Fs = { appendFileSync: typeof appendFileSync; statSync: typeof statSync; renameSync: typeof renameSync }

export class ReplayLog {
  /** Lines that could not be written. Writing never breaks a review: a failure is counted and dropped. */
  errors = 0
  private size: number | null = null
  private readonly file: string
  private readonly old: string
  private readonly policies: string
  private readonly policiesWritten = new Set<string>()

  constructor(
    dir: string,
    private readonly maxBytes = REPLAY_LOG_MAX_BYTES,
    private readonly fs: Fs = { appendFileSync, statSync, renameSync },
  ) {
    this.file = join(dir, REPLAY_LOG)
    this.old = join(dir, REPLAY_LOG_OLD)
    this.policies = join(dir, REPLAY_POLICIES)
  }

  append(o: { at: string; chainId: number; account: string; obs: Observation; policy: PolicyVersion; decision: ReplayDecision }): void {
    try {
      const hash = policyHash(o.policy)
      if (!this.policiesWritten.has(hash)) {
        const p: ReplayPolicyLine = { v: REPLAY_VERSION, policyHash: hash, policy: o.policy }
        this.fs.appendFileSync(this.policies, `${JSON.stringify(p, replayReplacer)}\n`, { mode: 0o600 })
        this.policiesWritten.add(hash)
      }
      const line: ReplayLine = { v: REPLAY_VERSION, at: o.at, chainId: o.chainId, account: o.account, block: o.obs.block.number.toString(), policyHash: hash, decision: o.decision, obs: o.obs }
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
