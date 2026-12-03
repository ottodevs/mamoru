// Which open pull requests can merge without a coordinator session (otto/mamoru#506). In November the p90 wait between
// the last APTO and the merge was 20 h: a reviewed pull request waited for a session holding the lease. A coordinator
// adds judgment where the merge has to be ordered or followed by something (a D1 number, an operator redeploy, a
// release script, the UI consent of Ot and Rowan); a pull request that needs none of that only needs the merge.
//
// Eligible: open, base main, not a draft, title not WIP, no `hold` label, the latest `bun run review:pr` verdict is
// APTO on the current head and was posted by the repository owner, its deploy notes say "None", and every file it
// changes is on the allowlist below. merge-pr.sh still does the rest: rebase, overlap check, signatures, the e2e rule
// and CI on the rebased sha.

/** The only paths a pull request may change to merge without a coordinator. An allowlist, not a denylist: code the
 * live operator or the app runs reaches funds through more packages than any list of exclusions keeps up with
 * (decide, rpc, uniswap-v3, domain...). Widening it is a decision recorded on otto/mamoru#83. */
export const AUTOMERGE_PATHS: RegExp[] = [
  // Prose, specs and recorded evidence, minus any file an agent reads as instructions.
  // Markdown only: specs/ also holds scorers and scripts (specs/004-loss-control/results/.../score.ts).
  /^(docs|specs|evidence)\/(?!(.*\/)?(AGENTS|CLAUDE|GEMINI|SKILL)\.md$)(?!(.*\/)?\.)[^]*\.md$/,
  // Operator unit tests: no deployed code imports them, and the e2e harness (e2e-*.ts) is not one of them.
  /^apps\/mamoru-operator\/test\/[^/]+\.test\.ts$/,
  // Not Markdown elsewhere (.github/, .agents/, skills and rule files are Markdown) and no package: backtest reaches
  // the deployed lab runner through lab-bench and lab-agent; any package may.
]

/** Paths outside the allowlist: one line each, empty when all are in. A rename is passed as both its old and new path. */
export function coordinatorReasons(files: string[]): string[] {
  return files.filter((f) => !AUTOMERGE_PATHS.some((re) => re.test(f))).map((f) => `needs a coordinator: ${f}`)
}

export type Comment = { author: string; body: string }

/** The latest verdict review:pr posted, read only from comments by `owner` in the exact format review-pr.ts writes. */
export function latestVerdict(comments: Comment[], owner: string): { verdict: 'APTO' | 'NO-GO'; sha: string } | undefined {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!
    if (c.author !== owner) continue
    const m = /^\*\*Independent review: (APTO|NO-GO)\*\* \(Codex `[^`]+`, at `([0-9a-f]{7,40})`, via `bun run review:pr`\)/.exec(c.body)
    if (m) return { verdict: m[1] as 'APTO' | 'NO-GO', sha: m[2]! }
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
}

/** Why this pull request cannot merge without a coordinator; empty when it can. */
export function blockers(pr: Pr, owner: string): string[] {
  const out: string[] = []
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
