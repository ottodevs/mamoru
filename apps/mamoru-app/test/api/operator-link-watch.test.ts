import { describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { type Alert, type Delivery, DOWN_AFTER_MS, INFLIGHT_MAX_MS, REMIND_EVERY_MS, probeOperator, runOperatorLinkWatch, watchOne } from '../../src/api/operator-link-watch.ts'
import type { Env } from '../../src/api/env.ts'
import type { OperatorFetch } from '../../src/api/yield-ledger.ts'

const T0 = new Date('2026-10-26T08:00:00.000Z')
const at = (ms: number) => new Date(T0.getTime() + ms)
const DOWN = { up: false as const, reason: 'timeout' }
const UP = { up: true as const }

/** `sent` holds the chat text; `edits` the post id each alert asked to rewrite (null = a new post); a delivered alert gets the post id `p<n>` unless it edited one. */
function recorder(deliver = true) {
  const sent: string[] = []
  const edits: (string | null)[] = []
  const nudges: (string | null)[] = []
  const notify = async (a: Alert): Promise<Delivery> => (sent.push(a.chat), edits.push(a.editPostId ?? null), nudges.push(a.nudge ?? null), { delivered: deliver, postId: deliver ? (a.editPostId ?? `p${sent.length}`) : null })
  return { sent, edits, nudges, notify }
}

describe('probeOperator (otto/mamoru#207)', () => {
  const answer = (status: number, body: unknown): OperatorFetch => async () => new Response(JSON.stringify(body), { status })

  test('up on 200 ok with the expected chain', async () => {
    expect(await probeOperator('https://op.example', 8453, answer(200, { ok: true, chainId: 8453 }))).toEqual({ up: true })
  })
  test('down on another chain, a non-200, a not-ok body and a thrown fetch; the reason never carries the URL', async () => {
    expect(await probeOperator('https://op.example', 8453, answer(200, { ok: true, chainId: 143 }))).toEqual({ up: false, reason: 'wrong chain 143' })
    expect(await probeOperator('https://op.example', 8453, answer(530, {}))).toEqual({ up: false, reason: 'http 530' })
    expect(await probeOperator('https://op.example', 8453, answer(200, { ok: false }))).toEqual({ up: false, reason: 'health not ok' })
    const r = await probeOperator('https://secret-tunnel.example', 8453, async () => { throw new Error('connect https://secret-tunnel.example') })
    expect(r).toEqual({ up: false, reason: 'unreachable' })
  })
})

describe('watchOne (otto/mamoru#207)', () => {
  test('a blip shorter than DOWN_AFTER_MS says nothing, down or up', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS - 1))
    await watchOne(db, 8453, UP, r.notify, at(DOWN_AFTER_MS))
    expect(r.sent).toEqual([])
  })

  test('one alert past DOWN_AFTER_MS, a reminder after REMIND_EVERY_MS, one recovery', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS + 10 * 60_000))
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]).toContain('Operador de Base inalcanzable')
    expect(r.sent[0]).toContain('desde hace 15 min')
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    expect(r.sent).toHaveLength(2)
    await watchOne(db, 8453, UP, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 60_000))
    await watchOne(db, 8453, UP, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 120_000))
    expect(r.sent).toHaveLength(3)
    expect(r.sent[2]).toContain('Operador de Base recuperado')
  })

  test('two runs on the same tick (prod and beta) post each transition once', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 143, DOWN, r.notify, at(0))
    await Promise.all([watchOne(db, 143, DOWN, r.notify, at(DOWN_AFTER_MS)), watchOne(db, 143, DOWN, r.notify, at(DOWN_AFTER_MS))])
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]).toContain('Operador de Monad')
    await Promise.all([watchOne(db, 143, UP, r.notify, at(DOWN_AFTER_MS + 60_000)), watchOne(db, 143, UP, r.notify, at(DOWN_AFTER_MS + 60_000))])
    expect(r.sent).toHaveLength(2)
  })

  test('an alert no channel took is retried on the next tick', async () => {
    const db = memoryD1()
    const failing = recorder(false)
    await watchOne(db, 8453, DOWN, failing.notify, at(0))
    await watchOne(db, 8453, DOWN, failing.notify, at(DOWN_AFTER_MS))
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS + 10 * 60_000))
    expect(failing.sent).toHaveLength(1)
    expect(ok.sent).toHaveLength(1)
  })
})

