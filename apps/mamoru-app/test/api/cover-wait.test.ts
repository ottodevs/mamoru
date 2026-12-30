import { describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { loadVsIdle } from '../../src/api/accounts/vs-idle.ts'
import { loadValueSeries } from '../../src/api/accounts/value-series.ts'
import { READ_SPAN_S } from '../../src/api/flow-cover.ts'

// otto/mamoru#633: one rule for when the net is whole, and the way a figure that is missing says that it is on its way. Two Workers write the
// same D1 (production keeps the old writer until Friday), and their rows come one inside the other: no order may show a deposit as a loss or a
// withdrawal as a gain.
//
// The rule, for every chain that places value (by its latest row, or by what its day rows carry after the transfers between the owner's Safes):
//  a. its newest day row is of the day and the block of its latest row; b. its cover reaches that block; c. no deposit or withdrawal is dated
//  inside the span before the read (READ_SPAN_S), the cover at that block or past it.

const USDC = 1_000_000
const D0 = '2026-11-06'
const S1 = '0x00000000000000000000000000000000000000b1'
const S2 = '0x00000000000000000000000000000000000000c1'
const iso = (day: string, hhmm: string, ss = '00') => `${day}T${hhmm}:${ss}.000Z`
const unix = (day: string, hhmm: string, ss = '00') => Date.parse(iso(day, hhmm, ss)) / 1000
const NOW = new Date(iso(D0, '18:00'))
const LATER = new Date(iso(D0, '18:10'))

function seed() {
  const db = memoryD1()
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('u1', 'a@example.com', '2026-10-01T00:00:00.000Z')`)
  const acct = (key: string, chain: number, safe: string, cred: string) =>
    db.raw.exec(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at) VALUES ('${key}', 'u1', ${chain}, '${safe}', '[]', '${cred}', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`)
  acct('base-u1', 8453, S1, 'c1')
  acct('monad-u1', 143, S2, 'c2')
  return db
}
type Db = ReturnType<typeof seed>
// The four writes of a pull, as the old writer does them, one by one (and unconditionally: an older block over a newer one).
const w = {
  latest: (db: Db, chain: number, key: string, block: number, readAt: string, total: number, updatedAt: string) =>
    db.raw.exec(`INSERT OR REPLACE INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at) VALUES (${chain}, '${key}', '${key}', 'prod', ${block}, '${readAt}', 1, 0, ${total}, 0, 0, ${total}, '[]', '${updatedAt}')`),
  day: (db: Db, chain: number, key: string, day: string, total: number, open: number, close: number) =>
    db.raw.exec(`INSERT OR REPLACE INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc) VALUES ('${day}', ${chain}, '${key}', '${key}', 'prod', ${open}, ${close}, ${total}, ${total}, 0, ${total}, 0, 0)`),
  flow: (db: Db, chain: number, key: string, id: string, kind: 'in' | 'out', at: number, usdc: number) =>
    db.raw.exec(`INSERT OR IGNORE INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (${chain}, '${key}', '${id}', '${kind}', ${at}, ${usdc * USDC}, '${iso(D0, '17:56')}')`),
  cover: (db: Db, chain: number, key: string, through: number, from = 50) =>
    db.raw.exec(`INSERT OR REPLACE INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (${chain}, '${key}', ${from}, ${through}, '[]', '[]', '${iso(D0, '17:56')}')`),
}
const series = async (db: Db, now = NOW) => (await loadValueSeries(db, 'u1', now)).netDeposited
const net = async (db: Db, now = NOW) => (await loadVsIdle(db, 'u1', now)).breakdown?.netUsd

/** One read of the Base Safe: its block, when it ended, its value, the movements it knows (all of them, the operator sends the history) and its cover. */
type Move = [id: string, kind: 'in' | 'out', day: string, hhmm: string, usdc: number, ss?: string]
type Read = { day: string; block: number; hhmm: string; total: number; moves: Move[]; written?: string }
const stepsOf = (db: Db, r: Read) => {
  const written = r.written ?? iso(r.day, r.hhmm, '30')
  return {
    latest: () => w.latest(db, 8453, 'base-u1', r.block, iso(r.day, r.hhmm), r.total * USDC, written),
    day: () => w.day(db, 8453, 'base-u1', r.day, r.total * USDC, 400, r.block),
    flows: () => r.moves.forEach(([id, kind, day, hhmm, usdc, ss]) => w.flow(db, 8453, 'base-u1', id, kind, unix(day, hhmm, ss), usdc)),
    cover: () => w.cover(db, 8453, 'base-u1', r.block),
  }
}
const ORDER = ['latest', 'day', 'flows', 'cover'] as const
const inOrder = (db: Db, r: Read) => ORDER.forEach((k) => stepsOf(db, r)[k]())

