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
/** What a reader may see: the net is not known (null), or it is the true one (both reads are worth what was deposited: a net of zero). */
const sound = (n: number | null | undefined) => n == null || Math.abs(n) <= 0.01
const bridgeRow = (db: Db, id: string, direction: 'out' | 'home', usdc: number, state: string, burnBlock: number | null, mintedBlock: number | null) =>
  db.raw.exec(`INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at) VALUES ('${id}', '${direction}', 'base-u1', 'prod', ${usdc * USDC}, '${state}', ${burnBlock ?? 'NULL'}, NULL, ${mintedBlock ?? 'NULL'}, NULL, '${iso(D0, '09:00')}')`)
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
// The reads of the orders below: the account was funded the day before (100), so the first day is explained and cannot hide a mismatch.
const X2: Read = { ...X, moves: [] }
const Y2: Read = { ...Y, moves: [['in:b', 'in', D0, '09:03', 50]] }
const Y2out: Read = { ...Yout, moves: [['out:b', 'out', D0, '09:03', 40]] }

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
  for (const [name, a, b] of [['a deposit', X2, Y2], ['a withdrawal', X2, Y2out]] as const)
    test(`${name} between two reads, all 70 orders of the two Workers' writes: at no step is a loss or a gain shown`, async () => {
      let steps = 0
      for (const order of orders(4, 4)) {
        const db = seed()
        funded(db)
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
  test('left and emptied by a transfer to another Safe: the real 400 day row, the bridges and a cover past the latest read; complete, never trapped in n/a', async () => {
    const db = seed()
    const bridge = (id: string, direction: 'out' | 'home', usdc: number, burnBlock: number, burnAt: string | null, mintedBlock: number) =>
      db.raw.exec(`INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at) VALUES ('${id}', '${direction}', 'base-u1', 'prod', ${usdc * USDC}, 'minted', ${burnBlock}, ${burnAt === null ? 'NULL' : `'${burnAt}'`}, ${mintedBlock}, NULL, '2026-11-05T12:00:00.000Z')`)
    // Base: funded 1000 on the 4th, 500 more on the 5th; the 6th it holds 1500 (what Monad sent home included), read through block 700.
    w.day(db, 8453, 'base-u1', '2026-11-04', 1000 * USDC, 100, 110)
    w.day(db, 8453, 'base-u1', '2026-11-05', 1100 * USDC, 300, 310)
    w.day(db, 8453, 'base-u1', D0, 1500 * USDC, 600, 700)
    w.latest(db, 8453, 'base-u1', 700, iso(D0, '17:55'), 1500 * USDC, iso(D0, '17:56'))
    w.flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', unix('2026-11-04', '09:00'), 1000)
    w.flow(db, 8453, 'base-u1', 'in:0xb:0', 'in', unix('2026-11-05', '09:00'), 500)
    // Monad: 400 bridged there on the 5th, sent home on the 6th (burn at Monad block 9100, after its last read, 9000); its day rows hold the 400 still.
    w.day(db, 143, 'monad-u1', '2026-11-05', 400 * USDC, 7100, 7110)
    w.day(db, 143, 'monad-u1', D0, 400 * USDC, 8000, 8010)
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 0, iso(D0, '17:56'))
    bridge('b1', 'out', 400, 350, '2026-11-05T11:00:00.000Z', 7000)
    bridge('b2', 'home', 400, 9100, null, 605)
    db.raw.exec(`INSERT OR REPLACE INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (8453, 'base-u1', 50, 700, '[]', '[{"block":605,"t":${unix(D0, '10:30')},"usdc":"${400 * USDC}"}]', '${iso(D0, '17:56')}')`)
    // The Monad operator vouches the left Safe through its current block (12000), past its last read (9000).
    db.raw.exec(`INSERT OR REPLACE INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (143, 'monad-u1', 6000, 12000, '[]', '[{"block":7000,"t":${unix('2026-11-05', '12:00')},"usdc":"${400 * USDC}"}]', '${iso(D0, '17:56')}')`)
    expect((await loadValueSeries(db, 'u1', NOW)).points.at(-1)?.usd).toBe(1500) // Monad's carried 400 is out: it counts on Base
    expect((await series(db)).status).toBe('complete')
  })
  test('a Safe emptied by a withdrawal 3 minutes before its last read and never read again: the owner keeps the figure (Base is not held for it)', async () => {
    const db = seed()
    funded(db)
    inOrder(db, { ...X2, total: 100 })
    // Monad: 40 deposited the day before, withdrawn at 08:57; its last read, 09:00, holds 0 and its day row carries it. No read after.
    w.day(db, 143, 'monad-u1', DM, 40 * USDC, 7000, 7010)
    w.flow(db, 143, 'monad-u1', 'in:m', 'in', unix(DM, '09:00'), 40)
    w.flow(db, 143, 'monad-u1', 'out:m', 'out', unix(D0, '08:57'), 40)
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 0, iso(D0, '09:01'))
    w.day(db, 143, 'monad-u1', D0, 0, 8000, 9000)
    w.cover(db, 143, 'monad-u1', 9000, 6000)
    expect((await series(db, LATER)).status).toBe('complete')
  })
  /** An emptied Monad whose last read (09:00, block 9000) holds 0 after a withdrawal at 08:57; Base whole. */
  const emptiedMonad = () => {
    const db = seed()
    funded(db)
    inOrder(db, { ...X2, total: 100 })
    w.day(db, 143, 'monad-u1', DM, 40 * USDC, 7000, 7010)
    w.flow(db, 143, 'monad-u1', 'in:m', 'in', unix(DM, '09:00'), 40)
    w.flow(db, 143, 'monad-u1', 'out:m', 'out', unix(D0, '08:57'), 40)
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 0, iso(D0, '09:01'))
    w.day(db, 143, 'monad-u1', D0, 0, 8000, 9000)
    w.cover(db, 143, 'monad-u1', 9000, 6000)
    return db
  }
  // A mint and the withdrawal of it inside one read would be excused with the burn already out of the other chain: a false gain. So no excuse while a
  // transfer towards the empty chain is not minted at or before the block its read holds, or when the transfers are unknown.
  test('no excuse: Base to Monad, burned and not minted yet', async () => {
    const db = emptiedMonad()
    bridgeRow(db, 'b-out', 'out', 40, 'burned', 450, null)
    expect((await series(db, LATER)).status).toBe('partial')
  })
  test('no excuse: Base to Monad, minted after the block Monad\'s read holds (9001)', async () => {
    const db = emptiedMonad()
    bridgeRow(db, 'b-out', 'out', 40, 'minted', 450, 9001)
    expect((await series(db, LATER)).status).toBe('partial')
  })
  test('no excuse: home to an empty Base, burned and not minted yet', async () => {
    const db = seed()
    funded(db)
    w.day(db, 8453, 'base-u1', D0, 0, 400, 500)
    w.flow(db, 8453, 'base-u1', 'out:b', 'out', unix(D0, '08:57'), 100)
    w.latest(db, 8453, 'base-u1', 500, iso(D0, '09:00'), 0, iso(D0, '09:01'))
    w.cover(db, 8453, 'base-u1', 500)
    bridgeRow(db, 'b-home', 'home', 40, 'burned', 8700, null)
    expect((await series(db, LATER)).status).toBe('partial')
  })
  test('no excuse: the transfers cannot be read', async () => {
    const db = emptiedMonad()
    db.raw.exec('DROP TABLE yield_ledger_bridges')
    expect((await series(db, LATER)).status).toBe('partial')
  })
  test('the excuse stands with no transfer towards the chain, and with one minted at or before the block read (9000)', async () => {
    expect((await series(emptiedMonad(), LATER)).status).toBe('complete')
    const done = emptiedMonad()
    bridgeRow(done, 'b-old', 'out', 40, 'minted', 450, 9000)
    expect((await series(done, LATER)).status).toBe('complete')
  })
  test('a deposit into that emptied Safe after its last read, dust with a deposit inside the span, and a stale day row are still refused', async () => {
    const make = () => {
      const db = seed()
      funded(db)
      inOrder(db, { ...X2, total: 100 })
      w.day(db, 143, 'monad-u1', DM, 40 * USDC, 7000, 7010)
      w.flow(db, 143, 'monad-u1', 'in:m', 'in', unix(DM, '09:00'), 40)
      w.flow(db, 143, 'monad-u1', 'out:m', 'out', unix(D0, '08:57'), 40)
      w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 0, iso(D0, '09:01'))
      w.day(db, 143, 'monad-u1', D0, 0, 8000, 9000)
      w.cover(db, 143, 'monad-u1', 9000, 6000)
      return db
    }
    const afterRead = make()
    w.flow(afterRead, 143, 'monad-u1', 'in:late', 'in', unix(D0, '09:02'), 10) // after the empty read: a deposit is not excused
    expect((await series(afterRead, LATER)).status).toBe('partial')
    const dust = make()
    w.latest(dust, 143, 'monad-u1', 9000, iso(D0, '09:00'), 5_000, iso(D0, '09:01')) // dust (half a cent) ...
    w.flow(dust, 143, 'monad-u1', 'in:d', 'in', unix(D0, '08:58'), 10) // ... with a deposit two minutes before its read
    expect((await series(dust, LATER)).status).toBe('partial')
    const stale = make()
    w.day(stale, 143, 'monad-u1', D0, 40 * USDC, 8000, 8010) // the old writer's day row: the value from before the withdrawal
    expect((await series(stale, LATER)).status).toBe('partial')
  })
  test('a movement in the span blocks by itself while a day row is behind: the reason is movement', async () => {
    const db = seed()
    inOrder(db, Y)
    w.latest(db, 8453, 'base-u1', 700, iso(D0, '09:10'), 150 * USDC, iso(D0, '17:59')) // the latest row moved on, the day row did not
    w.cover(db, 8453, 'base-u1', 700)
    expect(await series(db)).toMatchObject({ status: 'partial', wait: 'movement' })
  })
  test('a movement waits only when every chain that is behind is fresh', async () => {
    const db = seed()
    inOrder(db, Y)
    w.latest(db, 8453, 'base-u1', 700, iso(D0, '09:10'), 150 * USDC, iso(D0, '17:59')) // Base: latest moved on, its day row did not; fresh
    w.cover(db, 8453, 'base-u1', 700)
    // A second chain whose day row is behind its latest row and whose rows are hours old.
    w.day(db, 143, 'monad-u1', D0, 40 * USDC, 8000, 8010)
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '08:00'), 40 * USDC, iso(D0, '08:01'))
    w.flow(db, 143, 'monad-u1', 'in:m', 'in', unix(DM, '09:00'), 40)
    w.cover(db, 143, 'monad-u1', 9000, 6000)
    const s = await series(db)
    expect(s.status).toBe('partial')
    expect(s.wait).toBeUndefined()
    w.latest(db, 143, 'monad-u1', 9000, iso(D0, '08:00'), 40 * USDC, iso(D0, '17:59')) // fresh now
    expect((await series(db)).wait).toBe('movement')
  })
  test('no movement wait when the transfers cannot be read (the excuse and the wait both lean on them)', async () => {
    const db = seed()
    inOrder(db, Y)
    expect((await series(db)).wait).toBe('movement')
    db.raw.exec('DROP TABLE yield_ledger_bridges')
    expect((await series(db)).wait).toBeUndefined()
  })
  test('a cover behind waits only when the chain the reason names is fresh: the stale named chain does not wait, the fresh one does', async () => {
    const make = (monadWritten: string) => {
      const db = seed()
      funded(db)
      inOrder(db, { ...X2, written: iso(D0, '17:58') }) // Base: whole and fresh
      w.flow(db, 143, 'monad-u1', 'in:m', 'in', unix(DM, '09:00'), 40)
      w.day(db, 143, 'monad-u1', DM, 40 * USDC, 7000, 7010)
      w.day(db, 143, 'monad-u1', D0, 40 * USDC, 8000, 9000)
      w.latest(db, 143, 'monad-u1', 9000, iso(D0, '08:55'), 40 * USDC, monadWritten)
      w.cover(db, 143, 'monad-u1', 8500, 6000) // Monad's cover is behind: the reason names Monad
      return db
    }
    const stale = await series(make(iso(D0, '08:00')))
    expect(stale.status).toBe('partial')
    expect(stale.wait).toBeUndefined() // Monad's rows are hours old: it is not coming, whatever Base's rows say
    expect((await series(make(iso(D0, '17:59')))).wait).toBe('cover-behind')
  })
  test('the first day short waits only for a chain that is behind: with its rows in agreement it is not coming', async () => {
    // The account's first day closes at 100 with no flow recorded for it.
    const rows = (db: Db) => {
      w.day(db, 8453, 'base-u1', DM, 100 * USDC, 300, 310)
      inOrder(db, { ...X2, written: iso(D0, '17:58') })
    }
    const agree = seed()
    rows(agree)
    w.flow(agree, 8453, 'base-u1', 'in:z', 'in', unix(D0, '03:00'), 5) // some flow, so that a net exists to be short
    const s1 = await series(agree)
    expect(s1.status).toBe('partial')
    expect(s1.wait).toBeUndefined()
    const behind = seed()
    rows(behind)
    w.flow(behind, 8453, 'base-u1', 'in:z', 'in', unix(D0, '03:00'), 5)
    w.latest(behind, 8453, 'base-u1', 600, iso(D0, '09:05'), 100 * USDC, iso(D0, '17:59')) // latest moved on, the day row is behind
    w.cover(behind, 8453, 'base-u1', 600)
    expect((await series(behind)).wait).toBe('cover-behind')
  })
  test('a mint dated inside the span whose block is at or before the read is not refused (a mint is compared by its block)', async () => {
    const make = (mintT: string, mintBlock = 7000) => {
      const db = seed()
      const bridge = (id: string, direction: 'out' | 'home', usdc: number, burnBlock: number, burnAt: string | null, mintedBlock: number) => db.raw.exec(`INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at) VALUES ('${id}', '${direction}', 'base-u1', 'prod', ${usdc * USDC}, 'minted', ${burnBlock}, ${burnAt === null ? 'NULL' : `'${burnAt}'`}, ${mintedBlock}, NULL, '2026-11-05T12:00:00.000Z')`)
      w.day(db, 8453, 'base-u1', '2026-11-04', 1000 * USDC, 100, 110)
      w.day(db, 8453, 'base-u1', '2026-11-05', 1100 * USDC, 300, 310)
      w.day(db, 8453, 'base-u1', D0, 1500 * USDC, 600, 700)
      w.latest(db, 8453, 'base-u1', 700, iso(D0, '17:55'), 1500 * USDC, iso(D0, '17:56'))
      w.flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', unix('2026-11-04', '09:00'), 1000)
      w.flow(db, 8453, 'base-u1', 'in:0xb:0', 'in', unix('2026-11-05', '09:00'), 500)
      w.day(db, 143, 'monad-u1', D0, 400 * USDC, 8000, 8010) // Monad's first day is the 6th: its mint explains it
      w.latest(db, 143, 'monad-u1', 9000, iso(D0, '09:00'), 0, iso(D0, '17:56'))
      bridge('b1', 'out', 400, 350, `${D0}T06:00:00.000Z`, 7000)
      bridge('b2', 'home', 400, 9100, null, 605)
      const cover = (chain: number, key: string, from: number, through: number, mint: { block: number; t: number }) => db.raw.exec(`INSERT OR REPLACE INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (${chain}, '${key}', ${from}, ${through}, '[]', '[{"block":${mint.block},"t":${mint.t},"usdc":"${400 * USDC}"}]', '${iso(D0, '17:56')}')`)
      cover(8453, 'base-u1', 50, 700, { block: 605, t: unix(D0, '10:30') })
      // Monad's cover is vouched past its read (9000): its mint (block 7000) is dated by `mintT`, inside the span before the read at 09:00 or long before it.
      cover(143, 'monad-u1', 6000, 12000, { block: mintBlock, t: unix(D0, mintT) })
      return db
    }
    expect((await series(make('08:58'))).status).toBe('complete') // inside the span, its block 7000 is before the read at 9000
    expect((await series(make('05:00'))).status).toBe('complete')
    // A mint in a block after the read (9001), dated long before it: compared by its block, it is after the read.
    expect((await series(make('05:00', 9001))).status).toBe('partial')
  })
  test('no Safes at all: the answer at once, with no batch of nothing', async () => {
    const db = seed()
    db.raw.exec("DELETE FROM accounts WHERE user_id = 'u1'")
    let batches = 0
    const batch = db.batch
    db.batch = async (x) => (batches++, batch(x))
    expect((await series(db)).status).toBe('none')
    expect(batches).toBe(0)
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
  /** Runs `commit` when the n-th read of flows runs (after its day rows and latest rows, before its cover: two sleeves, two reads an attempt), and counts those reads. */
  function pausing(db: Db, commit: (n: number) => void, at: number[]) {
    const reads = { n: 0 }
    const prepare = db.prepare
    db.prepare = (sql: string) => {
      const st = prepare(sql)
      if (!/FROM account_flows WHERE chain_id = \? AND account_key = \? ORDER BY/.test(sql)) return st
      const bind = st.bind.bind(st)
      st.bind = (...v) => {
        const b = bind(...v)
        const all = b.all.bind(b)
        // The commit lands when the select RUNS (the reader is paused between its statements), and the count is of those runs.
        b.all = (async () => {
          reads.n++
          if (at.includes(reads.n)) commit(reads.n)
          return all()
        }) as typeof b.all
        return b
      }
      return st
    }
    return reads
  }
  test('it reads again, and shows the new pull whole: the value, the flows and the cover of one read, never the mix of two', async () => {
    const db = seed()
    funded(db)
    inOrder(db, X2)
    // The next pull is worth 150 against 150 deposited (a deposit at 08:30, older than the span): the old day rows with its flows would read as a loss of 50.
    const next: Read = { day: D0, block: 700, hhmm: '09:20', total: 150, moves: [['in:old', 'in', D0, '08:30', 50]], written: iso(D0, '17:58') }
    // A stamp-less reader that was paused after the day rows would return the old value (100) with the new flows (150) and cover: a loss of 50.
    const reads = pausing(db, () => inOrder(db, next), [1])
    const view = await loadValueSeries(db, 'u1', NOW)
    expect(reads.n).toBe(4) // it read again
    expect(view.netDeposited).toMatchObject({ status: 'complete', usd: 150 })
    expect(view.points.at(-1)?.usd).toBe(150) // the value of the new pull, with its flows and its cover
    expect(sound(await net(db))).toBe(true)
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