describe('watchOne delivery failures (review of PR #132)', () => {
  test('a "recovered" no channel took is retried on the next healthy tick, once', async () => {
    const db = memoryD1()
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS))
    const failing = recorder(false)
    await watchOne(db, 8453, UP, failing.notify, at(DOWN_AFTER_MS + 60_000))
    expect(failing.sent).toHaveLength(1)
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 120_000))
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 180_000))
    expect(ok.sent).toHaveLength(2)
    expect(ok.sent[1]).toContain('Operador de Base recuperado')
  })

  test('a failed reminder keeps the first delivery: the recovery is still sent and the reminder retried', async () => {
    const db = memoryD1()
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS))
    const failing = recorder(false)
    await watchOne(db, 8453, DOWN, failing.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    expect(failing.sent).toHaveLength(1)
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 10 * 60_000))
    expect(ok.sent).toHaveLength(2)
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 20 * 60_000))
    expect(ok.sent).toHaveLength(3)
    expect(ok.sent[2]).toContain('recuperado')
  })

  test('a failed reminder followed by recovery still sends the recovery', async () => {
    const db = memoryD1()
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS))
    await watchOne(db, 8453, DOWN, recorder(false).notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 60_000))
    expect(ok.sent).toHaveLength(2)
    expect(ok.sent[1]).toContain('recuperado')
  })
})

describe('watchOne races (review round 2 of PR #132)', () => {
  test('a recovery seen while another run is still sending the "down" still produces a "recovered"', async () => {
    const db = memoryD1()
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    // Run A claims the alert; before its send returns, run B sees the operator healthy.
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    // The "down" counts as delivered only when its send returns, so the order in `sent` is the order users see.
    const slow = async (a: Alert): Promise<Delivery> => (await gate, ok.sent.push(a.chat), { delivered: true, postId: 'slow1' })
    const a = watchOne(db, 8453, DOWN, slow, at(DOWN_AFTER_MS))
    await new Promise((r) => setTimeout(r, 0))
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 1))
    expect(ok.sent).toEqual([])
    release()
    await a
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 10 * 60_000))
    expect(ok.sent).toHaveLength(2)
    expect(ok.sent[0]).toContain('inalcanzable')
    expect(ok.sent[1]).toContain('recuperado')
  })

  test('a "down" whose run died mid-send holds a "recovered" back for at most INFLIGHT_MAX_MS', async () => {
    const db = memoryD1()
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    void watchOne(db, 8453, DOWN, () => new Promise<Delivery>(() => {}), at(DOWN_AFTER_MS))
    await new Promise((r) => setTimeout(r, 0))
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 1))
    expect(ok.sent).toEqual([])
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 10 * 60_000))
    expect(ok.sent).toHaveLength(1)
    expect(ok.sent[0]).toContain('recuperado')
  })

  test('a later outage does not replace an undelivered recovery', async () => {
    const db = memoryD1()
    const ok = recorder()
    const failing = recorder(false)
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS))
    await watchOne(db, 8453, UP, failing.notify, at(DOWN_AFTER_MS + 60_000))
    const t1 = DOWN_AFTER_MS + 2 * 60_000
    await watchOne(db, 8453, DOWN, ok.notify, at(t1))
    await watchOne(db, 8453, DOWN, ok.notify, at(t1 + DOWN_AFTER_MS))
    await watchOne(db, 8453, UP, ok.notify, at(t1 + DOWN_AFTER_MS + 60_000))
    const pending = db.raw.query('SELECT recovery_pending FROM operator_link_watch WHERE chain_id = 8453').get() as { recovery_pending: string | null }
    expect(pending.recovery_pending).toBeNull()
    const recovered = ok.sent.filter((t) => t.includes('recuperado'))
    expect(recovered).toHaveLength(1)
    expect(recovered[0]).toContain('empezó hace 33 min')
  })
})