const first: Move = ['in:a', 'in', D0, '08:00', 100]
const DM = '2026-11-05'
/** The account's first day, the day before: funded with 100, so that what happens on D0 is not hidden by the first-day check. */
const funded = (db: Db) => {
  w.day(db, 8453, 'base-u1', DM, 100 * USDC, 300, 310)
  w.flow(db, 8453, 'base-u1', 'in:first', 'in', unix(DM, '10:00'), 100)
}
// Read X at 09:00 worth 100; a deposit of 50 at 09:03; read Y at 09:05 worth 150.
const X: Read = { day: D0, block: 500, hhmm: '09:00', total: 100, moves: [first], written: iso(D0, '17:57') }
const Y: Read = { day: D0, block: 600, hhmm: '09:05', total: 150, moves: [first, ['in:b', 'in', D0, '09:03', 50]], written: iso(D0, '17:58') }
const Yout: Read = { day: D0, block: 600, hhmm: '09:05', total: 60, moves: [first, ['out:b', 'out', D0, '09:03', 40]], written: iso(D0, '17:58') }

describe('the figure waits only for what is on its way', () => {
  test('a cover behind the last read, with the row written minutes ago: wait; it goes when the cover is through', async () => {
    const db = seed()
    const read: Read = { day: D0, block: 600, hhmm: '09:05', total: 150, moves: [first, ['in:b', 'in', D0, '08:30', 50]], written: iso(D0, '17:56') }
    stepsOf(db, read).latest()
    stepsOf(db, read).day()
    stepsOf(db, read).flows()
    w.cover(db, 8453, 'base-u1', 500)
    expect(await series(db)).toMatchObject({ status: 'partial', wait: 'cover-behind' })
    expect((await loadVsIdle(db, 'u1', NOW)).wait).toBe('cover-behind')
    w.cover(db, 8453, 'base-u1', 600)
    const done = await series(db)
    expect(done.status).toBe('complete')
    expect(done.wait).toBeUndefined()
  })

  test('the same, but the rows were written hours ago: partial, not waiting: it is not coming', async () => {
    const db = seed()
    const read: Read = { day: D0, block: 600, hhmm: '09:05', total: 150, moves: [first], written: iso(D0, '10:00') }
    stepsOf(db, read).latest()
    stepsOf(db, read).day()
    stepsOf(db, read).flows()
    w.cover(db, 8453, 'base-u1', 500)
    expect(await series(db)).toMatchObject({ status: 'partial' })
    expect((await series(db)).wait).toBeUndefined()
  })

  test('no cover at all, or one that starts late: partial, no wait', async () => {
    const db = seed()
    inOrder(db, X)
    db.raw.exec('DELETE FROM account_flow_cover')
    expect((await series(db)).wait).toBeUndefined()
    w.cover(db, 8453, 'base-u1', 500, 700)
    expect((await series(db)).status).toBe('partial')
    expect((await series(db)).wait).toBeUndefined()
  })

  test('the wait is of the chain the reason names: a cover unread or a movement after the read on another chain is not hidden behind it', async () => {
    const db = seed()
    inOrder(db, { ...X, block: 600, total: 150, moves: [first, ['in:b', 'in', D0, '08:30', 50]] })
    w.cover(db, 8453, 'base-u1', 500) // Base is behind and fresh
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 40 * USDC, iso(D0, '17:56'))
    w.day(db, 143, 'monad-u1', D0, 40 * USDC, 8000, 9000)
    w.flow(db, 143, 'monad-u1', 'in:m', 'in', unix(D0, '08:58'), 40) // Monad: a deposit inside its read's span
    w.cover(db, 143, 'monad-u1', 9000)
    expect((await series(db)).wait).toBeUndefined()
  })

  test('a movement inside the span is its own reason, "movement": it clears with the next pull, not in 20 s', async () => {
    const db = seed()
    inOrder(db, Y)
    expect(await series(db)).toMatchObject({ status: 'partial', wait: 'movement' })
    expect((await loadVsIdle(db, 'u1', NOW)).wait).toBe('movement')
    // The next read, past the span of the deposit: whole.
    inOrder(db, { ...Y, block: 700, hhmm: '09:20', written: iso(D0, '18:07') })
    expect((await series(db, LATER)).status).toBe('complete')
  })

  test('a movement older than the span does not hold the figure back', async () => {
    const db = seed()
    inOrder(db, { ...X, moves: [first, ['in:old', 'in', D0, '08:00', 5]] })
    expect((await series(db)).status).toBe('complete')
    // The span is 11 minutes: a movement 12 minutes before the read is out, 10 minutes before it is in.
    expect(READ_SPAN_S).toBe(660)
    const edge = (min: number) => {
      const d = seed()
      inOrder(d, { ...X, moves: [first, ['in:e', 'in', D0, '08:00', 0.5, undefined]] })
      d.raw.exec(`UPDATE account_flows SET t_s = ${unix(D0, '09:00') - min * 60} WHERE flow_id = 'in:e'`)
      return series(d)
    }
    expect((await edge(12)).status).toBe('complete')
    expect((await edge(10)).status).toBe('partial')
  })
})

