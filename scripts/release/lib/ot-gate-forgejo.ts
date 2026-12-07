// Reads what lib/ot-gate.ts judges: the labels and the label history of otto/mamoru tickets on Forgejo. Token as tk
// reads it: FORGEJO_TOKEN or ~/.config/forgejo/token. Fails closed: an HTTP error, an unexpected shape or a timeline
// that could not be read to its end returns an error, which prBlockers turns into a blocker.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { LabelEvent, Ticket } from './ot-gate.ts'

const API = 'https://git.ot2.me/api/v1/repos/otto/mamoru'
export const PAGE = 50
/** 10,000 events. A ticket with more is refused rather than judged on part of its history. */
export const MAX_PAGES = 200

type Failed = { number: number; error: string }

/** Pure: a ticket from the issue JSON and the timeline pages, oldest first. Refuses an unexpected shape, and a
 * history whose last page fetched is still full (there may be newer events: a removed approval, an added needs-ot). */
export function ticketFromPages(n: number, issue: unknown, pages: unknown[]): Ticket | Failed {
  const labels = (issue as { labels?: unknown })?.labels
  if (!Array.isArray(labels) || !labels.every((l) => typeof (l as { name?: unknown })?.name === 'string'))
    return { number: n, error: 'unexpected issue shape (labels)' }
  if (pages.length === 0) return { number: n, error: 'no timeline read' }
  const events: LabelEvent[] = []
  for (const page of pages) {
    if (!Array.isArray(page)) return { number: n, error: 'unexpected timeline shape' }
    for (const e of page as { type?: unknown; body?: unknown; user?: { login?: unknown }; label?: { name?: unknown } }[]) {
      if (!e || typeof e !== 'object' || typeof e.type !== 'string') return { number: n, error: 'unexpected timeline event' }
      if (e.type !== 'label') continue
      if (typeof e.label?.name !== 'string' || typeof e.user?.login !== 'string' || (e.body !== '1' && e.body !== ''))
        return { number: n, error: 'unexpected label event' }
      events.push({ label: e.label.name, added: e.body === '1', by: e.user.login })
    }
  }
  if ((pages.at(-1) as unknown[]).length >= PAGE) return { number: n, error: `timeline not read to its end (${pages.length} full pages)` }
  return { number: n, labels: (labels as { name: string }[]).map((l) => l.name), events }
}

function token(): string {
  const t = process.env.FORGEJO_TOKEN ?? readFileSync(join(homedir(), '.config/forgejo/token'), 'utf8').trim()
  if (!t) throw new Error('no Forgejo token (FORGEJO_TOKEN or ~/.config/forgejo/token)')
  return t
}

async function get(path: string, auth: string): Promise<unknown> {
  const r = await fetch(`${API}${path}`, { headers: { Authorization: `token ${auth}` }, signal: AbortSignal.timeout(20_000) })
  if (!r.ok) throw new Error(`HTTP ${r.status} on ${path}`)
  return r.json()
}

export async function readTicket(n: number, fetchJson: (path: string) => Promise<unknown> = (p) => get(p, token())): Promise<Ticket | Failed> {
  try {
    const issue = await fetchJson(`/issues/${n}`)
    const pages: unknown[] = []
    for (let page = 1; page <= MAX_PAGES; page++) {
      const list = await fetchJson(`/issues/${n}/timeline?limit=${PAGE}&page=${page}`)
      pages.push(list)
      if (!Array.isArray(list) || list.length < PAGE) break
    }
    return ticketFromPages(n, issue, pages)
  } catch (e) {
    return { number: n, error: (e as Error).message }
  }
}
