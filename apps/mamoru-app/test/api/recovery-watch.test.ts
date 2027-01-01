import { Database } from 'bun:sqlite'
import { describe, expect, spyOn, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAddress } from 'viem'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { remoteAccountKey, v4RemoteAccountKey, v4RemoteFromSpec } from '@mamoru/account/remote'
import type { AccountContext, Address, RemoteSpec } from '@mamoru/domain'
import { monadRegistry } from '@mamoru/registry'
import { accountContext } from '../../src/api/accounts/operator.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { memoryD1 } from './d1.ts'
import { harness, ORIGIN, PASSKEY_A, PASSKEY_B, register, sessionCookie } from './helpers.ts'
import { INFLIGHT_MAX_MS, type Alert, type Delivery } from '../../src/api/operator-link-watch.ts'
import { alertPending, answerHealth, BLIND_AFTER_MS, claimCancelled, parseRecoveries, parseRecoveriesAnswer, pendingRecoveriesOfUser, runRecoveryWatch, storeRecoveries, watchedAsOf, watchHealth } from '../../src/api/recovery-watch.ts'
import type { Env } from '../../src/api/env.ts'
import type { OperatorFetch } from '../../src/api/yield-ledger.ts'

// otto/mamoru#512: the Worker side of the recovery watch. The operator's list is checked field by field; one row per
// request whose status only moves forward; one ops card per request, edited in place when it ends, sent once across the
// two Workers that share D1; the owner's Home reads the pending ones of their own Safes only, behind guardian_recovery.

const T0 = new Date('2026-12-06T10:00:00.000Z')
const MIGRATIONS = join(import.meta.dir, '../../../../migrations/d1')
const at = (ms: number) => new Date(T0.getTime() + ms)
const SAFE = '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a'
const NEW = '0x0202020202020202020202020202020202020202'
const DUE = 1_765_620_000
const SEVEN = '0x088f6cfd8bb1ddb1bb069ccb3fc1a98927d233f2'
const LONG = '0x9bacd92f4687db306d7ded5d4513a51ea05df25b'
const START = DUE - 604_800

const entry = (o: Partial<Record<string, unknown>> = {}) => ({
  accountKey: 'acct-1',
  chainId: 8453,
  safe: SAFE,
  newOwners: [NEW],
  newThreshold: '1',
  executeAfter: String(DUE),
  startedAt: String(START),
  recoveryNonce: '1',
  firstSeenAt: '2026-12-06T09:55:00.000Z',
  status: 'pending',
  ours: false,
  ...o,
})
const parsed = (o: Partial<Record<string, unknown>> = {}) => parseRecoveries({ chainId: 8453, requests: [entry(o)] }, 8453)!

/** Records each alert; delivers with post id `p<n>` unless it edited one. */
function recorder(deliver = true) {
  const sent: Alert[] = []
  const notify = async (a: Alert): Promise<Delivery> => (sent.push(a), { delivered: deliver, postId: deliver ? (a.editPostId ?? `p${sent.length}`) : null })
  return { sent, notify }
}

/** The row that the Worker from before kept of a request, with what it knew of its card. */
const old = (db: ReturnType<typeof memoryD1>, state: string | null, post: string | null, newOwners = [NEW]) =>
  db.raw.query(`INSERT OR REPLACE INTO recovery_requests (chain_id, safe, execute_after, account_key, started_at, new_owners, ours, status, first_seen_at, updated_at, alert_state, alert_post_id) VALUES (8453, ?, ?, 'acct-1', ?, ?, 0, 'pending', 'a', 'b', ?, ?)`).run(SAFE, DUE, START, JSON.stringify(newOwners), state, post)

const row = (db: ReturnType<typeof memoryD1>) => db.raw.query('SELECT status, ended_at, ours, alert_state, alert_post_id, alert_inflight FROM recovery_requests_by_module').all()

describe('parseRecoveries (#512)', () => {
  test('a well-formed answer for this chain is kept, addresses lowercased', () => {
    expect(parsed({ safe: SAFE.toUpperCase().replace('0X', '0x') })).toEqual([
      { accountKey: 'acct-1', chainId: 8453, safe: SAFE, module: SEVEN, newOwners: [NEW], executeAfter: DUE, startedAt: START, status: 'pending', firstSeenAt: '2026-12-06T09:55:00.000Z', endedAt: null, final: false, ours: false, checkedAt: null },
    ])
    // Only an end is for good, and only when it says so.
    const ended = { status: 'cancelled', endedAt: '2026-12-07T10:00:00.000Z' }
    expect([{ ...ended, final: true }, ended, { ...ended, final: 'true' }, { final: true }].map((o) => parsed(o)[0]!.final)).toEqual([true, false, false, false])
  })
  test('another chain, a non-list or a body that is not an object is no answer', () => {
    expect(parseRecoveries({ chainId: 143, requests: [] }, 8453)).toBeNull()
    expect(parseRecoveries({ chainId: 8453, requests: 'x' }, 8453)).toBeNull()
    expect(parseRecoveries(null, 8453)).toBeNull()
  })
  test('an entry with any field off is dropped, the others kept', () => {
    const bad = [
      { safe: 'not-an-address' },
      { newOwners: [] },
      { module: 'x' },
      { module: null },
      { newOwners: ['0x12'] },
      { executeAfter: '-1' },
      { executeAfter: '0' },
      { startedAt: String(DUE + 1) },
      { status: 'done' },
      { status: 'cancelled' }, // ended with no endedAt
      { firstSeenAt: 'yesterday' },
      { ours: 'yes' },
      { chainId: 143 },
      { accountKey: '' },
    ]
    const out = parseRecoveries({ chainId: 8453, requests: [...bad.map((b) => entry(b)), entry()] }, 8453)
    expect(out).toHaveLength(1)
  })
})