describe('the net is never a loss or a gain whatever order two Workers write in', () => {
  /** What a reader may see: the net is not known (null), or it is the true one: both reads are worth what was deposited, a net of zero. */
  const sound = (n: number | null | undefined) => n == null || Math.abs(n) <= 0.01

  test('production reads block 500 and writes after beta wrote block 600: partial, no net', async () => {
    const db = seed()
    inOrder(db, X)
    inOrder(db, Y)
    stepsOf(db, X).latest()
    stepsOf(db, X).day()
    stepsOf(db, X).cover()
    const s = await series(db)
    expect(s.status).toBe('partial')
    expect(await net(db)).toBeNull()
  })

  // Every way two old writers' four writes can run one inside the other (70 orders), with a deposit and with a withdrawal between their reads.
  const orders = (n: number, m: number): number[][] => (n === 0 ? [Array(m).fill(1)] : m === 0 ? [Array(n).fill(0)] : [...orders(n - 1, m).map((o) => [0, ...o]), ...orders(n, m - 1).map((o) => [1, ...o])])
  for (const [name, a, b] of [['a deposit', X, Y], ['a withdrawal', X, Yout]] as const)
    test(`${name} between two reads, all 70 orders of the two Workers' writes: at no step is a loss or a gain shown`, async () => {
      let steps = 0
      for (const order of orders(4, 4)) {
        const db = seed()
        const A = stepsOf(db, a)
        const B = stepsOf(db, b)
        const next = [0, 0]
        for (const who of order) {
          ;(who === 0 ? A : B)[ORDER[next[who]!++]!]()
          expect(sound(await net(db))).toBe(true)
          steps++
        }
      }
      expect(steps).toBe(70 * 4 * 2)
    }, 60_000)

  test('case 1: 23:59 at block 500 worth 100; the other Worker writes the next day\'s close (600, 150) and stops; the first puts back its latest and cover', async () => {
    const day1 = '2026-11-07'
    const db = seed()
    funded(db)
    inOrder(db, { day: D0, block: 500, hhmm: '23:59', total: 100, moves: [], written: iso(D0, '23:59', '30') })
    w.day(db, 8453, 'base-u1', day1, 150 * USDC, 500, 600) // the other Worker: tomorrow's close, of block 600, and it stops (its flows are not written)
    w.latest(db, 8453, 'base-u1', 500, iso(D0, '23:59'), 100 * USDC, iso(day1, '00:05')) // the first puts back its latest ...
    w.cover(db, 8453, 'base-u1', 500) // ... and its cover
    const at = new Date(iso(day1, '00:06'))
    // Without the rule the newest day row (150) is read as the value against 100 deposited: a gain of 50 that was never made.
    expect((await series(db, at)).status).toBe('partial')
    expect(await net(db, at)).toBeNull()
  })

  test('case 2: a sleeve with dust read at 500, a deposit two minutes before read_at, the other Worker writes 600 whole, the first puts back its dust and close and stops before the cover', async () => {
    const db = seed()
    funded(db)
    const dust = 0.005
    const deposit: Move = ['in:d', 'in', D0, '08:58', 100] // two minutes before the read of 09:00
    const whole: Read = { day: D0, block: 600, hhmm: '09:05', total: 200, moves: [deposit], written: iso(D0, '17:56') }
    inOrder(db, whole) // the other Worker, whole: value, flows, cover through 600
    w.latest(db, 8453, 'base-u1', 500, iso(D0, '09:00'), Math.round(dust * USDC), iso(D0, '17:57')) // the first: dust at 500 ...
    w.day(db, 8453, 'base-u1', D0, Math.round(dust * USDC), 400, 500) // ... its close, and it stops: no cover
    const s = await series(db)
    expect(s.status).toBe('partial') // the cover (600) is past the read (500) and the deposit is inside the span
    expect(sound(await net(db))).toBe(true)
    expect(await net(db)).toBeNull()
  })

  test('case 3: read X worth 100, a full withdrawal, read Y worth 0, 320 s after it; latest X, latest Y, day Y, day X, cover X, flows and cover Y', async () => {
    const db = seed()
    funded(db)
    const out: Move = ['out:w', 'out', D0, '09:00', 100, '40'] // 09:00:40
    const rx: Read = { day: D0, block: 500, hhmm: '09:00', total: 100, moves: [], written: iso(D0, '17:57') }
    const ry: Read = { day: D0, block: 600, hhmm: '09:06', total: 0, moves: [out], written: iso(D0, '17:58') } // 09:06:00 = 320 s after the withdrawal
    const X1 = stepsOf(db, rx)
    const Y1 = stepsOf(db, ry)
    const seen: (number | null | undefined)[] = []
    for (const step of [X1.latest, Y1.latest, Y1.day, X1.day, X1.cover, Y1.flows, Y1.cover]) {
      step()
      seen.push(await net(db))
      expect(sound(seen.at(-1))).toBe(true)
    }
    // The end of it: day X (100, block 500) under latest Y (0, block 600): the day row does not follow the latest row, so the net is not known.
    expect((await series(db)).status).toBe('partial')
    expect(seen.at(-1)).toBeNull()
  })
})

