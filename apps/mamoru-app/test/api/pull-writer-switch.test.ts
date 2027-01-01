import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { memoryD1 } from './d1.ts'
import { runYieldLedger, tickFlags } from '../../src/worker.ts'
import { pullYieldLedger, type OperatorFetch, type SafeWire, type SnapshotWire } from '../../src/api/yield-ledger.ts'

// otto/mamoru#633: the writer that puts an account's snapshot, day row, flows and cover in one batch is behind the ops flag
// `ledger_together`. OFF it is exactly the writer that was: statement by statement, same SQL, same values, same order.

const CHAIN = 8453
const DAY = new Date().toISOString().slice(0, 10)
const SAFE = '0x00000000000000000000000000000000000000b1'
const KEY = 'acct-writer'
const at = (hhmm: string) => `${DAY}T${hhmm}:00.000Z`
const t = (hhmm: string) => Date.parse(at(hhmm)) / 1000
const USDC = 1_000_000

export function seed() {
  const db = memoryD1()
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('u1', 'a@example.com', '2026-10-01T00:00:00.000Z')`)
  db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('${KEY}', 'u1', ${CHAIN}, '${SAFE}', '[]', 'c', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
  return db
}
const safe = (totalUsd: number, over: Partial<SafeWire> = {}): SafeWire => ({ accountKey: 'acct', safe: SAFE, active: true, armed: false, deployed: true, eth: '0', tokens: {}, positions: [], idleUsdc: String(totalUsd * USDC), lpUsdc: '0', feesUsdc: '0', owedUsdc: '0', totalUsdc: String(totalUsd * USDC), ...over })
type Flow = { id: string; t: number; kind: 'in' | 'out'; usdc: string }
export function pull(block: number, readAt: string, totalUsd: number, flows: Flow[], through: number | undefined = block, over: Partial<SnapshotWire> = {}): SnapshotWire {
  return { chainId: CHAIN, block: String(block), readAt, pools: {}, safes: [safe(totalUsd)], calls: 1, lastError: null, receipts: [{ safe: SAFE, days: [], flows, cover: { from: 900, through, open: [], mints: [] } }], ...over }
}
export const fetcher = (body: unknown): OperatorFetch => async () => new Response(JSON.stringify(body), { status: 200 })
export const flowA: Flow = { id: 'in:0xa:0', t: t('08:00'), kind: 'in', usdc: String(100 * USDC) }
export const flowB: Flow = { id: 'in:0xb:0', t: t('10:30'), kind: 'in', usdc: String(50 * USDC) }

type Rec = { sql: string; values: unknown[] }
/** Every statement a pull sends, in order: one by one, and the batches with their statements together. */
export function recording(db: ReturnType<typeof memoryD1>) {
  const log: (Rec | { batch: Rec[] })[] = []
  const prepare = db.prepare
  db.prepare = (sql: string) => {
    const st = prepare(sql)
    const bind = st.bind.bind(st)
    st.bind = (...values) => {
      const b = bind(...values) as ReturnType<typeof bind> & { rec: Rec }
      b.rec = { sql: sql.replace(/\s+/g, ' ').trim(), values }
      for (const k of ['run', 'first', 'all'] as const) {
        const orig = b[k].bind(b) as (...a: unknown[]) => Promise<unknown>
        ;(b as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => {
          log.push(b.rec)
          return orig(...a)
        }
      }
      return b
    }
    return st
  }
  const batch = db.batch
  db.batch = async (s) => {
    log.push({ batch: s.map((x) => (x as unknown as { rec: Rec }).rec) })
    return batch(s)
  }
  return log
}
/** The log with today's date and every time that comes from it turned into names, so that it is the same every day. */
export const stable = (log: unknown) => {
  const midnight = Date.parse(at('00:00'))
  const names: [string, string][] = [
    [DAY, '<DAY>'],
    [new Date(midnight - 31 * 86_400_000).toISOString().slice(0, 10), '<DAY-31>'],
    [String(midnight + 86_400_000), '"<DAY_END_MS>"'],
    [String(t('08:00')), '"<DAY_S 08:00>"'],
    [String(t('09:00')), '"<DAY_S 09:00>"'],
  ]
  return JSON.parse(names.reduce((s, [value, name]) => s.replaceAll(value, name), JSON.stringify(log)))
}

const GOLDEN = new URL('./golden/pull-writer-off.json', import.meta.url).pathname

describe('the switch OFF is the writer that was', () => {
  test('a pull with flows and a cover sends the same statements, in the same order, with the same values', async () => {
    const db = seed()
    const log = recording(db)
    await pullYieldLedger(db, 'http://op', 's', fetcher(pull(1000, at('09:00'), 100, [flowA])), new Date(`${DAY}T09:00:05Z`))
    const now = stable(log)
    // Made once from the writer as it stood on main before this change (a4d45ae63); it never changes with this change.
    if (!existsSync(GOLDEN) && process.env.MAKE_GOLDEN === '1') writeFileSync(GOLDEN, JSON.stringify(now, null, 1))
    expect(now).toEqual(JSON.parse(readFileSync(GOLDEN, 'utf8')))
  })
})

const rows = (db: ReturnType<typeof memoryD1>) => ({
  latest: db.raw.query('SELECT chain_id, address, account_key, block, read_at, total_usdc FROM account_snapshot_latest').all(),
  daily: db.raw.query('SELECT day, block_open, block_close, total_close_usdc FROM account_daily').all(),
  flows: db.raw.query('SELECT flow_id, kind, t_s, usd FROM account_flows ORDER BY flow_id').all(),
  cover: db.raw.query('SELECT from_block, through_block, open_json FROM account_flow_cover').all(),
})
const NOW = new Date()
const ON = true

describe('the switch ON: value, day row, movements and cover in one batch, never an older block', () => {
  test('the rows it leaves are the rows the writer that was leaves', async () => {
    const off = seed()
    const on = seed()
    const body = pull(1000, at('09:00'), 100, [flowA, flowB])
    await pullYieldLedger(off, 'http://op', 's', fetcher(body), NOW)
    await pullYieldLedger(on, 'http://op', 's', fetcher(body), NOW, ON)
    expect(rows(on)).toEqual(rows(off))
    expect(rows(on).cover).toHaveLength(1)
  })

  test('one pull is one batch per account: the snapshot, the day row, the new movements and the cover', async () => {
    const db = seed()
    const log = recording(db)
    await pullYieldLedger(db, 'http://op', 's', fetcher(pull(1000, at('09:00'), 100, [flowA, flowB])), NOW, ON)
    const batches = log.filter((x): x is { batch: Rec[] } => 'batch' in x).map((b) => b.batch.map((s) => s.sql.slice(12, 40)))
    const together = batches.find((b) => b.some((s) => /account_snapshot_latest/.test(s)))!
    expect(together.join('|')).toMatch(/account_snapshot_latest.*account_daily.*account_flows.*account_flows.*account_flow_cover/)
    // The separate writer has nothing left to do for it: no second flows insert, no second cover upsert.
    expect(batches.filter((b) => b.some((s) => /account_flow_cover|account_flows/.test(s)))).toHaveLength(1)
  })

  test('an older block never takes the place of a newer one: value, day row and cover stay', async () => {
    const db = seed()
    await pullYieldLedger(db, 'http://op', 's', fetcher(pull(600, at('09:05'), 150, [flowA, flowB])), NOW, ON)
    await pullYieldLedger(db, 'http://op', 's', fetcher(pull(500, at('09:00'), 100, [flowA])), NOW, ON)
    expect(db.raw.query('SELECT block, total_usdc FROM account_snapshot_latest').all()).toEqual([{ block: 600, total_usdc: 150 * USDC }])
    expect(db.raw.query('SELECT block_close, total_close_usdc FROM account_daily').all()).toEqual([{ block_close: 600, total_close_usdc: 150 * USDC }])
    expect(db.raw.query('SELECT through_block FROM account_flow_cover').all()).toEqual([{ through_block: 600 }])
    // The same block again, and a newer one, do take their place.
    await pullYieldLedger(db, 'http://op', 's', fetcher(pull(700, at('09:10'), 160, [flowA, flowB], 700)), NOW, ON)
    expect(db.raw.query('SELECT block FROM account_snapshot_latest').all()).toEqual([{ block: 700 }])
    expect(db.raw.query('SELECT through_block FROM account_flow_cover').all()).toEqual([{ through_block: 700 }])
  })

  /** A D1 that refuses a batch, at the batch (inside db.batch, after every bind) and not at the bind. */
  function refusing(db: ReturnType<typeof memoryD1>, when: (sqls: string[]) => boolean) {
    const batch = db.batch
    db.batch = async (s) => {
      const sqls = s.map((x) => ((x as unknown as { rec?: { sql: string } }).rec?.sql ?? ''))
      if (when(sqls)) throw new Error('D1 refused the batch')
      return batch(s)
    }
  }
  const withRec = (db: ReturnType<typeof memoryD1>) => recording(db)

  test('the cover (or the movements) cannot go in: value and day row are written as before, the Safe goes to the separate writer, and it says so', async () => {
    const db = seed()
    withRec(db)
    // The combined batch is refused; the separate writer's cover batch too (the table is "down"): flows go in, the cover does not.
    refusing(db, (s) => s.some((q) => /account_flow_cover/.test(q)))
    const errors: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => void errors.push(a.join(' '))
    try {
      await pullYieldLedger(db, 'http://op', 's', fetcher(pull(1000, at('09:00'), 100, [flowA])), NOW, ON)
    } finally {
      console.error = err
    }
    const r = rows(db)
    expect(r.latest).toHaveLength(1)
    expect(r.daily).toHaveLength(1)
    expect(r.flows).toHaveLength(1) // the separate writer's flows
    expect(r.cover).toHaveLength(0) // partial: never a cover without its flows being whole
    expect(errors.join('\n')).toContain('movements and cover not written with the snapshot')
  })

  test('only the combined batch is refused: the separate writer then writes the movements and the cover', async () => {
    const db = seed()
    withRec(db)
    let first = true
    refusing(db, (s) => {
      const combined = s.some((q) => /account_snapshot_latest/.test(q)) && s.some((q) => /account_flow_cover/.test(q))
      if (combined && first) {
        first = false
        return true
      }
      return false
    })
    const err = console.error
    console.error = () => undefined
    try {
      await pullYieldLedger(db, 'http://op', 's', fetcher(pull(1000, at('09:00'), 100, [flowA])), NOW, ON)
    } finally {
      console.error = err
    }
    expect(rows(db)).toEqual(rows((await (async () => { const d = seed(); await pullYieldLedger(d, 'http://op', 's', fetcher(pull(1000, at('09:00'), 100, [flowA])), NOW); return d })())))
  })

  test('the cover table missing, a movement with no id, a receipts entry with no safe: value and day written, nothing thrown', async () => {
    const db = seed()
    db.raw.exec('DROP TABLE account_flow_cover')
    const bad = pull(1000, at('09:00'), 100, [flowA, { ...flowB, id: undefined as unknown as string }])
    ;(bad.receipts as unknown[]).push({ days: [] })
    const err = console.error
    console.error = () => undefined
    try {
      // A receipts entry with no safe fails the later receipts writer, as it always did (the pull throws); value and day are in by then.
      await pullYieldLedger(db, 'http://op', 's', fetcher(bad), NOW, ON).catch(() => undefined)
    } finally {
      console.error = err
    }
    expect(db.raw.query('SELECT COUNT(*) AS n FROM account_snapshot_latest').get()).toEqual({ n: 1 })
    expect(db.raw.query('SELECT COUNT(*) AS n FROM account_daily').get()).toEqual({ n: 1 })
  })

  const many = (n: number, from = 0, who = 'm'): Flow[] => Array.from({ length: n }, (_, i) => ({ id: `in:${who}:${from + i}`, t: t('08:00') + from + i, kind: 'in' as const, usdc: String(USDC) }))

  /**
   * One cron tick of 47 accounts on Base, `monad` of them with a Monad sleeve, counted as D1 counts: each read or single write is one query of the
   * invocation, and a `db.batch()` is one query however many statements it holds.
   */
  async function tick(o: { monad: number; together: boolean; base?: number }) {
    const db = seed()
    const N = o.base ?? 47
    const addr = (chain: number, i: number) => `0x${chain === 143 ? 'd' : 'b'}${String(i).padStart(39, '0')}`
    for (let i = 1; i <= N; i++) {
      db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('v${i}', 'v${i}@example.com', '2026-10-01T00:00:00.000Z')`)
      for (const chain of i <= o.monad ? [CHAIN, 143] : [CHAIN])
        db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('acct-${chain}-${i}', 'v${i}', ${chain}, '${addr(chain, i)}', '[]', 'c${chain}${i}', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
    }
    const body = (chain: number, heavy: number): SnapshotWire => {
      const n = chain === 143 ? o.monad : N
      return {
        chainId: chain, block: '1000', readAt: at('09:00'), pools: {}, calls: 1, lastError: null,
        safes: Array.from({ length: n }, (_, k) => safe(50 + k, { safe: addr(chain, k + 1) })),
        receipts: Array.from({ length: n }, (_, k) => ({ safe: addr(chain, k + 1), days: [], flows: k + 1 === heavy ? many(100, 0, `${chain}-${k}`) : [{ id: `in:${chain}:${k}`, t: t('08:00'), kind: 'in' as const, usdc: String(50 * USDC) }], cover: { from: 900, through: 1000, open: [], mints: [] } })),
      }
    }
    let queries = 0
    const prepare = db.prepare
    db.prepare = (sql: string) => {
      const st = prepare(sql)
      const bind = st.bind.bind(st)
      st.bind = (...v) => {
        const b = bind(...v)
        for (const k of ['run', 'first', 'all'] as const) {
          const orig = b[k].bind(b) as (...a: unknown[]) => Promise<unknown>
          ;(b as unknown as Record<string, unknown>)[k] = async (...a: unknown[]) => (queries++, orig(...a))
        }
        return b
      }
      return st
    }
    const batch = db.batch
    const batches: number[] = []
    db.batch = async (x) => (queries++, batches.push(x.length), batch(x))
    db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES ('yield_ledger', 1, 'ot', 'test', ?)`).run(new Date().toISOString())
    if (o.together) db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES ('ledger_together', 1, 'ot', 'test', ?)`).run(new Date().toISOString())
    const env = { DB: db, OPERATOR_URL: 'http://op', OPERATOR_URL_143: 'http://op143', OPERATOR_SECRET: 's' } as never
    // Base: the first account has 100 new movements (the whole budget); Monad: the second has 100 more (nothing left of the budget).
    const answers = async (input: string | URL | Request) => new Response(JSON.stringify(String(input).startsWith('http://op143') ? body(143, 2) : body(CHAIN, 1)), { status: 200 })
    await runYieldLedger(env, answers as never, tickFlags(env))
    return { db, queries, batches, N }
  }

  test('one budget of new movements (100) for the whole cron tick, Base and Monad sharing it: 47 accounts (three with a Monad sleeve), one with 100 new movements on each chain; D1 queries of the tick stay under 1,000 and no batch holds more than the budget and its four rows', async () => {
    const { db, queries, batches, N } = await tick({ monad: 3, together: true })
    const count = (table: string, chain: number) => (db.raw.query(`SELECT COUNT(*) AS n FROM ${table} WHERE chain_id = ${chain}`).get() as { n: number }).n
    // Every account has its value and day, on both chains.
    for (const chain of [CHAIN, 143]) {
      expect(count('account_snapshot_latest', chain)).toBe(chain === 143 ? 3 : N)
      expect(count('account_daily', chain)).toBe(chain === 143 ? 3 : N)
    }
    // The one that fits was written whole (value, day, its 100 movements, its cover); the Monad heavy one, the budget spent, value and day only, and its movements by the
    // separate writer.
    expect(batches.filter((n) => n === 2 + 100 + 1)).toHaveLength(1)
    // No batch of the tick holds more than the budget and its four rows (value, day, cover, and one more): the separate writer's flows batch is the one that is not
    // bounded by it, so it is named here: it carries the movements that did not fit (the Monad heavy account's 100), and nothing else is that large.
    const big = batches.filter((n) => n > 100 + 4)
    expect(big).toEqual([]) // the 100 movements of the Monad heavy account go in a batch of exactly 100
    expect(batches.filter((n) => n >= 100)).toEqual(expect.arrayContaining([100, 2 + 100 + 1]))
    expect(db.raw.query("SELECT COUNT(*) AS n FROM account_flows WHERE account_key = 'acct-143-2'").get()).toEqual({ n: 100 })
    expect(queries).toBeLessThanOrEqual(1_000)
  })

  test('how far the cron is from the limit as accounts grow: a Monad sleeve on all 47 accounts, flag off and on (queries counted as D1 counts them)', async () => {
    const off = await tick({ monad: 47, together: false })
    const on = await tick({ monad: 47, together: true })
    // Batching a pull's rows cannot cost more queries than writing them one by one.
    expect(on.queries).toBeLessThanOrEqual(off.queries)
    if (process.env.SHOW_TICK) console.log('TICK_QUERIES off', off.queries, 'on', on.queries)
  })

  test('the separate writer keeps the guard with the flag on: an older cover never takes out the open or the mint of a newer one, a cover taken back at the same block does, and the next good cover clears', async () => {
    const withCover = (through: number | undefined, open: string[], updated: string) => {
      const p = pull(through ?? 1000, at('09:00'), 100, [flowA], through, { safes: [] }) // no Safe read: the separate writer alone writes its cover
      ;(p.receipts![0] as { cover: unknown }).cover = { from: 900, ...(through === undefined ? {} : { through }), open, mints: [] }
      return [p, new Date(`${DAY}T${updated}:00Z`)] as const
    }
    const db = seed()
    const cover = () => db.raw.query('SELECT through_block, open_json FROM account_flow_cover').all()
    const run = async (through: number | undefined, open: string[], updated: string) => {
      const [p, at2] = withCover(through, open, updated)
      await pullYieldLedger(db, 'http://op', 's', fetcher(p), at2, ON)
    }
    await run(1000, [], '09:00')
    await run(1100, ['0xopen'], '09:05') // a newer pull: its open stands
    await run(1000, [], '09:10') // an older block, a later pull: it never takes the open out
    expect(cover()).toEqual([{ through_block: 1100, open_json: '["0xopen"]' }])
    await run(1100, [], '09:15') // taken back at the same block: the newer word
    expect(cover()).toEqual([{ through_block: 1100, open_json: '[]' }])
    // A cover with no through block: the later pull wins, both ways; the next good one clears it.
    await run(undefined, ['0xother'], '09:20')
    expect(cover()).toEqual([{ through_block: null, open_json: '["0xother"]' }])
    await run(undefined, [], '09:10') // an older pull that ends late: refused
    expect(cover()).toEqual([{ through_block: null, open_json: '["0xother"]' }])
    await run(1200, [], '09:25') // the next good cover clears it
    expect(cover()).toEqual([{ through_block: 1200, open_json: '[]' }])
    // With the flag off it is the writer that was: the later pull replaces whatever is there.
    const off = seed()
    const [p1, t1] = withCover(1100, ['0xopen'], '09:05')
    const [p2, t2] = withCover(1000, [], '09:10')
    await pullYieldLedger(off, 'http://op', 's', fetcher(p1), t1)
    await pullYieldLedger(off, 'http://op', 's', fetcher(p2), t2)
    expect(off.raw.query('SELECT through_block, open_json FROM account_flow_cover').all()).toEqual([{ through_block: 1000, open_json: '[]' }])
  })

  test('same block, two answers: the pull that started later stands, however late the earlier one ends (through the batch and through the separate writer)', async () => {
    const answer = (through: number, open: string[], safes: SnapshotWire['safes']) => {
      const p = pull(through, at('09:00'), 100, [flowA], through, { safes })
      ;(p.receipts![0] as { cover: unknown }).cover = { from: 900, through, open, mints: [] }
      return p
    }
    const sequence = async (safes: SnapshotWire['safes']) => {
      const db = seed()
      const go = (p: SnapshotWire, hhmm: string) => pullYieldLedger(db, 'http://op', 's', fetcher(p), new Date(`${DAY}T${hhmm}:00Z`), ON)
      await go(answer(900, ['gap'], safes), '09:05') // pull 2 takes the cover back at block 900 with its open
      await go(answer(900, [], safes), '09:00') // pull 1 started earlier, read the same block, and ends late
      return db.raw.query('SELECT through_block, open_json FROM account_flow_cover').all()
    }
    // Through the batch: the Safe is read (in `safes`).
    expect(await sequence([safe(100)])).toEqual([{ through_block: 900, open_json: '["gap"]' }])
    // Through the separate writer: a Safe that is in `receipts` and not in `safes` (the operator sends those for a Safe that left).
    expect(await sequence([])).toEqual([{ through_block: 900, open_json: '["gap"]' }])
  })

  test('a Safe that left: its older cover never takes out the open that made the figure partial', async () => {
    const db = seed()
    const left = (through: number, open: string[], updated: string) => {
      const p = pull(through, at('09:00'), 0, [flowA], through, { safes: [safe(0, { active: false, armed: false })] })
      ;(p.receipts![0] as { cover: unknown }).cover = { from: 900, through, open, mints: [] }
      return pullYieldLedger(db, 'http://op', 's', fetcher(p), new Date(`${DAY}T${updated}:00Z`), ON)
    }
    await left(2000, ['0xopen'], '09:05')
    await left(1500, [], '09:10')
    expect(db.raw.query('SELECT through_block, open_json FROM account_flow_cover').all()).toEqual([{ through_block: 2000, open_json: '["0xopen"]' }])
  })

  test('if value and day cannot be written either, the separate writer does not write that Safe\'s cover (a cover ahead of its value); a second Safe that works is written whole', async () => {
    const db = seed()
    const second = '0x00000000000000000000000000000000000000b2'
    db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('acct-b', 'u1', ${CHAIN}, '${second}', '[]', 'c2', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
    recording(db)
    const batch = db.batch
    // The first Safe's value is refused (every batch that holds its latest row); the second's goes in.
    db.batch = async (s) => {
      const first = s.some((x) => /account_snapshot_latest/.test(((x as unknown as { rec?: Rec }).rec?.sql ?? '')) && (x as unknown as { rec: Rec }).rec.values.includes(SAFE))
      if (first) throw new Error('D1 refused the value')
      return batch(s)
    }
    const body = pull(1000, at('09:00'), 100, [flowA])
    body.safes.push({ ...safe(70), safe: second })
    ;(body.receipts as unknown[]).push({ safe: second, days: [], flows: [flowB], cover: { from: 900, through: 1000, open: [], mints: [] } })
    const err = console.error
    console.error = () => undefined
    try {
      await pullYieldLedger(db, 'http://op', 's', fetcher(body), NOW, ON).catch(() => undefined)
    } finally {
      console.error = err
    }
    expect(db.raw.query('SELECT account_key FROM account_snapshot_latest').all()).toEqual([{ account_key: 'acct-b' }])
    expect(db.raw.query('SELECT account_key FROM account_flow_cover').all()).toEqual([{ account_key: 'acct-b' }])
  })

  test('an account lookup that throws also holds the Safe: no cover for it from the separate writer; a second Safe that works is written whole', async () => {
    const db = seed()
    const second = '0x00000000000000000000000000000000000000b2'
    db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('acct-b', 'u1', ${CHAIN}, '${second}', '[]', 'c2', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
    const prepare = db.prepare
    db.prepare = (sql: string) => {
      const st = prepare(sql)
      if (!/SELECT account_key, env, is_test FROM accounts/.test(sql)) return st
      const bind = st.bind.bind(st)
      st.bind = (...v) => {
        const b = bind(...v)
        const first = b.first.bind(b)
        // The snapshot's own lookup of the first Safe throws (once); every other lookup, the writers' too, answers.
        b.first = (async () => {
          if (v.includes(SAFE) && !lookedUp.has(SAFE)) {
            lookedUp.add(SAFE)
            throw new Error('D1 lookup failed')
          }
          return first()
        }) as typeof b.first
        return b
      }
      return st
    }
    const lookedUp = new Set<string>()
    const body = pull(1000, at('09:00'), 100, [flowA])
    body.safes.push({ ...safe(70), safe: second })
    ;(body.receipts as unknown[]).push({ safe: second, days: [], flows: [flowB], cover: { from: 900, through: 1000, open: [], mints: [] } })
    const err = console.error
    console.error = () => undefined
    try {
      await pullYieldLedger(db, 'http://op', 's', fetcher(body), NOW, ON).catch(() => undefined)
    } finally {
      console.error = err
    }
    // The first Safe has no value and no cover (the separate writer leaves it alone: held); the second is whole.
    expect(db.raw.query('SELECT account_key FROM account_snapshot_latest').all()).toEqual([{ account_key: 'acct-b' }])
    expect(db.raw.query('SELECT account_key FROM account_flow_cover').all()).toEqual([{ account_key: 'acct-b' }])
  })

  test('a batch of nothing but value and day is not tried twice when it fails (no movements, no cover)', async () => {
    const db = seed()
    const log = recording(db)
    const batch = db.batch
    let tries = 0
    db.batch = async (s) => {
      if (s.some((x) => /account_snapshot_latest/.test(((x as unknown as { rec?: Rec }).rec?.sql ?? '')))) {
        tries++
        throw new Error('D1 refused')
      }
      return batch(s)
    }
    const body = pull(1000, at('09:00'), 100, [])
    ;(body.receipts as unknown[]).length = 0
    const err = console.error
    console.error = () => undefined
    try {
      await pullYieldLedger(db, 'http://op', 's', fetcher(body), NOW, ON).catch(() => undefined)
    } finally {
      console.error = err
    }
    expect(tries).toBe(1)
    expect(log.length).toBeGreaterThan(0)
  })

  test('two receipts entries for one Safe go to the separate writer (it writes both); a null entry and a cover with no movements cost nothing', async () => {
    const db = seed()
    const log = recording(db)
    const two = pull(1000, at('09:00'), 100, [flowA])
    ;(two.receipts as unknown[]).push({ safe: SAFE, days: [], flows: [flowB], cover: { from: 900, through: 1000, open: [], mints: [] } })
    await pullYieldLedger(db, 'http://op', 's', fetcher(two), NOW, ON)
    expect(rows(db).latest).toHaveLength(1)
    expect(rows(db).flows.map((f) => (f as { flow_id: string }).flow_id).sort()).toEqual([flowA.id, flowB.id].sort())
    // A null entry among the receipts: the value and day are written first, as the writer that was did (the later receipts writer then fails the pull, as it always did).
    const withNull = seed()
    const nul = pull(1000, at('09:00'), 100, [flowA])
    ;(nul.receipts as unknown[]).unshift(null)
    await pullYieldLedger(withNull, 'http://op', 's', fetcher(nul), NOW, ON).catch(() => undefined)
    expect(rows(withNull).latest).toHaveLength(1)
    expect(rows(withNull).daily).toHaveLength(1)
    // A cover and no movements: no SELECT of the known ones for it.
    const only = seed()
    const log2 = recording(only)
    const coverOnly = pull(1000, at('09:00'), 100, [])
    await pullYieldLedger(only, 'http://op', 's', fetcher(coverOnly), NOW, ON)
    expect(log2.filter((x) => !('batch' in x) && /FROM account_flows/.test(x.sql))).toHaveLength(0)
    expect(log.length).toBeGreaterThan(0)
  })

  test('Safes that left (withoutLeft) keep their receipts: the batch takes them from the read as the separate writer took them', async () => {
    const db = seed()
    const left = pull(1000, at('09:00'), 0, [flowA], 1000, { safes: [safe(0, { active: false, armed: false })] })
    await pullYieldLedger(db, 'http://op', 's', fetcher(left), NOW, ON)
    const off = seed()
    await pullYieldLedger(off, 'http://op', 's', fetcher(left), NOW)
    expect(rows(db)).toEqual(rows(off))
  })
})