describe('storeRecoveries + alertPending (#512)', () => {
  test('one card when a request starts, mentioning who must act; nothing more while it waits', async () => {
    const db = memoryD1()
    const r = recorder()
    await storeRecoveries(db, parsed(), at(0))
    await alertPending(db, r.notify, at(0))
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]!.editPostId ?? null).toBeNull()
    expect(r.sent[0]!.chat).toContain('@otto @rowan')
    expect(r.sent[0]!.chat).toContain('Recuperación NO pedida a Mamoru')
    expect(r.sent[0]!.chat).toContain(`${new Date(DUE * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`)
    expect(r.sent[0]!.chat).toContain(`\`${SAFE}\``)
    expect(row(db)).toEqual([{ status: 'pending', ended_at: null, ours: 0, alert_state: 'pending', alert_post_id: 'p1', alert_inflight: null }])
    // The same request reported again, run after run: no second card.
    for (let i = 1; i <= 3; i++) {
      await storeRecoveries(db, parsed(), at(i * 600_000))
      await alertPending(db, r.notify, at(i * 600_000))
    }
    expect(r.sent).toHaveLength(1)
  })

  test('cancelled: the same card is edited, once; finalized likewise', async () => {
    for (const end of ['cancelled', 'finalized'] as const) {
      const db = memoryD1()
      const r = recorder()
      await storeRecoveries(db, parsed(), at(0))
      await alertPending(db, r.notify, at(0))
      await storeRecoveries(db, parsed({ status: end, endedAt: '2026-12-07T10:00:00.000Z' }), at(600_000))
      await alertPending(db, r.notify, at(600_000))
      await alertPending(db, r.notify, at(1_200_000))
      expect(r.sent).toHaveLength(2)
      expect(r.sent[1]!.editPostId).toBe('p1')
      expect(r.sent[1]!.chat).not.toContain('@otto')
      expect(r.sent[1]!.chat).toContain(end === 'cancelled' ? 'Recuperación cancelada' : 'Recuperación completada')
      expect(row(db)).toEqual([{ status: end, ended_at: '2026-12-07T10:00:00.000Z', ours: 0, alert_state: end, alert_post_id: 'p1', alert_inflight: null }])
    }
  })

  test('otto/mamoru#613: dropped by a reorganization: off the Home and off the pending ones, its card says that nobody cancelled it, and it opens again if it lands again', async () => {
    const h = harness(() => T0)
    const db = h.db as unknown as ReturnType<typeof memoryD1>
    const { accountKey, address } = (await (await register(h, PASSKEY_A)).json()) as { accountKey: string; address: string }
    const { user_id } = db.raw.query('SELECT user_id FROM accounts').get() as { user_id: string }
    const r = recorder()
    const say = async (o: Partial<Record<string, unknown>>, ms: number) => {
      await storeRecoveries(db, parsed({ accountKey, safe: address, ...o }), at(ms))
      await alertPending(db, r.notify, at(ms))
      return [(db.raw.query('SELECT status FROM recovery_requests_by_module').get() as { status: string }).status, (await pendingRecoveriesOfUser(db, user_id)).length, r.sent.length] as unknown[]
    }
    const iso = (ms: number) => at(ms).toISOString()
    expect(await say({ checkedAt: iso(0) }, 0)).toEqual(['pending', 1, 1])
    expect(await say({ status: 'dropped', endedAt: iso(300_000) }, 300_000)).toEqual(['dropped', 0, 2])
    expect([r.sent[1]!.editPostId, r.sent[1]!.chat!.includes('no quedó en la cadena'), /se canceló|cancelada|completada/.test(r.sent[1]!.chat!), r.sent[1]!.telegram!.includes('Nobody cancelled it')]).toEqual(['p1', true, false, true])
    expect(await say({ checkedAt: iso(600_000) }, 600_000)).toEqual(['pending', 1, 3])
    expect(await say({ status: 'cancelled', endedAt: iso(900_000) }, 900_000)).toEqual(['cancelled', 0, 4])
  })

  test('an end whose block is final never moves; ours only goes from 0 to 1', async () => {
    const db = memoryD1()
    await storeRecoveries(db, parsed({ ours: true }), at(0))
    await storeRecoveries(db, parsed({ status: 'cancelled', endedAt: '2026-12-07T10:00:00.000Z', final: true }), at(1))
    const end = { status: 'cancelled', ended_at: '2026-12-07T10:00:00.000Z', ended_final: 1, ours: 1 }
    for (const over of [{ checkedAt: '2026-12-08T10:00:00.000Z' }, { status: 'finalized', endedAt: '2026-12-08T10:00:00.000Z' }, { status: 'cancelled', endedAt: '2026-12-08T10:00:00.000Z' }]) {
      await storeRecoveries(db, parsed(over), at(2))
      expect(db.raw.query('SELECT status, ended_at, ended_final, ours FROM recovery_requests_by_module').get()).toEqual(end)
    }
  })

  test('otto/mamoru#613: an end whose block is not final yet, and a later read that shows it waiting: its row, its notice and its card are open again', async () => {
    const h = harness(() => T0)
    const db = h.db as unknown as ReturnType<typeof memoryD1>
    const res = await register(h, PASSKEY_A)
    const { accountKey, address } = (await res.json()) as { accountKey: string; address: string }
    const { user_id } = db.raw.query('SELECT user_id FROM accounts').get() as { user_id: string }
    const r = recorder()
    const mine = { accountKey, safe: address }
    const say = async (o: Partial<Record<string, unknown>>, ms: number) => {
      await storeRecoveries(db, parsed({ ...mine, ...o }), at(ms))
      await alertPending(db, r.notify, at(ms))
      const { status, ended_at, cancel_claimed_at } = db.raw.query('SELECT status, ended_at, cancel_claimed_at FROM recovery_requests_by_module').get() as Record<string, string | null>
      return [status, ended_at, cancel_claimed_at, (await pendingRecoveriesOfUser(db, user_id)).length, r.sent.length] as unknown[]
    }
    const iso = (ms: number) => at(ms).toISOString()
    expect(await say({ checkedAt: iso(0) }, 0)).toEqual(['pending', null, null, 1, 1])
    db.raw.query('UPDATE recovery_requests_by_module SET cancel_claimed_at = ?').run(iso(100_000))
    expect(await say({ status: 'cancelled', endedAt: iso(300_000) }, 300_000)).toEqual(['cancelled', iso(300_000), iso(100_000), 0, 2])
    // What was read before the end, or with no time, says nothing.
    for (const checkedAt of [iso(300_000), iso(200_000), null]) expect((await say({ checkedAt }, 400_000))[0]).toBe('cancelled')
    expect(await say({ checkedAt: iso(600_000) }, 600_000)).toEqual(['pending', null, null, 1, 3])
    expect([r.sent[2]!.editPostId, r.sent[2]!.chat!.includes('NO pedida')]).toEqual(['p1', true])
    // It ends the other way, and then for good.
    expect(await say({ status: 'finalized', endedAt: iso(900_000), final: true }, 900_000)).toEqual(['finalized', iso(900_000), null, 0, 4])
    expect(await say({ checkedAt: iso(1_200_000) }, 1_200_000)).toEqual(['finalized', iso(900_000), null, 0, 4])
  })

  test('otto/mamoru#613: the card that a Worker from before sent is the one of the request: edited when it ends, never a second one', async () => {
    const db = memoryD1()
    const r = recorder()
    await storeRecoveries(db, parsed(), at(0))
    old(db, 'pending', 'theirs')
    await alertPending(db, r.notify, at(0))
    expect([r.sent.length, row(db)]).toEqual([0, [{ status: 'pending', ended_at: null, ours: 0, alert_state: 'pending', alert_post_id: 'theirs', alert_inflight: null }]])
    await storeRecoveries(db, parsed({ status: 'cancelled', endedAt: '2026-12-07T10:00:00.000Z' }), at(1))
    await alertPending(db, r.notify, at(1))
    expect([r.sent.length, r.sent[0]!.editPostId]).toEqual([1, 'theirs'])
    // It filed the request and sent nothing: this one does.
    db.raw.exec('UPDATE recovery_requests_by_module SET alert_state = NULL, alert_post_id = NULL')
    old(db, null, null)
    await alertPending(db, r.notify, at(2))
    expect([r.sent.length, r.sent[1]!.editPostId ?? null]).toEqual([2, null])
  })

  test('otto/mamoru#613: that card is of a request on the module that Worker knew: one of the same second on another module, or with other new owners, gets its own', async () => {
    const db = memoryD1()
    const r = recorder()
    old(db, 'pending', 'theirs')
    for (const module of [SEVEN, LONG]) await storeRecoveries(db, parsed({ module }), at(0))
    await alertPending(db, r.notify, at(0))
    expect(r.sent.map((a) => a.editPostId ?? null)).toEqual([null])
    expect(db.raw.query('SELECT module, alert_post_id AS card FROM recovery_requests_by_module ORDER BY module').all()).toEqual([{ module: SEVEN, card: 'theirs' }, { module: LONG, card: 'p1' }])
    // Not that request, for all that it is due in the same second.
    const other = memoryD1()
    const o = recorder()
    old(other, 'pending', 'theirs', [SAFE])
    await storeRecoveries(other, parsed(), at(0))
    await alertPending(other, o.notify, at(0))
    expect([o.sent.map((a) => a.editPostId ?? null), other.raw.query('SELECT alert_post_id AS card FROM recovery_requests_by_module').get()]).toEqual([[null], { card: 'p1' }])
  })

  test('otto/mamoru#613: a finalized one is not told as cancelled until that is for good', async () => {
    const db = memoryD1()
    const now = () => db.raw.query('SELECT status, ended_at, ended_final FROM recovery_requests_by_module').get()
    const [first, then] = ['2026-12-07T10:00:00.000Z', '2026-12-07T10:20:00.000Z']
    await storeRecoveries(db, parsed(), at(0))
    await storeRecoveries(db, parsed({ status: 'finalized', endedAt: first }), at(1))
    await storeRecoveries(db, parsed({ status: 'cancelled', endedAt: then }), at(2))
    expect(now()).toEqual({ status: 'finalized', ended_at: first, ended_final: 0 })
    await storeRecoveries(db, parsed({ status: 'cancelled', endedAt: then, final: true }), at(3))
    expect(now()).toEqual({ status: 'cancelled', ended_at: then, ended_final: 1 })
    // The other way round it is taken at once: it is the one its owner has to look at.
    const d = memoryD1()
    await storeRecoveries(d, parsed({ status: 'cancelled', endedAt: first }), at(1))
    await storeRecoveries(d, parsed({ status: 'finalized', endedAt: then }), at(2))
    expect(d.raw.query('SELECT status, ended_final FROM recovery_requests_by_module').get()).toEqual({ status: 'finalized', ended_final: 0 })
  })

  test('a request that ended before any card was delivered gets one card in its end state', async () => {
    const db = memoryD1()
    const r = recorder()
    await storeRecoveries(db, parsed({ status: 'cancelled', endedAt: '2026-12-06T09:59:00.000Z' }), at(0))
    await alertPending(db, r.notify, at(0))
    await alertPending(db, r.notify, at(600_000))
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]!.editPostId ?? null).toBeNull()
    expect(r.sent[0]!.chat).toContain('Recuperación cancelada')
  })

  test('two Workers on the same tick send one card', async () => {
    const db = memoryD1()
    const r = recorder()
    await storeRecoveries(db, parsed(), at(0))
    await Promise.all([alertPending(db, r.notify, at(0)), alertPending(db, r.notify, at(0))])
    expect(r.sent).toHaveLength(1)
  })

  test('nothing delivered: the claim is handed back and the next run sends it; a dead claim is taken over only once stale', async () => {
    const db = memoryD1()
    await storeRecoveries(db, parsed(), at(0))
    const failing = recorder(false)
    await alertPending(db, failing.notify, at(0))
    expect(row(db)).toEqual([expect.objectContaining({ alert_state: null, alert_inflight: null })])
    // A run that died mid-send leaves its claim: the next run waits for it to go stale, then sends.
    db.raw.query('UPDATE recovery_requests_by_module SET alert_inflight = ?').run(at(600_000).toISOString())
    const ok = recorder()
    await alertPending(db, ok.notify, at(600_000 + 1_000))
    expect(ok.sent).toHaveLength(0)
    await alertPending(db, ok.notify, at(600_000 + INFLIGHT_MAX_MS + 1))
    expect(ok.sent).toHaveLength(1)
    expect(row(db)).toEqual([expect.objectContaining({ alert_state: 'pending', alert_post_id: 'p1' })])
  })

  test('otto/mamoru#615: two on one Safe that end in the same second, each on its own module, are two rows with a card each', async () => {
    const db = memoryD1()
    const r = recorder()
    // An operator from before names no module, and knew one.
    for (const module of [undefined, LONG]) await storeRecoveries(db, parsed({ module }), at(0))
    await alertPending(db, r.notify, at(0))
    await storeRecoveries(db, parsed({ module: LONG, status: 'cancelled', endedAt: '2026-12-07T10:00:00.000Z' }), at(600_000))
    await alertPending(db, r.notify, at(600_000))
    expect(r.sent.map((a) => a.editPostId ?? null)).toEqual([null, null, 'p2'])
    expect(db.raw.query('SELECT module, status, alert_post_id AS card FROM recovery_requests_by_module ORDER BY module').all()).toEqual([
      { module: SEVEN, status: 'pending', card: 'p1' },
      { module: LONG, status: 'cancelled', card: 'p2' },
    ])
  })

  test('the start is put right while it waits, once the operator knows the wait of its module; after it ended it stays', async () => {
    const db = memoryD1()
    const start = () => (db.raw.query('SELECT started_at AS at FROM recovery_requests_by_module').get() as { at: number }).at
    await storeRecoveries(db, parsed({ startedAt: String(START + 500) }), at(0))
    await storeRecoveries(db, parsed(), at(1))
    expect(start()).toBe(START)
    await storeRecoveries(db, parsed({ status: 'cancelled', endedAt: at(2).toISOString() }), at(2))
    await storeRecoveries(db, parsed({ startedAt: String(START + 9) }), at(3))
    expect(start()).toBe(START)
  })

  test('the migration takes along what was filed, with its card and its claim, on the 7-day module', () => {
    const dir = join(import.meta.dir, '../../../../migrations/d1')
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    const at = files.findIndex((f) => f.endsWith('_recovery_wait_and_module.sql'))
    const db = new Database(':memory:', { strict: true })
    for (const f of files.slice(0, at)) db.exec(readFileSync(join(dir, f), 'utf8'))
    db.query(`INSERT INTO recovery_requests (chain_id, safe, execute_after, account_key, started_at, new_owners, ours, status, first_seen_at, ended_at, updated_at, checked_at, cancel_claimed_at, alert_state, alert_post_id, alert_inflight) VALUES (8453, ?, ?, 'acct-1', ?, '[]', 1, 'pending', 'a', 'b', 'c', 'd', 'e', 'pending', 'p1', 'f')`).run(SAFE, DUE, START)
    const before = db.query('SELECT * FROM recovery_requests').get() as object
    db.exec(readFileSync(join(dir, files[at]!), 'utf8'))
    expect(db.query('SELECT * FROM recovery_requests_by_module').all()).toEqual([{ ...before, module: SEVEN, ended_final: 0 }])
    expect(db.query('SELECT * FROM recovery_requests').all()).toEqual([before])
  })

  test('a card relayed by Mamoru says so', async () => {
    const db = memoryD1()
    const r = recorder()
    await storeRecoveries(db, parsed({ ours: true }), at(0))
    await alertPending(db, r.notify, at(0))
    expect(r.sent[0]!.chat).toContain('Recuperación iniciada en una cuenta')
    expect(r.sent[0]!.chat).toContain('La pidió el archivo de recuperación desde la app')
  })
})

