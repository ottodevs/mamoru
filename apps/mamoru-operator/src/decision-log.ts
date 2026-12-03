import { appendFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { keccak256, stringToHex, type Hex } from 'viem'
import { canonicalJson, type Observation } from '@mamoru/decide'
import { policyHash, type PolicyVersion } from '@mamoru/policy'

/**
 * otto/mamoru#523: one line per engine review that reached a decision, written by the live operator and by a shadow
 * alike, so the release runner can compare the two over the same window (scripts/release/lib/shadow-compare.ts).
 * `proposal` is the proposal's kind and pool (the key the engine's backoff uses), never its amounts: two builds that
 * decide the same step at the same block write the same line whatever their sizing reads returned a moment apart.
 */
export type DecisionLine = {
  at: string
  chainId: number
  account: string
  block: string
  kind: string
  reason: string
  code: string
  premiseHash: string
  proposal: string | null
  held: string | null
  /** The input decide was given (`inputHashOf`): two reviews with the same one must decide the same, decide is pure. */
  inputHash: string
  /** The operator's review period, so the comparison pairs reviews within one period of each other. */
  reviewMs: number
}

/**
 * otto/mamoru#523: a hash of decide's input, the observation and the policy hash. The block number and hash and the safe
 * block are left out: decide reads none of them. The block timestamp stays in: decide reads it (session expiry,
 * re-range cooldowns, dwell and return waits, harvest age), so two reviews only share an input hash when they also saw the
 * same second of the chain, in practice the same block.
 */
export function inputHashOf(obs: Observation, policy: PolicyVersion): Hex {
  const { block, safeBlock: _safe, ...rest } = obs
  return keccak256(stringToHex(canonicalJson({ obs: { ...rest, block: { timestamp: block.timestamp } }, policy: policyHash(policy) })))
}

/**
 * `decisions.log` and, past DECISION_LOG_MAX_BYTES, one older `decisions.1.log`. JSON lines under a `.log` name: the
 * standby push (ops/standby/push-bundle.sh) leaves `*.log` out, so a file appended on every review neither travels to the
 * VPS nor keeps its "nothing changed while copying" check from ever passing.
 */
export const DECISION_LOG = 'decisions.log'
export const DECISION_LOG_OLD = 'decisions.1.log'
export const DECISION_LOG_MAX_BYTES = 20 * 1024 * 1024

type Fs = { appendFileSync: typeof appendFileSync; statSync: typeof statSync; renameSync: typeof renameSync }

export class DecisionLog {
  /** Lines that could not be written. Writing the log never breaks a review: a failure is counted (/metrics) and dropped. */
  errors = 0
  private size: number | null = null
  private readonly file: string
  private readonly old: string

  constructor(
    dir: string,
    private readonly maxBytes = DECISION_LOG_MAX_BYTES,
    private readonly fs: Fs = { appendFileSync, statSync, renameSync },
  ) {
    this.file = join(dir, DECISION_LOG)
    this.old = join(dir, DECISION_LOG_OLD)
  }

  append(line: DecisionLine): void {
    try {
      const text = `${JSON.stringify(line)}\n`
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
      // The next write reads the size again: a failed rename or append leaves it unknown.
      this.size = null
    }
  }
}
