// Ot's OK on work that someone other than Ot asked for (mamorusan-bridge#12, 7 Dec 2026). Ot owns Mamoru's code. A
// request from the Mattermost bot that did not come from Ot is filed as a proposal: the Forgejo ticket gets the label
// `needs-ot`. Nothing tied to such a ticket merges until Ot adds `ot-approved`, and only an `ot-approved` the Forgejo
// user `otto` put on counts: the bot's own account (`mamorusan`) can add labels, so a label alone proves nothing.
// A ticket that ever carried `needs-ot` stays gated after the label comes off, so removing it is not a way around.
//
// Pure here; lib/ot-gate-forgejo.ts reads Forgejo and scripts/release/ot-gate.ts is the command.

export const NEEDS_OT = 'needs-ot'
export const OT_APPROVED = 'ot-approved'
export const OT_LOGIN = 'otto'

/** One label change from the issue timeline, oldest first. */
export type LabelEvent = { label: string; added: boolean; by: string }
/** A Forgejo ticket: `owner/repo#N`. */
export type Ref = { repo: string; number: number }
export type Ticket = Ref & { labels: string[]; events: LabelEvent[] }

export const refName = (r: Ref) => `${r.repo}#${r.number}`

/** Forgejo owners whose `owner/repo#N` shorthand is a ticket; anything else (e.g. GitHub's `ottodevs/...`) needs the link. */
export const FORGEJO_OWNERS = new Set(['otto', 'noema', 'stealth', 'self-sovereign-communication', 'omnix-industries'])

/** Every Forgejo ticket a pull request names in its title or body: `owner/repo#N` or a git.ot2.me issue link, any case
 * (Forgejo names are case-insensitive). Not a bare `#N` (GitHub's own numbers). Sorted, no repeats. */
export function ticketRefs(text: string): Ref[] {
  const out = new Map<string, Ref>()
  const add = (repo: string, n: string) => {
    const r = { repo: repo.toLowerCase(), number: Number(n) }
    out.set(refName(r), r)
  }
  for (const m of text.matchAll(/git\.ot2\.me\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b/gi)) add(m[1]!, m[2]!)
  for (const m of text.matchAll(/(?<![\w/.-])([A-Za-z0-9][\w.-]*)\/([\w.-]+)#(\d+)\b/g))
    if (FORGEJO_OWNERS.has(m[1]!.toLowerCase())) add(`${m[1]}/${m[2]}`, m[3]!)
  return [...out.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number)
}

const is = (a: string, b: string) => a.toLowerCase() === b

/** Ot approved it: `ot-approved` is on the ticket now and its latest change was Ot adding it. */
export function approvedByOt(t: Ticket): boolean {
  if (!t.labels.some((l) => is(l, OT_APPROVED))) return false
  const last = t.events.filter((e) => is(e.label, OT_APPROVED)).at(-1)
  return !!last && last.added && last.by === OT_LOGIN
}

/** Why this ticket cannot reach code yet; undefined when it can. */
export function ticketBlocker(t: Ticket): string | undefined {
  // Any trace of needs-ot gates: a label can only be removed if it was there, whatever the history shows of its add.
  const gated = t.labels.some((l) => is(l, NEEDS_OT)) || t.events.some((e) => is(e.label, NEEDS_OT))
  if (!gated || approvedByOt(t)) return undefined
  const how = t.labels.some((l) => is(l, OT_APPROVED)) ? ' (the ot-approved on it was not put there by otto)' : ''
  return `${refName(t)} waits for Ot's OK: it is a proposal (${NEEDS_OT}) and has no ${OT_APPROVED} from Ot${how}`
}

/** Every reason a pull request cannot merge for lack of Ot's OK: a `needs-ot` label on the pull request itself, no
 * Forgejo ticket named at all (nothing to check, so refused), a ticket gated above, or a ticket that could not be read. */
export function prBlockers(prLabels: string[], tickets: (Ticket | (Ref & { error: string }))[]): string[] {
  const out: string[] = []
  if (prLabels.some((l) => is(l, NEEDS_OT))) out.push(`label ${NEEDS_OT} on the pull request`)
  if (tickets.length === 0) out.push('names no Forgejo ticket (owner/repo#N or a git.ot2.me issue link): Ot\'s OK cannot be checked')
  for (const t of tickets) {
    if ('error' in t) out.push(`cannot read ${refName(t)} to check Ot's OK: ${t.error}`)
    else {
      const why = ticketBlocker(t)
      if (why) out.push(why)
    }
  }
  return out
}
