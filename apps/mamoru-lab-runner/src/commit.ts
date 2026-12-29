// otto/mamoru#623: which code a result came from, and whether it may say it is production's. The operator's commit is given
// (LAB_OPERATOR_COMMIT), never looked up: a runner that asked for it could not be checked against what was meant.
import { spawnSync } from 'node:child_process'
import { ReasonError } from '@mamoru/domain'
import type { RunResult } from '@mamoru/lab-bench'

const git = (args: string[]): string | null => {
  const r = spawnSync('git', ['--no-optional-locks', '-C', import.meta.dir, ...args], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : null
}

/** The commit of this checkout, `+dirty` when a tracked file differs from it, `unknown` when git cannot say. */
export function checkoutCommit(): string {
  const sha = git(['rev-parse', 'HEAD'])
  const changed = git(['status', '--porcelain', '--untracked-files=no'])
  return !sha || changed === null ? 'unknown' : changed ? `${sha}+dirty` : sha
}

/** What the checkout is at. An object for the tests only: they run from any checkout. */
export const checkout = { now: checkoutCommit }

export type StampedRun = RunResult & { commit: string }

/**
 * The run with the commit its worker ran on. `before`: the checkout as that worker was about to load its code; `after`: as
 * the run came back. Both the same clean commit, or the run is of no commit and is refused. So is a base that names a policy
 * of production (all but `guard`) from any other than the operator's, given whole.
 */
export function stamped(run: RunResult, before: string, after = checkout.now(), operator = process.env.LAB_OPERATOR_COMMIT): StampedRun {
  if (before !== after) throw new ReasonError('LAB_COMMIT_MISMATCH', `the checkout went from ${before} to ${after} while ${run.specKey} ran`)
  if (!/^[0-9a-f]{40}$/.test(before)) throw new ReasonError('LAB_COMMIT_MISMATCH', `${run.specKey} ran on no clean commit: ${before}`)
  if (run.spec.base !== 'guard' && operator !== before) throw new ReasonError('LAB_COMMIT_MISMATCH', `${run.specKey} runs a policy of production: this is ${before}, the operator is ${operator || 'not given (LAB_OPERATOR_COMMIT, 40 hex digits)'}`)
  return { ...run, commit: before }
}