describe('runRecoveryWatch (#512)', () => {
  test('pulls each configured operator with a signature and alerts; an operator that fails is skipped', async () => {
    const db = memoryD1()
    const calls: { url: string; sig: string | null }[] = []
    const posts: string[] = []
    const fetcher: OperatorFetch = async (url, init) => {
      const u = String(url)
      if (u.startsWith('https://mm.test')) {
        posts.push(String(init?.body))
        return Response.json({ id: `post${posts.length}` })
      }
      calls.push({ url: u, sig: new Headers(init?.headers).get('x-mamoru-sig') })
      if (u.startsWith('https://op143.test')) return new Response('down', { status: 530 })
      return Response.json({ chainId: 8453, generatedAt: T0.toISOString(), passAt: T0.toISOString(), requests: [entry()] })
    }
    const env = { DB: db, OPERATOR_URL: 'https://op8453.test', OPERATOR_URL_143: 'https://op143.test', OPERATOR_SECRET: 's'.repeat(40), MATTERMOST_URL: 'https://mm.test', MATTERMOST_BOT_TOKEN: 't', MATTERMOST_OPS_CHANNEL_ID: 'c' } as unknown as Env
    await runRecoveryWatch(env, fetcher, T0)
    expect(calls.map((c) => c.url)).toEqual(['https://op8453.test/recoveries', 'https://op143.test/recoveries'])
    expect(calls.every((c) => typeof c.sig === 'string' && c.sig.length > 0)).toBe(true)
    expect(posts).toHaveLength(1)
    await runRecoveryWatch(env, fetcher, at(600_000))
    expect(posts).toHaveLength(1)
  })

  test('otto/mamoru#613: the Worker that is told to be quiet stores the requests and sends no card; the other sends one', async () => {
    const db = memoryD1()
    const posts: string[] = []
    const fetcher: OperatorFetch = async (url) => {
      if (String(url).startsWith('https://mm.test')) return posts.push(String(url)), Response.json({ id: `post${posts.length}` })
      return Response.json({ chainId: 8453, generatedAt: T0.toISOString(), passAt: T0.toISOString(), requests: [entry()] })
    }
    const env = { DB: db, OPERATOR_URL: 'https://op8453.test', OPERATOR_SECRET: 's'.repeat(40), MATTERMOST_URL: 'https://mm.test', MATTERMOST_BOT_TOKEN: 't', MATTERMOST_OPS_CHANNEL_ID: 'c' } as unknown as Env
    await runRecoveryWatch({ ...env, RECOVERY_ALERTS: 'off' }, fetcher, T0)
    expect([row(db), posts.length]).toMatchObject([[{ status: 'pending', alert_state: null }], 0])
    await runRecoveryWatch(env, fetcher, at(600_000))
    expect([row(db), posts.length]).toMatchObject([[{ status: 'pending', alert_state: 'pending', alert_post_id: 'post1' }], 1])
  })

  test('one operator that cannot even be asked keeps neither the others from it, nor ops from being told', async () => {
    const db = memoryD1()
    const asked: string[] = []
    const fetcher: OperatorFetch = async (url) => (asked.push(String(url)), Response.json({ chainId: 143, passAt: T0.toISOString(), requests: [entry({ chainId: 143 })] }))
    const env = { DB: db, OPERATOR_URL: 'https://op8453.test', OPERATOR_URL_143: 'https://op143.test', OPERATOR_SECRET: 's'.repeat(40) } as unknown as Env
    const [sign, err] = [spyOn(crypto.subtle, 'sign').mockImplementationOnce(async () => Promise.reject(new Error('no key'))), spyOn(console, 'error').mockImplementation(() => {})]
    let failed: unknown = null
    try {
      await runRecoveryWatch(env, fetcher, T0)
    } catch (e) {
      failed = e
    } finally {
      sign.mockRestore()
      err.mockRestore()
    }
    expect([failed, asked, row(db).length]).toEqual([null, ['https://op143.test/recoveries'], 1])
    expect(db.raw.query('SELECT chain_id, bad_since IS NOT NULL AS bad FROM recovery_watch_health ORDER BY chain_id').all()).toEqual([{ chain_id: 1, bad: 1 }, { chain_id: 143, bad: 0 }, { chain_id: 8453, bad: 1 }])
  })

  test('no secret: nothing is pulled', async () => {
    let n = 0
    await runRecoveryWatch({ DB: memoryD1(), OPERATOR_URL: 'https://op.test' } as unknown as Env, async () => (n++, new Response('')), T0)
    expect(n).toBe(0)
  })
})

