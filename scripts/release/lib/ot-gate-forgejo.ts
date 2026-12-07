// Reads what lib/ot-gate.ts judges: the labels and the label history of otto/mamoru tickets on Forgejo. Token as tk
// reads it: FORGEJO_TOKEN or ~/.config/forgejo/token. Fails closed: an HTTP error, an unexpected shape or a timeline
// that could not be read to its end returns an error, which prBlockers turns into a blocker.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { LabelEvent, Ref, Ticket } from './ot-gate.ts'

const API = 'https://git.ot2.me/api/v1/repos'
export const PAGE = 50
/** 10,000 events. A ticket with more is refused rather than judged on part of its history. */
export const MAX_PAGES = 200

type Failed = Ref & { error: string }

/** Pure: a ticket from the issue JSON and the timeline pages, oldest first. The history counts as complete only when the
 * last page read is empty: a short page is not the end (the server can cap the page size or drop rows it does not
 * render). Refuses an unexpected shape too. */
export function ticketFromPages(ref: Ref, issue: unknown, pages: unknown[]): Ticket | Failed {
  const n = ref
  const labels = (issue as { labels?: unknown })?.labels
  if (!Array.isArray(labels) || !labels.every((l) => typeof (l as { name?: unknown })?.name === 'string'))
    return { ...n, error: 'unexpected issue shape (labels)' }
  if (pages.length === 0) return { ...n, error: 'no timeline read' }
  const events: LabelEvent[] = []
  for (const page of pages) {
    if (!Array.isArray(page)) return { ...n, error: 'unexpected timeline shape' }
    for (const e of page as { type?: unknown; body?: unknown; user?: { login?: unknown }; label?: { name?: unknown } }[]) {
      if (!e || typeof e !== 'object' || typeof e.type !== 'string') return { ...n, error: 'unexpected timeline event' }
      if (e.type !== 'label') continue
      if (typeof e.label?.name !== 'string' || typeof e.user?.login !== 'string' || (e.body !== '1' && e.body !== ''))
        return { ...n, error: 'unexpected label event' }
      events.push({ label: e.label.name, added: e.body === '1', by: e.user.login })
    }
  }
  if ((pages.at(-1) as unknown[]).length !== 0) return { ...n, error: `timeline not read to its end (${pages.length} pages, the last not empty)` }
  return { ...n, labels: (labels as { name: string }[]).map((l) => l.name), events }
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

export async function readTicket(ref: Ref, fetchJson: (path: string) => Promise<unknown> = (p) => get(p, token())): Promise<Ticket | Failed> {
  try {
    if (!/^[\w.-]+\/[\w.-]+$/.test(ref.repo)) throw new Error(`bad repo ${ref.repo}`)
    const base = `/${ref.repo}/issues/${ref.number}`
    const issue = await fetchJson(base)
    const pages: unknown[] = []
    // Until an empty page: only that proves there is nothing newer.
    for (let page = 1; page <= MAX_PAGES; page++) {
      // Forgejo answers a page past the end with `null`: read as the empty page. Any other non-list is kept, and refused.
      const raw = await fetchJson(`${base}/timeline?limit=${PAGE}&page=${page}`)
      const list = raw === null ? [] : raw
      pages.push(list)
      if (!Array.isArray(list) || list.length === 0) break
    }
    return ticketFromPages(ref, issue, pages)
  } catch (e) {
    return { ...ref, error: (e as Error).message }
  }
}