import { loadVsIdle } from '../../src/api/accounts/vs-idle.ts'

describe('the switch is one row of the shared D1, read once at the start of each pull', () => {
  const flag = (db: ReturnType<typeof memoryD1>, name: string, on: boolean) =>
    db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES (?, ?, 'ot', 'test', ?)`).run(name, on ? 1 : 0, new Date().toISOString())
  const run = async (db: ReturnType<typeof memoryD1>) => {
    const env = { DB: db, OPERATOR_URL: 'http://op', OPERATOR_SECRET: 's' } as never
    const log = recording(db)
    await runYieldLedger(env, fetcher(pull(1000, at('09:00'), 100, [flowA])), tickFlags(env))
    return log
  }
  const together = (log: Awaited<ReturnType<typeof run>>) => log.some((x) => 'batch' in x && x.batch.some((s) => /account_snapshot_latest/.test(s.sql)) && x.batch.some((s) => /account_flow_cover/.test(s.sql)))

  test('no row: the writer that was; the row on: together; the row off again: the writer that was', async () => {
    const fresh = (...rows: [string, boolean][]) => {
      const d = seed()
      for (const [name, on] of rows) flag(d, name, on)
      return d
    }
    expect(together(await run(fresh(['yield_ledger', true])))).toBe(false)
    expect(together(await run(fresh(['yield_ledger', true], ['ledger_together', true])))).toBe(true)
    expect(together(await run(fresh(['yield_ledger', true], ['ledger_together', true], ['ledger_together', false])))).toBe(false)
  })

  test('the switch on without the ledger flag: nothing is pulled at all', async () => {
    const db = seed()
    flag(db, 'ledger_together', true)
    const log = await run(db)
    expect(log.length).toBe(0)
  })

  test('a flag that cannot be read counts as off: no flags table, no together', async () => {
    const db = seed()
    db.raw.exec('DROP TABLE ops_flag_changes')
    const log = await run(db)
    expect(together(log)).toBe(false)
  })
})

describe('a pull that started before the switch ends after one that started after', () => {
  test('the old writer puts an older read over the newer one the new writer wrote: partial and waiting, with no net, never a loss', async () => {
    const db = seed()
    const deposit: Flow = { id: 'in:0xc:0', t: t('09:03'), kind: 'in', usdc: String(50 * USDC) }
    // The new writer's pull of block 600 (a deposit at 09:03 between the two reads) lands whole.
    const covering = (p: SnapshotWire) => ((p.receipts![0] as { cover: { from: number } }).cover.from = 50, p)
    await pullYieldLedger(db, 'http://op', 's', fetcher(covering(pull(600, at('09:05'), 150, [flowA, deposit]))), NOW, ON)
    // The old writer's pull of block 500, started before the switch, ends now: its older value over, the flows it knows, its cover.
    await pullYieldLedger(db, 'http://op', 's', fetcher(covering(pull(500, at('09:00'), 100, [flowA]))), NOW, false)
    const v = await loadVsIdle(db, 'u1', NOW)
    // The deposit (09:03) is inside the span of the old read (09:00): the figure waits for the next pull, with no net, never a loss.
    expect(v.wait).toBe('movement')
    expect(v.breakdown?.netUsd).toBeNull()
  })
})

describe('what a reader sees after every write of a pull', () => {
  async function nets(together: boolean, withdrawal = false) {
    const db = seed()
    const covering = (p: SnapshotWire) => ((p.receipts![0] as { cover: { from: number } }).cover.from = 50, p)
    await pullYieldLedger(db, 'http://op', 's', fetcher(covering(pull(500, at('09:00'), 100, [flowA]))), NOW, together)
    const seen: (number | null | undefined)[] = []
    // The reader itself sends batches (its stamp): looking must not look again.
    let looking = false
    const look = async () => {
      if (looking) return
      looking = true
      try {
        seen.push((await loadVsIdle(db, 'u1', NOW)).breakdown?.netUsd)
      } finally {
        looking = false
      }
    }
    const prepare = db.prepare
    db.prepare = (sql: string) => {
      const st = prepare(sql)
      const bind = st.bind.bind(st)
      st.bind = (...v) => {
        const b = bind(...v)
        const run = b.run.bind(b)
        b.run = async () => {
          const r = await run()
          await look()
          return r
        }
        return b
      }
      return st
    }
    const batch = db.batch
    db.batch = async (s) => {
      const r = await batch(s)
      await look()
      return r
    }
    const move: Flow = withdrawal ? { id: 'out:0xd:0', t: t('09:03'), kind: 'out', usdc: String(40 * USDC) } : { id: 'in:0xc:0', t: t('09:03'), kind: 'in', usdc: String(50 * USDC) }
    await pullYieldLedger(db, 'http://op', 's', fetcher(covering(pull(600, at('09:05'), withdrawal ? 60 : 150, [flowA, move]))), NOW, together)
    return seen
  }
  for (const together of [false, true])
    for (const withdrawal of [false, true])
      test(`${together ? 'together' : 'the writer that was'}, ${withdrawal ? 'a withdrawal' : 'a deposit'} between the reads: at no write is a loss shown`, async () => {
        const seen = await nets(together, withdrawal)
        expect(seen.length).toBeGreaterThan(0)
        // The net is the deposited amount's gain: never negative (a deposit the value lacks, a withdrawal it still holds), and when it is
        // not known it is null (the figure waits).
        for (const n of seen) expect(n == null || n >= -0.01).toBe(true)
      })
})