describe('watchOne lost sends (review round 4 of PR #132)', () => {
  test('a run that dies after claiming the first "down" delays it by INFLIGHT_MAX_MS, not REMIND_EVERY_MS', async () => {
    const db = memoryD1()
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    void watchOne(db, 8453, DOWN, () => new Promise<Delivery>(() => {}), at(DOWN_AFTER_MS))
    await new Promise((r) => setTimeout(r, 0))
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS + 10 * 60_000))
    expect(ok.sent).toHaveLength(1)
    expect(ok.sent[0]).toContain('inalcanzable')
  })

  test('no "recovered" when the only "down" in flight during the recovery was not delivered', async () => {
    const db = memoryD1()
    const ok = recorder()
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const a = watchOne(db, 8453, DOWN, async (): Promise<Delivery> => (await gate, { delivered: false }), at(DOWN_AFTER_MS))
    await new Promise((r) => setTimeout(r, 0))
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 1))
    release()
    await a
    await watchOne(db, 8453, UP, ok.notify, at(DOWN_AFTER_MS + 10 * 60_000))
    expect(ok.sent).toEqual([])
  })
})

describe('alert edits instead of new posts (otto/mamoru#525)', () => {
  test('the reminder and the recovery rewrite the first alert; only the first is a new post', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    await watchOne(db, 8453, UP, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 60_000))
    expect(r.edits).toEqual([null, 'p1', 'p1'])
    expect(r.sent[1]).toContain('desde hace 6.3 h')
    expect(r.sent[2]).toStartWith('#### ✅ Operador de Base recuperado')
    const row = db.raw.query('SELECT alert_post_id FROM operator_link_watch WHERE chain_id = 8453').get() as { alert_post_id: string | null }
    expect(row.alert_post_id).toBeNull()
  })

  test('a new outage after a recovery starts a new post', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS))
    await watchOne(db, 8453, UP, r.notify, at(DOWN_AFTER_MS + 60_000))
    const t1 = DOWN_AFTER_MS + 2 * 60_000
    await watchOne(db, 8453, DOWN, r.notify, at(t1))
    await watchOne(db, 8453, DOWN, r.notify, at(t1 + DOWN_AFTER_MS))
    expect(r.edits).toEqual([null, 'p1', null])
  })

  test('the card is compact: at most 8 lines, the ask is last, the heading carries the icon', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS))
    const lines = r.sent[0]!.split('\n')
    expect(lines.length).toBeLessThanOrEqual(8)
    expect(lines[0]).toBe('#### 🔴 Operador de Base inalcanzable · app')
    expect(lines.at(-1)).toStartWith('**Qué necesito de ti:**')
  })

  test('without the alert_post_id column it behaves as before: every alert is a new post', async () => {
    const db = memoryD1()
    db.raw.exec('ALTER TABLE operator_link_watch DROP COLUMN alert_post_id')
    db.raw.exec('ALTER TABLE operator_link_watch DROP COLUMN alert_post_outage')
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    await watchOne(db, 8453, UP, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 60_000))
    expect(r.sent).toHaveLength(3)
    expect(r.edits).toEqual([null, null, null])
  })
})

