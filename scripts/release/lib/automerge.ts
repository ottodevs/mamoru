// Which open pull requests can merge without a coordinator session (otto/mamoru#506). In November the p90 wait between
// the last APTO and the merge was 20 h: a reviewed pull request waited for a session holding the lease. A coordinator
// adds judgment where the merge has to be ordered or followed by something (a D1 number, an operator redeploy, a
// release script, the UI consent of Ot and Rowan); a pull request that needs none of that only needs the merge.
//
// Eligible: open, base main, not a draft, title not WIP, no `hold` label, the latest `bun run review:pr` verdict is
// APTO on the current head and was posted by the repository owner, its deploy notes say "None", every file it
// changes is T1 (lib/risk-tier.ts), and no ticket it names waits for Ot's OK (lib/ot-gate.ts). merge-pr.sh still does the rest: rebase, overlap check, signatures, the e2e rule
// and CI on the rebased sha.
import { tierOf } from './risk-tier.ts'
import { closedReason, type Closed } from './queue.ts'

/** Files a pull request changes that are T3 (lib/risk-tier.ts): one line each, empty when every file is T1. A
 * rename is passed as both its old and new path. */
export function coordinatorReasons(files: string[]): string[] {
  return files.filter((f) => tierOf(f) === 3).map((f) => `needs a coordinator: ${f}`)
}

export type Comment = { author: string; body: string; at?: string }

/** The latest verdict review:pr posted, read only from comments by `owner` in the exact format review-pr.ts writes. */
export function latestVerdict(comments: Comment[], owner: string): { verdict: 'APTO' | 'NO-GO'; sha: string; at?: string } | undefined {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!
    if (c.author !== owner) continue
    // Both headers count while old comments are in flight; the newest one wins, whichever format it is.
    const m = /^\*\*Independent review: (APTO|NO-GO)\*\* \((?:merge gate|Codex `[^`]+`), at `([0-9a-f]{7,40})`(?:, via `bun run review:pr`)?\)/.exec(c.body)
    if (m) return { verdict: m[1] as 'APTO' | 'NO-GO', sha: m[2]!, ...(c.at ? { at: c.at } : {}) }
  }
  return undefined
}

/** The "Deploy notes" section of the pull request template says there is nothing to do. */
export function deployNotesNone(body: string): boolean {
  const m = /^##\s+Deploy notes\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(body)
  if (!m) return false
  const text = m[1]!.replace(/<!--[\s\S]*?-->/g, '').trim()
  return /^none\.?$/i.test(text)
}

export type Pr = {
  number: number
  state: string
  title: string
  isDraft: boolean
  baseRefName: string
  headRefOid: string
  labels: string[]
  body: string
  files: string[]
  comments: Comment[]
  /** Reasons from lib/ot-gate.ts (Ot's OK on work someone else asked for); filled by the caller that read Forgejo. */
  otGate?: string[]
}

/** Why this pull request cannot merge without a coordinator; empty when it can. `closed` is the queue's state. */
export function blockers(pr: Pr, owner: string, closed?: Closed): string[] {
  const out: string[] = []
  const shut = closedReason(closed)
  if (shut) out.push(shut)
  if (pr.state !== 'OPEN') out.push(`state ${pr.state}`)
  if (pr.baseRefName !== 'main') out.push(`targets ${pr.baseRefName}, not main`)
  if (pr.isDraft) out.push('draft')
  if (/^\s*\[?wip\b/i.test(pr.title)) out.push('title says WIP')
  if (pr.labels.some((l) => l.toLowerCase() === 'hold')) out.push('label hold')
  const v = latestVerdict(pr.comments, owner)
  if (!v) out.push('no review:pr verdict')
  else if (v.verdict !== 'APTO') out.push('latest verdict NO-GO')
  // The full sha only: a 7-character prefix can be matched by a crafted commit. Verdicts before #506 carry 7 and need a
  // new review:pr run to be eligible.
  else if (v.sha.length !== 40 || v.sha !== pr.headRefOid) out.push(`APTO is on ${v.sha.slice(0, 7)}${v.sha.length !== 40 ? ' (short sha: run review:pr again)' : ''}, head is ${pr.headRefOid.slice(0, 7)}`)
  if (!deployNotesNone(pr.body)) out.push('deploy notes are not "None"')
  if (pr.files.length === 0) out.push('no files')
  out.push(...coordinatorReasons(pr.files))
  out.push(...(pr.otGate ?? []))
  return out
}

/** Every path a unified diff (`git diff --src-prefix=a/ --dst-prefix=b/`) touches, both sides of a rename. Throws on
 * a non-empty diff with no header, so an unreadable diff refuses instead of passing as empty. */
export function diffPaths(diff: string): string[] {
  const out = new Set<string>()
  for (const line of diff.split('\n')) {
    const m = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line)
    if (m) {
      out.add(m[1]!)
      out.add(m[2]!)
    }
  }
  if (out.size === 0 && diff.trim() !== '') throw new Error('automerge: the diff has no `diff --git a/… b/…` header')
  return [...out]
}