describe('claimCancelled: the cancel only hides the recovery it stopped, the chain decides (#512, #615)', () => {
  const q = (executeAfter: number | string, module = LONG) => ({ module, executeAfter: String(executeAfter) })
  const waits = (o: Partial<Record<string, unknown>> = {}) => parsed({ module: LONG, ...o })
  const HERE = { chainId: 8453, safe: SAFE }
  /** The operator's answer to a cancel of the one that ends at `end`, and the Safe as it read it after. */
  const done = (o: Record<string, unknown> = {}, cancelled: unknown = q(DUE)) => ({ state: 'done', action: 'cancel', cancelled, status: { state: 'deployed', chainId: 8453, safe: SAFE, owners: ['0x0101010101010101010101010101010101010101'], request: null, ...o } })
  const statusOf = (db: ReturnType<typeof memoryD1>) => db.raw.query('SELECT status, cancel_claimed_at FROM recovery_requests_by_module').get()
  test('the row stays pending (never ended by the write-back); only the claim is set', async () => {
    const db = memoryD1()
    await storeRecoveries(db, waits({ checkedAt: at(-60_000).toISOString() }), at(0))
    expect(await claimCancelled(db, done(), HERE, at(1))).toBe(true)
    expect(statusOf(db)).toEqual({ status: 'pending', cancel_claimed_at: at(1).toISOString() })
    // The watch's next read still sees it pending: checked_at moves past the claim (Home shows it again); an older read never moves it back.
    await storeRecoveries(db, waits({ checkedAt: at(300_000).toISOString() }), at(300_000))
    await storeRecoveries(db, waits({ checkedAt: at(-120_000).toISOString() }), at(300_001))
    expect(db.raw.query('SELECT checked_at FROM recovery_requests_by_module').get()).toEqual({ checked_at: at(300_000).toISOString() })
    // Even a later "pending" report keeps it pending, and a "cancelled" from the watch ends it.
    await storeRecoveries(db, waits({ status: 'cancelled', endedAt: at(2).toISOString() }), at(2))
    expect(statusOf(db)).toEqual({ status: 'cancelled', cancel_claimed_at: at(1).toISOString() })
  })
  test('another Safe, another chain, or a Safe that was not read on every module claims nothing', async () => {
    const db = memoryD1()
    await storeRecoveries(db, waits(), at(0))
    for (const o of [{ safe: NEW }, { chainId: 143 }, { state: 'not-read' }, { request: undefined }, { modulesNotRead: [LONG] }, { request: q('x') }, { requests: 'x' }, { requests: [null] }]) expect(await claimCancelled(db, done(o), HERE, at(1))).toBe(false)
    // An operator from before, or one that does not know that this cancel ended it, names none.
    for (const cancelled of [undefined, null, 'x', { executeAfter: String(DUE) }, { module: LONG }, q('x'), q(DUE + 1)]) expect(await claimCancelled(db, { ...done(), cancelled }, HERE, at(1))).toBe(false)
    for (const answer of [null, 'x', undefined, {}]) expect(await claimCancelled(db, answer, HERE, at(1))).toBe(false)
    expect(statusOf(db)).toEqual({ status: 'pending', cancel_claimed_at: null })
  })
  test('of two that wait, the claim is only of the one that was cancelled, never of one that is missing from the list', async () => {
    const claimed = async (cancelled: unknown, status: Record<string, unknown>) => {
      const db = memoryD1()
      await storeRecoveries(db, waits(), at(0))
      await storeRecoveries(db, waits({ executeAfter: String(DUE + 9) }), at(0))
      await claimCancelled(db, done(status, cancelled), HERE, at(1))
      return (db.raw.query('SELECT execute_after FROM recovery_requests_by_module WHERE cancel_claimed_at IS NOT NULL ORDER BY execute_after').all() as { execute_after: number }[]).map((r) => r.execute_after)
    }
    expect(await claimed(q(DUE), { request: q(DUE + 9) })).toEqual([DUE])
    expect(await claimed(q(DUE + 9), { request: q(DUE) })).toEqual([DUE + 9])
    // Neither is in the list: the other one may have been cancelled or finalized, which is for the watch to say.
    expect(await claimed(q(DUE), { request: null })).toEqual([DUE])
  })
  test('two that end in the same second, each on its own module: the claim is of the one that was cancelled', async () => {
    const db = memoryD1()
    for (const module of [LONG, SEVEN]) await storeRecoveries(db, waits({ module }), at(0))
    expect(await claimCancelled(db, done({ request: q(DUE, SEVEN) }, q(DUE, getAddress(LONG))), HERE, at(1))).toBe(true)
    expect(db.raw.query('SELECT module FROM recovery_requests_by_module WHERE cancel_claimed_at IS NOT NULL').all()).toEqual([{ module: LONG }])
    // On another module than the row is on, it is not that one.
    expect(await claimCancelled(db, done({}, q(DUE, NEW)), HERE, at(2))).toBe(false)
  })
  test('an answer that says two things of what waits, or is not of a cancel that is done, claims nothing', async () => {
    const db = memoryD1()
    await storeRecoveries(db, waits(), at(0))
    const said: string[] = []
    const log = console.error
    console.error = (...a: unknown[]) => void (a.join(' ').startsWith('recovery-watch: the answer to a cancel') && said.push(a.join(' ')))
    try {
      // The one it stopped still waits: alone, or in the list. A first one that the list does not have; a list with nothing first.
      for (const o of [{ request: q(DUE) }, { request: q(DUE + 9), requests: [q(DUE + 9), q(DUE)] }, { request: q(DUE + 9), requests: [q(DUE + 8)] }, { request: q(DUE + 9), requests: [] }, { request: null, requests: [q(DUE + 9)] }]) expect(await claimCancelled(db, done(o), HERE, at(1))).toBe(false)
      expect(said.length).toBe(5)
      for (const over of [{ state: 'unknown' }, { state: undefined }, { action: 'setup' }, { action: undefined }]) expect(await claimCancelled(db, { ...done(), ...over }, HERE, at(1))).toBe(false)
      expect(said.length).toBe(5)
    } finally {
      console.error = log
    }
    expect(statusOf(db)).toEqual({ status: 'pending', cancel_claimed_at: null })
    expect(await claimCancelled(db, done({ request: q(DUE + 9), requests: [q(DUE + 9), q(DUE, SEVEN)] }), HERE, at(1))).toBe(true)
  })
  test('the ops card is not edited by the claim: it waits for the chain', async () => {
    const db = memoryD1()
    const r = recorder()
    await storeRecoveries(db, waits(), at(0))
    await alertPending(db, r.notify, at(0))
    await claimCancelled(db, done(), HERE, at(1))
    await alertPending(db, r.notify, at(2))
    expect(r.sent).toHaveLength(1)
  })
})

