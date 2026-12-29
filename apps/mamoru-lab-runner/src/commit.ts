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

/** What this process started from, and what is there now. An object for the tests only: they run from any checkout. */
export const checkout = { started: checkoutCommit(), now: checkoutCommit }

/**
 * The run with the commit that made it. Refused: a base that names a policy of production (all but `guard`) from any other
 * commit than the operator's, and any run once the checkout moved under this process, whose workers load it at every job.
 */
export function stamped(run: RunResult, operator = process.env.LAB_OPERATOR_COMMIT, own = checkout.started, now = checkout.now()): RunResult & { commit: string } {
  if (now !== own) throw new ReasonError('LAB_COMMIT_MISMATCH', `the checkout went from ${own} to ${now} under this runner: restart it`)
  const same = /^[0-9a-f]{40}$/.test(own) && /^[0-9a-f]{7,40}$/.test(operator ?? '') && own.startsWith(operator!)
  if (run.spec.base !== 'guard' && !same) throw new ReasonError('LAB_COMMIT_MISMATCH', `${run.specKey} runs a policy of production: this is ${own}, the operator is ${operator || 'not given (LAB_OPERATOR_COMMIT)'}`)
  return { ...run, commit: own }
}
