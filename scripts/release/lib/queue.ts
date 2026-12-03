// The order in which reviewed pull requests merge (otto/mamoru#514). One queue for everything with an APTO on its head:
// automerge takes from it the ones that need no coordinator, a coordinator takes the next one that does. Reordering is
// a label, so anyone can do it from GitHub and every session sees the same order:
//
//   hotfix > p0 > p1 > p2 (no label) > p3, then the oldest APTO first, then the lowest number.
//
// The queue can be closed (a repository variable, not a file on one machine): nothing below the priority it names
// merges on its own until it is opened again. Modelled on bors `treeclosed=<p>` and Prow Tide's blocker label.

export const PRIORITIES = ['hotfix', 'p0', 'p1', 'p2', 'p3'] as const
export type Priority = (typeof PRIORITIES)[number]
export const DEFAULT_PRIORITY: Priority = 'p2'

/** The highest priority among the labels (case-insensitive), p2 when none is a priority. */
export function priorityOf(labels: readonly string[]): Priority {
  const named = labels.map((l) => l.toLowerCase()).filter((l): l is Priority => (PRIORITIES as readonly string[]).includes(l))
  return named.reduce<Priority>((best, p) => (PRIORITIES.indexOf(p) < PRIORITIES.indexOf(best) ? p : best), named[0] ?? DEFAULT_PRIORITY)
}

export type Queued = { number: number; labels: readonly string[]; aptoAt?: string }

/** Queue order: priority, then the oldest APTO (none last), then the lowest number. Does not mutate its input. */
export function order<T extends Queued>(entries: readonly T[]): T[] {
  const at = (e: Queued) => (e.aptoAt && Number.isFinite(Date.parse(e.aptoAt)) ? Date.parse(e.aptoAt) : Number.POSITIVE_INFINITY)
  return [...entries].sort(
    (a, b) => PRIORITIES.indexOf(priorityOf(a.labels)) - PRIORITIES.indexOf(priorityOf(b.labels)) || at(a) - at(b) || a.number - b.number,
  )
}

/** The repository variable that closes the queue. Its value: `<lowest priority still allowed>: <reason>`. */
export const TREE_CLOSED_VAR = 'MAMORU_TREE_CLOSED'
export type Closed = { allow: Priority | 'none'; reason: string }

/** Reads the variable's value. Empty or missing is open. A value that cannot be read closes everything: a typo must not
 * open a queue someone meant to close. */
export function parseClosed(value: string | undefined): Closed | undefined {
  const v = (value ?? '').trim()
  if (v === '') return undefined
  const m = /^(hotfix|p0|p1|p2|p3|none)\s*:\s*(\S[^]*)$/i.exec(v)
  if (!m) return { allow: 'none', reason: `unreadable ${TREE_CLOSED_VAR} value '${v.slice(0, 80)}': closed to everything` }
  return { allow: m[1]!.toLowerCase() as Priority | 'none', reason: m[2]!.trim() }
}

/** Why a pull request may not merge on its own while the queue is closed; undefined when it may. */
export function closedReason(closed: Closed | undefined, labels: readonly string[]): string | undefined {
  if (!closed) return undefined
  const p = priorityOf(labels)
  if (closed.allow !== 'none' && PRIORITIES.indexOf(p) <= PRIORITIES.indexOf(closed.allow)) return undefined
  return `queue closed${closed.allow === 'none' ? '' : ` below ${closed.allow}`}: ${closed.reason}`
}

/** At most this many automatic merges in any 24 hours; a coordinator's merges do not count. */
export const DAILY_CAP = 8

/** How many more automatic merges fit, given the times of the ones already done. */
export function capLeft(mergedAt: readonly string[], now: Date, cap = DAILY_CAP): number {
  const since = now.getTime() - 24 * 3_600_000
  return Math.max(0, cap - mergedAt.filter((t) => Date.parse(t) > since).length)
}
