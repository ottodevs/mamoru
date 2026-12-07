// Reads what lib/ot-gate.ts judges: the labels and the label history of otto/mamoru tickets on Forgejo. Token as tk
// reads it: FORGEJO_TOKEN or ~/.config/forgejo/token.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { LabelEvent, Ticket } from './ot-gate.ts'

const API = 'https://git.ot2.me/api/v1/repos/otto/mamoru'

function token(): string {
  const t = process.env.FORGEJO_TOKEN ?? readFileSync(join(homedir(), '.config/forgejo/token'), 'utf8').trim()
  if (!t) throw new Error('no Forgejo token (FORGEJO_TOKEN or ~/.config/forgejo/token)')
  return t
}

async function get<T>(path: string, auth: string): Promise<T> {
  const r = await fetch(`${API}${path}`, { headers: { Authorization: `token ${auth}` }, signal: AbortSignal.timeout(20_000) })
  if (!r.ok) throw new Error(`HTTP ${r.status} on ${path}`)
  return (await r.json()) as T
}

type RawEvent = { type: string; body?: string; user?: { login: string }; label?: { name: string } }

export async function readTicket(n: number): Promise<Ticket | { number: number; error: string }> {
  try {
    const auth = token()
    const issue = await get<{ labels: { name: string }[] }>(`/issues/${n}`, auth)
    const events: LabelEvent[] = []
    for (let page = 1; page <= 20; page++) {
      const list = await get<RawEvent[]>(`/issues/${n}/timeline?limit=50&page=${page}`, auth)
      for (const e of list)
        if (e.type === 'label' && e.label?.name) events.push({ label: e.label.name, added: e.body === '1', by: e.user?.login ?? '' })
      if (list.length < 50) break
    }
    return { number: n, labels: issue.labels.map((l) => l.name), events }
  } catch (e) {
    return { number: n, error: (e as Error).message }
  }
}
