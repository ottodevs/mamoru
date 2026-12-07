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
export type Ticket = { number: number; labels: string[]; events: LabelEvent[] }

/** The otto/mamoru tickets a pull request body names: `otto/mamoru#N` or a git.ot2.me issue link. Not other repos
 * (`otto/mamoru-astro#N`), not a bare `#N` (GitHub's own numbers). Sorted, no repeats. */
export function ticketRefs(body: string): number[] {
  const out = new Set<number>()
  for (const m of body.matchAll(/(?<![\w/-])otto\/mamoru#(\d+)\b/g)) out.add(Number(m[1]))
  for (const m of body.matchAll(/git\.ot2\.me\/otto\/mamoru\/issues\/(\d+)\b/g)) out.add(Number(m[1]))
  return [...out].sort((a, b) => a - b)
}

/** Ot approved it: `ot-approved` is on the ticket now and its latest change was Ot adding it. */
export function approvedByOt(t: Ticket): boolean {
  if (!t.labels.includes(OT_APPROVED)) return false
  const last = t.events.filter((e) => e.label === OT_APPROVED).at(-1)
  return !!last && last.added && last.by === OT_LOGIN
}

/** Why this ticket cannot reach code yet; undefined when it can. */
export function ticketBlocker(t: Ticket): string | undefined {
  const gated = t.labels.includes(NEEDS_OT) || t.events.some((e) => e.label === NEEDS_OT && e.added)
  if (!gated || approvedByOt(t)) return undefined
  const how = t.labels.includes(OT_APPROVED) ? ' (the ot-approved on it was not put there by otto)' : ''
  return `otto/mamoru#${t.number} waits for Ot's OK: it is a proposal (${NEEDS_OT}) and has no ${OT_APPROVED} from Ot${how}`
}

/** Every reason a pull request cannot merge for lack of Ot's OK: a `needs-ot` label on the pull request itself, a
 * ticket gated above, or a ticket that could not be read (fail closed). */
export function prBlockers(prLabels: string[], tickets: (Ticket | { number: number; error: string })[]): string[] {
  const out: string[] = []
  if (prLabels.some((l) => l.toLowerCase() === NEEDS_OT)) out.push(`label ${NEEDS_OT} on the pull request`)
  for (const t of tickets) {
    if ('error' in t) out.push(`cannot read otto/mamoru#${t.number} to check Ot's OK: ${t.error}`)
    else {
      const why = ticketBlocker(t)
      if (why) out.push(why)
    }
  }
  return out
}