describe('watch health: a blind detector is alerted, once per outage, edited when it sees again (#512)', () => {
  const ok = { requests: [], dropped: 0, passAt: T0.toISOString() }
  test('answerHealth: no answer, dropped entries, no complete pass, or a stale one is unhealthy', () => {
    expect(answerHealth(ok, at(60_000))).toEqual({ ok: true })
    expect(answerHealth(null, T0).ok).toBe(false)
    expect(answerHealth({ ...ok, dropped: 1 }, T0)).toEqual({ ok: false, reason: '1 entries did not parse' })
    expect(answerHealth({ ...ok, passAt: null }, T0).ok).toBe(false)
    expect(answerHealth(ok, at(BLIND_AFTER_MS + 1)).ok).toBe(false)
  })
  test('parseRecoveriesAnswer counts what it drops and reads passAt', () => {
    expect(parseRecoveriesAnswer({ chainId: 8453, passAt: T0.toISOString(), requests: [entry(), entry({ safe: 'x' })] }, 8453)).toMatchObject({ dropped: 1, passAt: T0.toISOString() })
  })
  test('unhealthy for less than BLIND_AFTER_MS: nothing; past it: one card (with the mention); then nothing more; healthy: the same card edited', async () => {
    const db = memoryD1()
    const r = recorder()
    const bad = { ok: false as const, reason: 'no complete pass yet' }
    await watchHealth(db, 143, bad, r.notify, at(0))
    await watchHealth(db, 143, bad, r.notify, at(BLIND_AFTER_MS - 1))
    expect(r.sent).toHaveLength(0)
    await watchHealth(db, 143, bad, r.notify, at(BLIND_AFTER_MS))
    await watchHealth(db, 143, bad, r.notify, at(BLIND_AFTER_MS + 600_000))
    expect(r.sent).toHaveLength(1)
    expect(r.sent[0]!.chat).toContain('Vigilancia de recuperaciones ciega en Monad')
    expect(r.sent[0]!.chat).toContain('@otto @rowan')
    expect(r.sent[0]!.editPostId ?? null).toBeNull()
    await watchHealth(db, 143, { ok: true }, r.notify, at(BLIND_AFTER_MS + 1_200_000))
    await watchHealth(db, 143, { ok: true }, r.notify, at(BLIND_AFTER_MS + 1_800_000))
    expect(r.sent).toHaveLength(2)
    expect(r.sent[1]!.editPostId).toBe('p1')
    expect(r.sent[1]!.chat).toContain('recuperada')
    // A new outage gets a new card.
    await watchHealth(db, 143, bad, r.notify, at(10 * BLIND_AFTER_MS))
    await watchHealth(db, 143, bad, r.notify, at(11 * BLIND_AFTER_MS))
    expect(r.sent).toHaveLength(3)
    expect(r.sent[2]!.editPostId ?? null).toBeNull()
  })
  test('a short blip says nothing; two Workers send one card; a failed send is retried', async () => {
    const db = memoryD1()
    const r = recorder()
    await watchHealth(db, 8453, { ok: false, reason: 'x' }, r.notify, at(0))
    await watchHealth(db, 8453, { ok: true }, r.notify, at(60_000))
    expect(r.sent).toHaveLength(0)
    const db2 = memoryD1()
    await watchHealth(db2, 8453, { ok: false, reason: 'x' }, r.notify, at(0))
    const failing = recorder(false)
    await watchHealth(db2, 8453, { ok: false, reason: 'x' }, failing.notify, at(BLIND_AFTER_MS))
    expect(failing.sent).toHaveLength(1)
    await Promise.all([watchHealth(db2, 8453, { ok: false, reason: 'x' }, r.notify, at(BLIND_AFTER_MS + 1)), watchHealth(db2, 8453, { ok: false, reason: 'x' }, r.notify, at(BLIND_AFTER_MS + 1))])
    expect(r.sent).toHaveLength(1)
  })
  test('runRecoveryWatch: an operator that never answers goes blind and is alerted', async () => {
    const db = memoryD1()
    const posts: string[] = []
    const fetcher: OperatorFetch = async (url, init) => {
      if (String(url).startsWith('https://mm.test')) return (posts.push(String(init?.body)), Response.json({ id: `post${posts.length}` }))
      return new Response('down', { status: 530 })
    }
    const env = { DB: db, OPERATOR_URL: 'https://op8453.test', OPERATOR_SECRET: 's'.repeat(40), MATTERMOST_URL: 'https://mm.test', MATTERMOST_BOT_TOKEN: 't', MATTERMOST_OPS_CHANNEL_ID: 'c' } as unknown as Env
    await runRecoveryWatch(env, fetcher, T0)
    await runRecoveryWatch(env, fetcher, at(BLIND_AFTER_MS))
    // The one of Base reads the Safes on Ethereum too: nobody watches either.
    expect(posts.map((p) => /ciega en (\w+)/.exec(p)?.[1])).toEqual(['Base', 'Ethereum'])
  })
})

