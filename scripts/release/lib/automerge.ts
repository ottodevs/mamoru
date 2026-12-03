// Which open pull requests can merge without a coordinator session (otto/mamoru#506). In November the p90 wait between
// the last APTO and the merge was 20 h: a reviewed pull request waited for a session holding the lease. A coordinator
// adds judgment where the merge has to be ordered or followed by something (a D1 number, an operator redeploy, a
// release script, the UI consent of Ot and Rowan); a pull request that needs none of that only needs the merge.
//
// Eligible: open, base main, not a draft, title not WIP, no `hold` label, the latest `bun run review:pr` verdict is
// APTO on the current head and was posted by the repository owner, its deploy notes say "None", and no file it changes
// is one that needs coordination (below). merge-pr.sh still does the rest: rebase, overlap check, signatures, the e2e
// rule and CI on the rebased sha.

/** Files whose change needs a coordinator at merge, with why. */
export const NEEDS_COORDINATOR: { re: RegExp; why: string }[] = [
  { re: /^migrations\//, why: 'D1 migration (numbered at merge)' },
  { re: /^apps\/mamoru-operator\/(?!test\/)/, why: 'operator (redeploy by the coordinator)' },
  { re: /^contracts\//, why: 'contracts' },
  { re: /^packages\/(policy|registry|account|operator-auth|erc4337)\//, why: 'funds, signing or policy package' },
  { re: /^apps\/mamoru-app\/src\/web\//, why: 'app UI (consent of Ot and Rowan)' },
  { re: /^scripts\//, why: 'release tooling' },
  { re: /^\.github\//, why: 'CI configuration' },
  { re: /^inputs\//, why: 'closed spec' },
  { re: /(^|\/)AGENTS\.md$/, why: 'agent rules' },
  { re: /(^|\/)package\.json$|^bun\.lock$/, why: 'dependencies or scripts' },
  { re: /(^|\/)wrangler\.(toml|jsonc?)$/, why: 'Worker configuration' },
]

/** Why the files need a coordinator: one line per reason, empty when they do not. Every path counts, tests included
 * (only the operator rule leaves its own test/ out), and a rename is passed as both its old and new path. */
export function coordinatorReasons(files: string[]): string[] {
  const out = new Set<string>()
  for (const f of files) {
    const hit = NEEDS_COORDINATOR.find((n) => n.re.test(f))
    if (hit) out.add(`${hit.why}: ${f}`)
  }
  return [...out]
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