describe('review round 1 of the alert edits (otto/mamoru#525)', () => {
  test('a card belongs to its outage: a new outage with an older recovery pending never edits the older card', async () => {
    const db = memoryD1()
    const ok = recorder()
    const failing = recorder(false)
    await watchOne(db, 8453, DOWN, ok.notify, at(0))
    await watchOne(db, 8453, DOWN, ok.notify, at(DOWN_AFTER_MS)) // outage A: card p1
    await watchOne(db, 8453, UP, failing.notify, at(DOWN_AFTER_MS + 60_000)) // A's "recovered" lost: pending
    const t1 = DOWN_AFTER_MS + 2 * 60_000
    await watchOne(db, 8453, DOWN, ok.notify, at(t1))
    await watchOne(db, 8453, DOWN, ok.notify, at(t1 + DOWN_AFTER_MS)) // outage B: a new card p2
    await watchOne(db, 8453, DOWN, ok.notify, at(t1 + DOWN_AFTER_MS + REMIND_EVERY_MS)) // B's reminder
    await watchOne(db, 8453, UP, ok.notify, at(t1 + DOWN_AFTER_MS + REMIND_EVERY_MS + 60_000))
    expect(ok.edits).toEqual([null, null, 'p2', 'p2'])
    expect(ok.sent[3]).toContain('recuperado')
    const row = db.raw.query('SELECT alert_post_id, alert_post_outage FROM operator_link_watch WHERE chain_id = 8453').get()
    expect(row).toEqual({ alert_post_id: null, alert_post_outage: null })
  })

  test('the reminder pings: it carries a mention reply; the first alert and the recovery do not', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    await watchOne(db, 8453, UP, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 60_000))
    expect(r.nudges[0]).toBeNull()
    expect(r.nudges[1]).toStartWith('@otto @brais 🔴 El operador de Base sigue inalcanzable')
    expect(r.nudges[2]).toBeNull()
  })

  test('INFLIGHT_MAX_MS covers every call a send can make', () => {
    expect(INFLIGHT_MAX_MS).toBeGreaterThanOrEqual(4 * 8_000 + 60_000)
  })
})