describe('GET /api/accounts/<key>/recovery-requests (#512)', () => {
  async function setup(flag: 'off' | 'scoped' | 'everyone', name = 'recovery_alert_banner') {
    const h = harness(() => T0)
    const res = await register(h, PASSKEY_A)
    const cookie = sessionCookie(res)
    const acc = (await res.json()) as { accountKey: string; address: Address }
    if (flag !== 'off') h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, 1, 'ot', 'test', '2026-12-04T00:00:00Z', ?)`).run(name, flag === 'everyone' ? '*' : acc.address.toLowerCase())
    const get = () => h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/recovery-requests`, { headers: { cookie, origin: ORIGIN } }, h.env)
    return { h, acc, get, cookie }
  }
  const file = (h: ReturnType<typeof harness>, o: { accountKey: string; safe: string; status?: string; chainId?: number; due?: number }) =>
    h.db.raw
      .query(`INSERT INTO recovery_requests_by_module (chain_id, safe, module, execute_after, account_key, started_at, new_owners, ours, status, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'x', 'x')`)
      .run(o.chainId ?? 8453, o.safe.toLowerCase(), SEVEN, o.due ?? DUE, o.accountKey, START, JSON.stringify([NEW]), o.status ?? 'pending')

  test('flag off: not offered, nothing read; guardian_recovery (starting a recovery) does not turn it on', async () => {
    const s = await setup('off')
    const r = await s.get()
    expect(r.status).toBe(404)
    expect(((await r.json()) as { code: string }).code).toBe('RECOVERY_NOT_OFFERED')
    expect((await (await setup('everyone', 'guardian_recovery')).get()).status).toBe(404)
  })

  test('a row hidden by a cancel claim shows again once a later read of the chain still sees it pending', async () => {
    const s = await setup('everyone')
    file(s.h, { accountKey: s.acc.accountKey, safe: s.acc.address })
    s.h.db.raw.query(`UPDATE recovery_requests_by_module SET checked_at = '2026-12-06T09:00:00.000Z', cancel_claimed_at = '2026-12-06T09:30:00.000Z'`).run()
    expect(((await (await s.get()).json()) as { requests: unknown[] }).requests).toHaveLength(0)
    s.h.db.raw.query(`UPDATE recovery_requests_by_module SET checked_at = '2026-12-06T09:35:00.000Z'`).run()
    expect(((await (await s.get()).json()) as { requests: unknown[] }).requests).toHaveLength(1)
  })

  test('flag on: the pending request on the owner\'s own Safe, with its dates; ended ones and others\' are not listed', async () => {
    const s = await setup('scoped')
    file(s.h, { accountKey: s.acc.accountKey, safe: s.acc.address })
    file(s.h, { accountKey: s.acc.accountKey, safe: s.acc.address, status: 'cancelled', due: DUE - 3600 })
    // Another user's account, and a row filed under this account's key but for another Safe: never shown.
    const other = await register(s.h, PASSKEY_B)
    const o = (await other.json()) as { accountKey: string; address: Address }
    file(s.h, { accountKey: o.accountKey, safe: o.address })
    file(s.h, { accountKey: s.acc.accountKey, safe: NEW })
    const r = await s.get()
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({
      requests: [{ accountKey: s.acc.accountKey, chainId: 8453, chain: 'Base', safe: s.acc.address.toLowerCase(), module: SEVEN, startedAt: new Date(START * 1000).toISOString(), executeAfter: new Date(DUE * 1000).toISOString(), ours: false }],
    })
  })

  test('signed out: refused', async () => {
    const s = await setup('everyone')
    const r = await s.h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(s.acc.accountKey)}/recovery-requests`, { headers: { origin: ORIGIN } }, s.h.env)
    expect(r.status).toBe(401)
  })
})

describe('the Safes besides the home (#652)', () => {
  const two = async () => {
    const h = harness(() => T0)
    const db = h.db as unknown as ReturnType<typeof memoryD1>
    for (const p of [PASSKEY_A, PASSKEY_B]) await register(h, p)
    const [a, b] = db.raw.query('SELECT * FROM accounts ORDER BY rowid').all() as (AccountRow & { user_id: string })[]
    const home = async (r: AccountRow) => (await pendingRecoveriesOfUser(db, r.user_id)).map((x) => [x.chain, x.safe])
    return { h, db, a: a!, b: b!, home }
  }
  const said = (chainId: number, requests: unknown[], passAt: string | null = T0.toISOString()) => ({ chainId, passAt, requests })
  /** One run with what the operator of Base answers (`others`: what it says of other networks) and what the one of Monad does. */
  const run = async (db: ReturnType<typeof memoryD1>, o: { others?: unknown; requests?: unknown[]; monad?: unknown[] }, now = T0) => {
    const posts: string[] = []
    const fetcher: OperatorFetch = async (url, init) => {
      const u = String(url)
      if (u.startsWith('https://mm.test')) return posts.push(String(init?.body)), Response.json({ id: `post${now.getTime()}-${posts.length}` })
      const body = { generatedAt: now.toISOString(), ...(u.startsWith('https://op143') ? said(143, o.monad ?? [], now.toISOString()) : { ...said(8453, o.requests ?? [], now.toISOString()), ...(o.others === undefined ? {} : { others: o.others }) }) }
      return Response.json(body)
    }
    await runRecoveryWatch({ DB: db, OPERATOR_URL: 'https://op8453.test', OPERATOR_URL_143: 'https://op143.test', OPERATOR_SECRET: 's'.repeat(40), MATTERMOST_URL: 'https://mm.test', MATTERMOST_BOT_TOKEN: 't', MATTERMOST_OPS_CHANNEL_ID: 'c' } as unknown as Env, fetcher, now)
    return posts
  }

  test('one on Ethereum, that the operator of Base says: its card names the network, and only the owner of the home at that address sees it', async () => {
    const { db, a, b, home } = await two()
    const on = (accountKey: string, safe: string) => entry({ accountKey, safe, chainId: 1 })
    const posts = await run(db, { others: [said(143, []), said(1, [on(a.account_key, a.address)])] })
    expect([posts.length, posts[0]!.includes('en Ethereum el')]).toEqual([1, true])
    expect([await home(a), await home(b)]).toEqual([[['Ethereum', a.address.toLowerCase()]], []])
    // At another address than the home's it is told to ops, and nobody sees it.
    const wrong = await two()
    expect(await run(wrong.db, { others: [said(1, [on(wrong.a.account_key, wrong.b.address)])] })).toHaveLength(1)
    expect([await wrong.home(wrong.a), await wrong.home(wrong.b)]).toEqual([[], []])
  })

  test('what an operator says of another network than the ones it watches is nothing: Ethereum from the one of Monad, or Monad from the one of Base', async () => {
    const { db, a } = await two()
    await run(db, { others: [said(1, []), said(143, [entry({ accountKey: a.account_key, safe: a.address, chainId: 143 })])] })
    const fetcher: OperatorFetch = async () => Response.json({ ...said(143, []), others: [said(1, [entry({ accountKey: a.account_key, safe: a.address, chainId: 1 })])] })
    await runRecoveryWatch({ DB: db, OPERATOR_URL_143: 'https://op143.test', OPERATOR_SECRET: 's'.repeat(40) } as unknown as Env, fetcher, T0)
    expect(row(db)).toEqual([])
  })

  test('nobody watches Ethereum, or not since half an hour ago: ops is told, on its own card, and that it does again', async () => {
    for (const [others, why] of [[undefined, 'the operator of Base does not watch it'], [[], 'does not watch it'], [[said(1, [], null)], 'no complete pass yet'], [[said(1, [])], `last complete pass at ${T0.toISOString()}`]] as const) {
      const db = memoryD1()
      const late = BLIND_AFTER_MS + 60_000
      expect(await run(db, { others })).toEqual([])
      await run(db, { others }, at(late))
      const cards = await run(db, { others }, at(2 * late))
      const all = db.raw.query('SELECT chain_id, bad_since IS NOT NULL AS bad, alert_state FROM recovery_watch_health ORDER BY chain_id').all()
      expect(all).toEqual([{ chain_id: 1, bad: 1, alert_state: 'blind' }, { chain_id: 143, bad: 0, alert_state: null }, { chain_id: 8453, bad: 0, alert_state: null }])
      const reason = db.raw.query('SELECT last_reason FROM recovery_watch_health WHERE chain_id = 1').get() as { last_reason: string }
      expect([reason.last_reason.includes(why), cards.length <= 1]).toEqual([true, true])
      const clear = await run(db, { others: [said(1, [], at(3 * late).toISOString())] }, at(3 * late))
      expect(clear.map((p) => p.includes('de Ethereum recuperada'))).toEqual([true])
    }
  })

  const ctxOf = (r: AccountRow) => accountContext(r) as AccountContext
  const specOf = (home: string): RemoteSpec => ({ chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: `0x${'11'.repeat(20)}`, validAfter: 0, validUntil: 0, capUsdc: '1000000000', home: home as Address, homeDomain: 6 })
  const follower = (r: AccountRow, owners = ctxOf(r).owners) => v4RemoteFromSpec({ ...ctxOf(r), owners }, specOf(r.address), monadRegistry, 8453).address
  const on143 = (r: AccountRow, o: Partial<Record<string, unknown>> = {}) => entry({ accountKey: v4RemoteAccountKey(r.account_key, 143), safe: follower(r), chainId: 143, remote: specOf(r.address), ...o })

  test('one on the Safe on Monad that follows the home: its owner sees it once the keys of the home give that very address, and nobody else', async () => {
    const { db, a, b, home } = await two()
    expect(await run(db, { others: [said(1, [])], monad: [on143(a)] })).toHaveLength(1)
    expect([await home(a), await home(b)]).toEqual([[['Monad', follower(a).toLowerCase()]], []])
    // Said again without it, it stays theirs; and the first time without it, it is theirs once it is said.
    await run(db, { others: [said(1, [])], monad: [on143(a, { remote: undefined })] }, at(600_000))
    expect([await home(a), await home(b)].map((l) => l.length)).toEqual([1, 0])
    await run(db, { others: [said(1, [])], monad: [on143(b, { remote: undefined })] }, at(600_000))
    expect(await home(b)).toEqual([])
    await run(db, { others: [said(1, [])], monad: [on143(b)] }, at(1_200_000))
    expect([await home(a), await home(b)].map((l) => l.length)).toEqual([1, 1])
  })

  test('one that the keys do not give, or that does not say what it was made of: its card, and nobody\'s Home', async () => {
    const others = [said(1, [])]
    const bad: ((a: AccountRow, b: AccountRow) => Partial<Record<string, unknown>>)[] = [
      () => ({ remote: undefined }),
      () => ({ remote: 'x' }),
      () => ({ remote: null }),
      (a) => ({ remote: { ...specOf(a.address), sessionKey: `0x${'12'.repeat(20)}` } }),
      (a, b) => ({ accountKey: v4RemoteAccountKey(b.account_key, 143) }),
      () => ({ accountKey: 'nobody@143.v4' }),
      (_, b) => ({ safe: b.address }),
    ]
    for (const f of bad) {
      const { db, a, b, home } = await two()
      expect(await run(db, { others, monad: [on143(a, f(a, b))] })).toHaveLength(1)
      expect([f.toString(), await home(a), await home(b)]).toEqual([f.toString(), [], []])
    }
  })

  test('one on a Safe made between two changes of the owners: its owner sees it by the owners that the operator which reports it says it was made with, and by nothing else; ops is told of one that is of none', async () => {
    const { db, a, b, home } = await two()
    const [W, P2, NEVER] = ['0b', '0c', '0e'].map((n) => getAddress(`0x5a7e${n.repeat(18)}`) as Address) as [Address, Address, Address]
    const made = [W, ...ctxOf(a).owners] as Address[]
    const safe = follower(a, made)
    const now = [P2, ...made]
    db.raw.query("INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at, owners_json) VALUES (?, ?, 'wallet', 'x', 'x', ?)").run(a.account_key, P2, JSON.stringify(now))
    db.raw.query("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, 'wallet', 'x')").run(a.account_key, W.toLowerCase())
    const others = [said(1, [])]
    const err = spyOn(console, 'error').mockImplementation(() => {})
    /** Who sees it after a pass at `ms`, and how many times ops was told since the last one. */
    const pass = async (ms: number, o: Partial<Record<string, unknown>>) => {
      err.mockClear()
      await run(db, { others, monad: [on143(a, { safe, accountKey: `${a.account_key}@143.o${'0'.repeat(16)}`, ...o })] }, at(ms))
      return [(await home(a)).length, (await home(b)).length, err.mock.calls.filter((c) => String(c[0]).startsWith('[alert] recovery-watch') && String(c[0]).includes(String(o.safe ?? safe).toLowerCase()) && String(c[0]).includes(a.account_key)).length]
    }
    try {
      // An operator from before says nothing of them. Told the first time and once an hour.
      expect([await pass(0, {}), await pass(60_000, {}), await pass(3_600_000, {}), await pass(3_660_000, {})]).toEqual([[0, 0, 1], [0, 0, 0], [0, 0, 1], [0, 0, 0]])
      // With one the account never had, though its address were right; or with those of another address.
      const never = [NEVER, ...made]
      expect(await pass(7_200_000, { remoteOwners: now })).toEqual([0, 0, 1])
      // That the other Safe was told of in this hour says nothing of this one.
      expect(await pass(7_260_000, { remoteOwners: never, safe: follower(a, never) })).toEqual([0, 0, 1])
      // One that is over makes nobody look.
      expect(await pass(10_800_000, { status: 'cancelled', endedAt: at(10_800_000).toISOString(), executeAfter: String(T0.getTime() / 1000 + 900_000) })).toEqual([0, 0, 0])
      expect(await pass(14_400_000, { remoteOwners: made })).toEqual([1, 0, 0])
      // It stays theirs, whatever changes and whatever is said of it afterwards.
      db.raw.query('DELETE FROM account_signer_kinds').run()
      expect(await pass(18_000_000, {})).toEqual([1, 0, 0])
    } finally {
      err.mockRestore()
    }
  })

  test('before its migration: Base, Ethereum and the Safe with a row are kept, told and shown as ever, and only whose is the other one waits for it', async () => {
    const { db, a, b, home } = await two()
    db.raw.exec('ALTER TABLE recovery_requests_by_module DROP COLUMN home_key')
    const others = [said(1, [entry({ accountKey: a.account_key, safe: a.address, chainId: 1 })])]
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const posts = await run(db, { others, requests: [entry({ accountKey: a.account_key, safe: a.address }), entry({ accountKey: b.account_key, safe: b.address })], monad: [on143(a)] })
    const told = err.mock.calls.filter((c) => String(c[0]).includes('home_key is not there'))
    err.mockRestore()
    // Once for each answer that has requests, and not for each of them.
    expect([posts.length, told.length, db.raw.query('SELECT count(*) AS n FROM recovery_requests_by_module').get()]).toEqual([4, 3, { n: 4 }])
    const shown = () => Promise.all([home(a), home(b)]).then(([x, y]) => [x!.sort(), y], String)
    expect(await shown()).toEqual([[['Base', a.address.toLowerCase()], ['Ethereum', a.address.toLowerCase()]], [['Base', b.address.toLowerCase()]]])
    // At the address of the account only, as with the column.
    db.raw.query('UPDATE recovery_requests_by_module SET safe = ? WHERE chain_id = 1').run(`0x${'0c'.repeat(20)}`)
    expect(await shown()).toEqual([[['Base', a.address.toLowerCase()]], [['Base', b.address.toLowerCase()]]])
    db.raw.query('UPDATE recovery_requests_by_module SET safe = ? WHERE chain_id = 1').run(a.address.toLowerCase())
    expect(db.raw.query('SELECT chain_id, bad_since FROM recovery_watch_health ORDER BY chain_id').all()).toEqual([1, 143, 8453].map((chain_id) => ({ chain_id, bad_since: null })))
    // The migration lands, with no new Worker: the next pass finds whose it is.
    db.raw.exec(readFileSync(join(MIGRATIONS, readdirSync(MIGRATIONS).find((f) => f.endsWith('_recovery_watch_home.sql'))!), 'utf8'))
    expect((await home(a)).length).toBe(2)
    await run(db, { others, monad: [on143(a)] }, at(600_000))
    expect((await home(a)).map(([chain]) => chain).sort()).toEqual(['Base', 'Ethereum', 'Monad'])
  })

  test('another failure of the database is not taken for a column that is not there', async () => {
    const { db, a } = await two()
    db.raw.exec('ALTER TABLE recovery_requests_by_module DROP COLUMN home_key')
    // It fails the statement with the column, and would take the one without it.
    const broken = {
      ...db,
      prepare: (sql: string) => {
        if (!sql.includes('home_key')) return db.prepare(sql)
        const all = async () => {
          throw new Error('D1_ERROR: overloaded')
        }
        return { all, bind: () => ({ all }) } as never
      },
    } as typeof db
    await expect(pendingRecoveriesOfUser(broken, a.user_id)).rejects.toThrow('overloaded')
    await expect(storeRecoveries(broken, parsed(), T0)).rejects.toThrow('overloaded')
  })

  test('whether a Safe is the one that follows a home is asked of that Safe, and not of every row; and it is of that home alone', async () => {
    const { db, a, b } = await two()
    await run(db, { others: [said(1, [])], monad: [on143(a)] }, T0)
    const { safe } = db.raw.query('SELECT safe FROM recovery_requests_by_module WHERE chain_id = 143').get() as { safe: string }
    const asked: string[] = []
    const one = {
      ...db,
      prepare: (sql: string) => {
        asked.push(sql)
        // As many rows as there are requests, on every network.
        const all = async () => Promise.reject(new Error('every row'))
        return { all, bind: (...of: never[]) => ({ all, first: () => db.prepare(sql).bind(...of).first() }) } as never
      },
    } as unknown as typeof db
    const is = (home: AccountRow, chainId: number, at: string) => watchedAsOf(one, home, chainId, at)
    expect([await is(a, 143, getAddress(safe)), await is(a, 143, safe), await is(b, 143, safe), await is(a, 1, safe), await is(a, 143, a.address)]).toEqual([true, true, false, false, false])
    expect(asked.length).toBe(5)
    // Without the column it is nobody's, and that is said; another failure is one.
    db.raw.exec('ALTER TABLE recovery_requests_by_module DROP COLUMN home_key')
    const err = spyOn(console, 'error').mockImplementation(() => {})
    await expect(watchedAsOf(db, a, 143, safe)).resolves.toBe(false)
    expect(err.mock.calls.filter((c) => String(c[0]).includes('home_key')).length).toBe(1)
    err.mockRestore()
    const broken = { ...db, prepare: () => ({ bind: () => ({ first: async () => Promise.reject(new Error('D1_ERROR: overloaded')) }) }) } as unknown as typeof db
    await expect(watchedAsOf(broken, a, 143, safe)).rejects.toThrow('overloaded')
  })

  test('whose it is is worked out once: the row of the home is not read again for it; and it is of a home on Base, whatever is kept there', async () => {
    const { db, a, home } = await two()
    const reads: string[] = []
    const seen = { ...db, prepare: (sql: string) => (reads.push(sql), db.prepare(sql)) } as typeof db
    const once = async (now: Date) => {
      reads.length = 0
      await run(seen, { others: [said(1, [])], monad: [on143(a)] }, now)
      return reads.filter((q) => q.includes('FROM accounts')).length
    }
    expect([await once(T0), await once(at(600_000)), (await home(a)).length]).toEqual([1, 0, 1])
    // An answer with no request reads nothing.
    reads.length = 0
    await storeRecoveries(seen, [], T0)
    expect(reads).toEqual([])
    // A row that says another account is worked out again, and what it said first stays.
    db.raw.query(`UPDATE recovery_requests_by_module SET home_key = 'another'`).run()
    expect([await once(at(1_200_000)), await home(a)]).toEqual([1, []])
    // Of a home on Base alone.
    db.raw.query(`UPDATE accounts SET chain_id = 143, account_key = 'moved' WHERE account_key = ?`).run(a.account_key)
    db.raw.query(`UPDATE recovery_requests_by_module SET home_key = 'moved'`).run()
    expect(await home(a)).toEqual([])
  })

  test('each one names the account whose it is, by the key of its home', async () => {
    const { db, a } = await two()
    const SLEEVE = `0x${'5b'.repeat(20)}`
    const { user_id, ...r } = a as AccountRow & Record<string, unknown> & { user_id: string }
    const sleeve = { ...r, user_id, account_key: remoteAccountKey(a.account_key, 143), chain_id: 143, address: getAddress(SLEEVE) } as Record<string, unknown>
    const cols = Object.keys(sleeve)
    db.raw.query(`INSERT INTO accounts (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(Object.values(sleeve) as never[]))
    await run(db, { requests: [entry({ accountKey: a.account_key, safe: a.address })], others: [said(1, [entry({ accountKey: a.account_key, safe: a.address, chainId: 1 })])], monad: [on143(a), entry({ accountKey: sleeve.account_key, safe: SLEEVE, chainId: 143 })] })
    expect((await pendingRecoveriesOfUser(db, user_id)).map((x) => `${x.chain} ${x.accountKey}`).sort()).toEqual(['Base', 'Ethereum', 'Monad', 'Monad'].map((c) => `${c} ${a.account_key}`))
  })

  test('after a change of owners: the Safe made with the ones of now, and the one made with those of before', async () => {
    const other = getAddress(`0x${'0b'.repeat(20)}`) as Address
    for (const recorded of [true, false]) {
      const { db, a, home } = await two()
      const now = [...ctxOf(a).owners, other]
      db.raw.query(`INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, updated_at) VALUES (?, ?, 'wallet', 'x', ?, 'x')`).run(a.account_key, other, JSON.stringify(now))
      const safe = follower(a, recorded ? now : ctxOf(a).owners)
      await run(db, { others: [said(1, [])], monad: [on143(a, { safe })] })
      expect(await home(a)).toEqual([['Monad', safe.toLowerCase()]])
    }
  })
})
