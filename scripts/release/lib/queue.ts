// The order in which reviewed pull requests merge (otto/mamoru#514). One queue for everything with an APTO on its head:
// automerge takes from it the ones that need no coordinator, a coordinator takes the next one that does. Reordering is
// a label, so anyone can do it from GitHub and every session sees the same order:
//
//   hotfix > p0 > p1 > p2 (no label) > p3, then the oldest APTO first, then the lowest number.
//
// Labels only order. They never let anything through: every session acts as the same GitHub account, so who put a
// label cannot be told apart. A hotfix or p0 that waits for a coordinator stops automerge behind it, so nothing lands on
// main under a fix that is waiting.
//
// The queue can be closed (a repository variable, the same on every machine, like bors `treeclosed` or Prow Tide's
// blocker label): nothing merges on its own until it is opened again.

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

/** The repository variable that closes the queue. Its value is the reason, in words. */
export const TREE_CLOSED_VAR = 'MAMORU_TREE_CLOSED'
export type Closed = { reason: string }

/**
 * The queue's state from two GitHub answers: the variables endpoint of the repository (proves the token can read them;
 * a missing repository or permission also answers 404, which must not read as "open") and the lookup of the variable.
 * Only a 404 on the lookup, after the endpoint answered, is open. Anything else throws.
 */
export function closedFromApi(endpoint: { ok: boolean; stderr: string }, lookup: { ok: boolean; stdout: string; stderr: string }): Closed | undefined {
  if (!endpoint.ok) throw new Error(`cannot read the repository variables: ${endpoint.stderr.trim()}`)
  if (!lookup.ok) {
    if (/\(HTTP 404\)/.test(lookup.stderr)) return undefined
    throw new Error(`cannot read ${TREE_CLOSED_VAR}: ${lookup.stderr.trim()}`)
  }
  const v = JSON.parse(lookup.stdout) as { name?: string; value?: string }
  if (v.name !== TREE_CLOSED_VAR) throw new Error(`unexpected answer for ${TREE_CLOSED_VAR}`)
  return { reason: (v.value ?? '').trim() || '(no reason given)' }
}

export function closedReason(closed: Closed | undefined): string | undefined {
  return closed ? `queue closed: ${closed.reason}` : undefined
}

/** Priorities that stop automerge behind them while they wait for a coordinator. */
export const URGENT: readonly Priority[] = ['hotfix', 'p0']

/** At most this many automatic merges in any 24 hours; a coordinator's merges do not count. */
export const DAILY_CAP = 8

/** How many more automatic merges fit, given the times of the ones already done. */
export function capLeft(mergedAt: readonly string[], now: Date, cap = DAILY_CAP): number {
  const since = now.getTime() - 24 * 3_600_000
  return Math.max(0, cap - mergedAt.filter((t) => Date.parse(t) > since).length)
}

/** The entries automerge may take, in queue order: the ones `auto` accepts, up to the first hotfix or p0 that needs a
 * coordinator (it goes first, and nothing should land on main under it while it waits). */
export function takeable<T extends Queued>(queue: readonly T[], auto: (e: T) => boolean): T[] {
  const out: T[] = []
  for (const e of queue) {
    if (auto(e)) out.push(e)
    else if (URGENT.includes(priorityOf(e.labels))) break
  }
  return out
}