describe('a Safe that left', () => {
  test('left and emptied by a transfer to another Safe: its stale day row asks nothing of the rule, so it never traps its owner in n/a', async () => {
    // The replayed left sleeve of flow-cover.test.ts: Monad day rows hold 400 that Base now holds; the transfers carry it out. Here, the rule alone:
    const db = seed()
    inOrder(db, X)
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 0, iso(D0, '17:56'))
    w.day(db, 143, 'monad-u1', D0, 0, 8000, 8010) // nothing carried, an old row at 0: a sleeve that left
    w.cover(db, 143, 'monad-u1', 9000)
    expect((await series(db)).status).toBe('complete')
  })
  test('left and emptied by a withdrawal: the old writer leaves its last day row with the value from before (never brought to 0): the net is not known; that stale row is an older fault with its own ticket', async () => {
    const db = seed()
    inOrder(db, X)
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 0, iso(D0, '10:00'))
    w.day(db, 143, 'monad-u1', D0, 40 * USDC, 8000, 8010) // the value of its last read before it was emptied, never brought to 0
    w.flow(db, 143, 'monad-u1', 'in:m', 'in', unix(D0, '07:00'), 40)
    w.flow(db, 143, 'monad-u1', 'out:m', 'out', unix(D0, '08:30'), 40)
    w.cover(db, 143, 'monad-u1', 9000)
    expect((await series(db)).status).toBe('partial')
    expect((await series(db)).wait).toBeUndefined() // old rows: it is not coming
  })
})

describe('a reader paused across a commit', () => {
  /** Runs `commit` when the reader starts the n-th read of the day rows (two sleeves: two reads an attempt), and counts those reads. */
  function pausing(db: Db, commit: (n: number) => void, at: number[]) {
    const reads = { n: 0 }
    const prepare = db.prepare
    db.prepare = (sql: string) => {
      if (/FROM account_daily WHERE chain_id = \? AND account_key = \? ORDER BY day$/.test(sql.trim().replace(/\s+/g, ' ')) && /total_close_usdc, fees_close_usdc/.test(sql)) {
        reads.n++
        if (at.includes(reads.n)) commit(reads.n)
      }
      return prepare(sql)
    }
    return reads
  }
  test('it reads again, and shows the new pull whole: value, flows and cover of one read', async () => {
    const db = seed()
    inOrder(db, X)
    const next: Read = { day: D0, block: 700, hhmm: '09:20', total: 100, moves: [first], written: iso(D0, '17:58') }
    const reads = pausing(db, () => inOrder(db, next), [1])
    expect(await series(db)).toMatchObject({ status: 'complete', usd: 100 })
    expect(reads.n).toBe(4) // the second attempt (two Safes, two reads of day rows each)
    expect(await net(db)).not.toBeNull()
  })
  test('it was moved under twice: both attempts happen, and the answer is partial, waiting only because rows were written minutes ago', async () => {
    const db = seed()
    inOrder(db, X)
    const reads = pausing(db, (n) => inOrder(db, { ...X, block: 600 + n * 100, hhmm: `09:${10 + n}`, written: iso(D0, '17:58') }), [1, 3])
    const s = await series(db)
    expect(reads.n).toBe(4) // reached the second attempt, not a third
    expect(s.status).toBe('partial')
    expect(s.wait).toBe('cover-behind')
  })
  test('moved under twice with nothing written lately: partial and no wait (no reason stands for it)', async () => {
    const db = seed()
    inOrder(db, { ...X, written: iso(D0, '08:00') })
    const reads = pausing(db, (n) => w.latest(db, 8453, 'base-u1', 600 + n, iso(D0, '09:10'), 100 * USDC, iso(D0, '08:01')), [1, 3])
    const s = await series(db)
    expect(reads.n).toBe(4)
    expect(s.status).toBe('partial')
    expect(s.wait).toBeUndefined()
  })
})