describe('runOperatorLinkWatch (otto/mamoru#207)', () => {
  function world(opts: { patchStatus?: number; patchThrows?: boolean; replyStatus?: number } = {}) {
    const db = memoryD1()
    let baseUp = false
    const posts: { method: string; url: string; body: string }[] = []
    const fetcher: OperatorFetch = async (url, init) => {
      if (url.endsWith('/health')) return !baseUp && url.startsWith('https://base-op') ? new Response('', { status: 530 }) : new Response(JSON.stringify({ ok: true, chainId: url.startsWith('https://base-op') ? 8453 : 143 }))
      posts.push({ method: String(init.method), url, body: String(init.body) })
      if (init.method === 'POST' && opts.replyStatus && String(init.body).includes('"root_id"')) return new Response('{}', { status: opts.replyStatus })
      if (init.method === 'PUT' && opts.patchThrows) throw new DOMException('timed out', 'TimeoutError')
      if (init.method === 'PUT' && opts.patchStatus) return new Response('{}', { status: opts.patchStatus })
      return new Response('{"id":"p1","ok":true}', { status: 200 })
    }
    const env = {
      DB: db,
      OPERATOR_URL: 'https://base-op.trycloudflare.com',
      OPERATOR_URL_143: 'https://monad-op.trycloudflare.com',
      MATTERMOST_URL: 'https://mm.example',
      MATTERMOST_BOT_TOKEN: 'bot',
      MATTERMOST_OPS_CHANNEL_ID: 'ch',
      TELEGRAM_BOT_TOKEN: 'tg',
      TELEGRAM_ALERT_CHAT_ID: '42',
    } as Env
    return { db, posts, env, fetcher, up: () => (baseUp = true) }
  }

  test('probes each configured chain and posts to Mattermost and Telegram without leaking the operator URL', async () => {
    const { db, posts, env, fetcher } = world()
    await runOperatorLinkWatch(env, fetcher, at(0))
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS))
    expect(posts.map((p) => p.url)).toEqual(['https://mm.example/api/v4/posts', 'https://api.telegram.org/bottg/sendMessage'])
    for (const p of posts) {
      expect(p.body).toContain('Base')
      expect(p.body).not.toContain('trycloudflare')
    }
    expect(posts[0]!.body).toContain('Operador de Base inalcanzable')
    expect(posts[1]!.body).toContain('cannot reach the Base operator')
    const rows = db.raw.query('SELECT chain_id, down_since, alert_post_id FROM operator_link_watch ORDER BY chain_id').all()
    expect(rows).toEqual([{ chain_id: 143, down_since: null, alert_post_id: null }, { chain_id: 8453, down_since: T0.toISOString(), alert_post_id: 'p1' }])
  })

  test('the recovery is a PUT on the first post in the chat and a separate message on Telegram', async () => {
    const { posts, env, fetcher, up } = world()
    await runOperatorLinkWatch(env, fetcher, at(0))
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS))
    posts.length = 0
    up()
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS + 60_000))
    expect(posts.map((p) => `${p.method} ${p.url}`)).toEqual(['PUT https://mm.example/api/v4/posts/p1/patch', 'POST https://api.telegram.org/bottg/sendMessage'])
    expect(posts[0]!.body).toContain('✅ Operador de Base recuperado')
    expect(posts[1]!.body).toContain('reaches the Base operator again')
  })

  test('an edit Mattermost refuses (post gone) falls back to a new post', async () => {
    const { posts, env, fetcher, up } = world({ patchStatus: 404 })
    await runOperatorLinkWatch(env, fetcher, at(0))
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS))
    posts.length = 0
    up()
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS + 60_000))
    expect(posts.map((p) => `${p.method} ${p.url}`)).toEqual(['PUT https://mm.example/api/v4/posts/p1/patch', 'POST https://mm.example/api/v4/posts', 'POST https://api.telegram.org/bottg/sendMessage'])
  })

  test('the reminder edits the card and replies in its thread with the mention', async () => {
    const { posts, env, fetcher } = world()
    await runOperatorLinkWatch(env, fetcher, at(0))
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS))
    posts.length = 0
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    expect(posts.map((p) => `${p.method} ${p.url}`)).toEqual(['PUT https://mm.example/api/v4/posts/p1/patch', 'POST https://mm.example/api/v4/posts', 'POST https://api.telegram.org/bottg/sendMessage'])
    const reply = JSON.parse(posts[1]!.body) as { root_id?: string; message: string }
    expect(reply.root_id).toBe('p1')
    expect(reply.message).toStartWith('@otto @brais')
  })

  test('an edit that timed out (it may have landed) adds no second card; the reminder ping still goes', async () => {
    const { posts, env, fetcher } = world({ patchThrows: true })
    await runOperatorLinkWatch(env, fetcher, at(0))
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS))
    posts.length = 0
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    const chat = posts.filter((p) => p.url.startsWith('https://mm.example'))
    expect(chat.map((p) => p.method)).toEqual(['PUT', 'POST'])
    expect((JSON.parse(chat[1]!.body) as { root_id?: string }).root_id).toBe('p1')
  })

  test('a reminder with its card gone posts a new card that carries the mention', async () => {
    const { posts, env, fetcher } = world({ patchStatus: 404 })
    await runOperatorLinkWatch(env, fetcher, at(0))
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS))
    posts.length = 0
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    const card = JSON.parse(posts[1]!.body) as { root_id?: string; message: string }
    expect(card.root_id).toBeUndefined()
    expect(card.message).toStartWith('@otto @brais\n#### 🔴 Operador de Base inalcanzable')
  })

  test('a reminder whose ping fails is not silent: a new card with the mention goes out', async () => {
    const { posts, env, fetcher } = world({ replyStatus: 503 })
    env.TELEGRAM_BOT_TOKEN = undefined as unknown as string
    await runOperatorLinkWatch(env, fetcher, at(0))
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS))
    posts.length = 0
    await runOperatorLinkWatch(env, fetcher, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    expect(posts.map((p) => p.method)).toEqual(['PUT', 'POST', 'POST'])
    const card = JSON.parse(posts[2]!.body) as { root_id?: string; message: string }
    expect(card.root_id).toBeUndefined()
    expect(card.message).toStartWith('@otto @brais\n#### 🔴')
  })

  test('a reminder whose ping and fallback card both fail is not delivered and is retried next tick', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchOne(db, 8453, DOWN, r.notify, at(0))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS))
    const failing = recorder(false)
    await watchOne(db, 8453, DOWN, failing.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS))
    await watchOne(db, 8453, DOWN, r.notify, at(DOWN_AFTER_MS + REMIND_EVERY_MS + 60_000))
    expect(r.nudges.filter(Boolean)).toHaveLength(1)
  })
})
