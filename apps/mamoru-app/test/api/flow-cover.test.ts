import { describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { loadValueSeries } from '../../src/api/accounts/value-series.ts'
import { writeCover, type FlowCoverWire } from '../../src/api/flow-cover.ts'

// otto/mamoru#438: net deposited is complete only on the operator's word, per chain with value.

const USDC = 1_000_000
const NOW = new Date('2026-11-06T18:00:00.000Z')
const S1 = '0x00000000000000000000000000000000000000b1'
const S2 = '0x00000000000000000000000000000000000000c1'

function seed() {
  const db = memoryD1()
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('u1', 'a@b.c', '2026-10-01T00:00:00.000Z')`)
  const acct = (key: string, chain: number, safe: string, cred: string) =>
    db.raw.exec(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
       VALUES ('${key}', 'u1', ${chain}, '${safe}', '[]', '${cred}', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`,
    )
  acct('base-u1', 8453, S1, 'c1')
  acct('monad-u1', 143, S2, 'c2')
  return db
}
type Db = ReturnType<typeof seed>
function daily(db: Db, day: string, chain: number, key: string, total: number, blockOpen: number, o: { lp?: number; fees?: number } = {}) {
  db.raw.exec(
    `INSERT OR REPLACE INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc)
     VALUES ('${day}', ${chain}, '${key}', '${key}', 'prod', ${blockOpen}, ${blockOpen + 10}, ${total}, ${total}, 0, ${o.lp ?? total}, 0, ${o.fees ?? 0})`,
  )
}
function latest(db: Db, chain: number, key: string, block: number, readAt = '2026-11-06T17:55:00.000Z') {
  db.raw.exec(
    `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at)
     VALUES (${chain}, '${key}', '${key}', 'prod', ${block}, '${readAt}', 1, 0, 0, 0, 0, 0, '[]', '${readAt}')`,
  )
  // A pull writes the day row of the read together with the latest row (otto/mamoru#633: the net is whole only when they agree): the newest
  // day row is brought to the read's day and block, as it carries on (the same close).
  const day = readAt.slice(0, 10)
  const newest = db.raw.query(`SELECT * FROM account_daily WHERE chain_id = ${chain} AND account_key = '${key}' ORDER BY day DESC LIMIT 1`).get() as { day: string; address: string; block_close: number; total_close_usdc: number; idle_close_usdc: number; lp_close_usdc: number; fees_close_usdc: number } | null
  if (!newest) return
  if (newest.day === day) db.raw.exec(`UPDATE account_daily SET block_close = ${block} WHERE chain_id = ${chain} AND account_key = '${key}' AND day = '${day}'`)
  else if (newest.day < day)
    db.raw.exec(`INSERT OR REPLACE INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc) VALUES ('${day}', ${chain}, '${newest.address}', '${key}', 'prod', ${newest.block_close}, ${block}, ${newest.total_close_usdc}, ${newest.total_close_usdc}, ${newest.idle_close_usdc}, ${newest.lp_close_usdc}, ${newest.fees_close_usdc}, ${newest.fees_close_usdc})`)
}

function flow(db: Db, chain: number, key: string, id: string, kind: 'in' | 'out' | 'gap', at: string, usdc: number) {
  db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (${chain}, '${key}', '${id}', '${kind}', ${Date.parse(at) / 1000}, ${usdc * USDC}, '${at}')`)
}
const resolve = async (chainId: number, address: string) => (chainId === 8453 && address === S1 ? { accountKey: 'base-u1' } : chainId === 143 && address === S2 ? { accountKey: 'monad-u1' } : null)
const cover = (db: Db, chainId: number, safe: string, c: FlowCoverWire) => writeCover(db, { chainId, receipts: [{ safe, cover: c }] }, NOW, resolve)
const status = async (db: Db) => (await loadValueSeries(db, 'u1', NOW)).netDeposited.status

/** Base funded on the 4th (first read at block 100), topped up on the 5th; read through block 500. */
function base(db: Db) {
  daily(db, '2026-11-04', 8453, 'base-u1', 1000 * USDC, 100)
  daily(db, '2026-11-05', 8453, 'base-u1', 1500 * USDC, 300)
  latest(db, 8453, 'base-u1', 500)
  flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-04T09:00:00.000Z', 1000)
  flow(db, 8453, 'base-u1', 'in:0xb:0', 'in', '2026-11-05T09:00:00.000Z', 500)
}

describe('net deposited complete (otto/mamoru#438)', () => {
  test('a cover from before the first read, through the latest read, nothing open and the first day explained: complete', async () => {
    const db = seed()
    base(db)
    expect(await status(db)).toBe('partial') // no cover yet
    await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
    expect((await loadValueSeries(db, 'u1', NOW)).netDeposited).toEqual({ usd: 1500, status: 'complete', since: '2026-11-04' })
  })

  test('first-day check (second line of defence; the operator sends no cover over a funded start): a Safe funded before the deposit look plus a recorded top-up is partial even with the cover row', async () => {
    const db = seed()
    daily(db, '2026-11-04', 8453, 'base-u1', 1000 * USDC, 100) // 1000 USDC there on the first read, never recorded
    daily(db, '2026-11-05', 8453, 'base-u1', 1500 * USDC, 300)
    latest(db, 8453, 'base-u1', 500)
    flow(db, 8453, 'base-u1', 'in:0xb:0', 'in', '2026-11-05T09:00:00.000Z', 500)
    await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
    expect(await status(db)).toBe('partial')
  })

  test('cover block: a cover that starts after the first read is partial, even on the same UTC day', async () => {
    const db = seed()
    base(db)
    await cover(db, 8453, S1, { from: 101, through: 500, open: [], mints: [] })
    expect(await status(db)).toBe('partial')
  })

  test('an open reason pins nothing: the next pull replaces it', async () => {
    const db = seed()
    base(db)
    await cover(db, 8453, S1, { from: 50, through: 500, open: ['out:own-1'], mints: [] })
    expect(await status(db)).toBe('partial')
    await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
    expect(await status(db)).toBe('complete')
  })

  test('a cover behind the latest read (not sent or not written since) or with an arrival not recorded yet is partial; old gap rows are not read', async () => {
    const db = seed()
    base(db)
    flow(db, 8453, 'base-u1', 'gap:deposits-cap', 'gap', '2026-11-01T00:00:00.000Z', 0)
    await cover(db, 8453, S1, { from: 50, through: 499, open: [], mints: [] })
    expect(await status(db)).toBe('partial')
    await cover(db, 8453, S1, { from: 50, open: [], mints: [] })
    expect(await status(db)).toBe('partial')
    await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
    expect(await status(db)).toBe('complete')
  })

  test('per chain: a Monad sleeve with value needs its own cover; its mints must match a transfer between the owner Safes', async () => {
    const db = seed()
    base(db)
    await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
    // 400 bridged Base -> Monad on the 5th: burned on Base, minted on Monad at block 7000.
    daily(db, '2026-11-05', 143, 'monad-u1', 400 * USDC, 7100)
    latest(db, 143, 'monad-u1', 9000)
    db.raw.exec(`UPDATE account_daily SET total_close_usdc = ${1100 * USDC} WHERE chain_id = 8453 AND day = '2026-11-05'`)
    expect(await status(db)).toBe('partial') // Monad has no cover
    const mint = { block: 7000, t: Date.parse('2026-11-05T12:00:00.000Z') / 1000, usdc: String(400 * USDC) }
    await cover(db, 143, S2, { from: 6000, through: 9000, open: [], mints: [mint] })
    expect(await status(db)).toBe('partial') // the mint matches nothing: money from elsewhere
    db.raw.exec(
      `INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at)
       VALUES ('b1', 'out', 'base-u1', 'prod', ${400 * USDC}, 'minted', 350, '2026-11-05T11:00:00.000Z', 7000, '2026-11-05T12:00:00.000Z', '2026-11-05T12:00:00.000Z')`,
    )
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.netDeposited).toEqual({ usd: 1500, status: 'complete', since: '2026-11-04' }) // the bridge is not a deposit
    // One own bridge matches one mint, of its amount: a second mint in the same block is money from elsewhere.
    await cover(db, 143, S2, { from: 6000, through: 9000, open: [], mints: [mint, { ...mint, usdc: String(10_000 * USDC) }] })
    expect(await status(db)).toBe('partial')
    await cover(db, 143, S2, { from: 6000, through: 9000, open: [], mints: [{ ...mint, usdc: String(4_000 * USDC) }] })
    expect(await status(db)).toBe('partial')
  })

  test('a mint on a chain whose first day it does not explain, or flows on a chain without value, is partial', async () => {
    const db = seed()
    base(db)
    await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
    flow(db, 143, 'monad-u1', 'in:0xm:0', 'in', '2026-11-05T09:00:00.000Z', 10)
    expect(await status(db)).toBe('partial')
  })
})

describe('net deposited complete: replayed beta accounts (otto/mamoru#438 follow-up)', () => {
  const bridge = (db: Db, id: string, direction: 'out' | 'home', usdc: number, burnBlock: number, burnAt: string | null, mintedBlock: number) =>
    db.raw.exec(
      `INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at)
       VALUES ('${id}', '${direction}', 'base-u1', 'prod', ${usdc * USDC}, 'minted', ${burnBlock}, ${burnAt === null ? 'NULL' : `'${burnAt}'`}, ${mintedBlock}, NULL, '2026-11-05T12:00:00.000Z')`,
    )

  test('leading rows under a cent are not the first valued day: a sleeve with empty rows from before its cover is complete, a real value there is not', async () => {
    const db = seed()
    base(db)
    await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
    // The Monad rows start on the 1st at 0 (block 6000), before the cover (6500); funded on the 4th by a deposit.
    daily(db, '2026-11-01', 143, 'monad-u1', 0, 6000)
    daily(db, '2026-11-02', 143, 'monad-u1', 9_999, 6200) // dust: still not valued
    daily(db, '2026-11-04', 143, 'monad-u1', 200 * USDC, 6600)
    latest(db, 143, 'monad-u1', 9000)
    flow(db, 143, 'monad-u1', 'in:0xm:0', 'in', '2026-11-04T09:00:00.000Z', 200)
    await cover(db, 143, S2, { from: 6500, through: 9000, open: [], mints: [] })
    expect(await status(db)).toBe('complete')
    // A cent on the 2nd is value: the cover must start before it.
    db.raw.exec(`UPDATE account_daily SET total_close_usdc = 10000 WHERE chain_id = 143 AND day = '2026-11-02'`)
    expect(await status(db)).toBe('partial')
    db.raw.exec(`UPDATE account_daily SET total_close_usdc = 9999 WHERE chain_id = 143 AND day = '2026-11-02'`)
    // The first valued day is checked: 200 there with nothing recorded by its end is partial.
    db.raw.exec(`DELETE FROM account_flows WHERE chain_id = 143`)
    expect(await status(db)).toBe('partial')
  })

  test('a left sleeve: vouched past its last read, complete while it places nothing now and nothing flowed after that read', async () => {
    const db = seed()
    base(db)
    // 400 bridged to Monad on the 5th, sent home on the 6th at 10:00 (burn at Monad 9100, after its last read at 9000).
    daily(db, '2026-11-05', 143, 'monad-u1', 400 * USDC, 7100, { lp: 0 })
    daily(db, '2026-11-06', 143, 'monad-u1', 400 * USDC, 8000, { lp: 0 })
    latest(db, 143, 'monad-u1', 9000, '2026-11-06T09:00:00.000Z')
    bridge(db, 'b1', 'out', 400, 350, '2026-11-05T11:00:00.000Z', 7000)
    bridge(db, 'b2', 'home', 400, 9100, null, 605) // minted on Base at 605, before Base's close on the 6th (610)
    db.raw.exec(`UPDATE account_daily SET total_close_usdc = ${1100 * USDC} WHERE chain_id = 8453 AND day = '2026-11-05'`)
    daily(db, '2026-11-06', 8453, 'base-u1', 1500 * USDC, 600)
    db.raw.exec(`UPDATE account_snapshot_latest SET block = 700 WHERE chain_id = 8453`)
    db.raw.exec(`UPDATE account_daily SET block_close = 700 WHERE chain_id = 8453 AND day = '2026-11-06'`) // the day row of the same read
    const baseMint = { block: 605, t: Date.parse('2026-11-06T10:30:00.000Z') / 1000, usdc: String(400 * USDC) }
    await cover(db, 8453, S1, { from: 50, through: 700, open: [], mints: [baseMint] })
    const mintMonad = { block: 7000, t: Date.parse('2026-11-05T12:00:00.000Z') / 1000, usdc: String(400 * USDC) }
    // The Monad operator vouches the left Safe through its current block (12000), past the last read (9000).
    await cover(db, 143, S2, { from: 6000, through: 12_000, open: [], mints: [mintMonad] })
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.points.at(-1)?.usd).toBe(1500) // Monad's carried 400 is out: it counts on Base
    expect(v.netDeposited.status).toBe('complete')
    // A deposit to the left Safe after its last read: the carried read does not hold it.
    flow(db, 143, 'monad-u1', 'in:0xlate:0', 'in', '2026-11-06T12:00:00.000Z', 5)
    expect(await status(db)).toBe('partial')
    db.raw.exec(`DELETE FROM account_flows WHERE flow_id = 'in:0xlate:0'`)
    expect(await status(db)).toBe('complete')
    // One dated in the read's own second, or just before it (block time against the operator's clock), may be after it.
    flow(db, 143, 'monad-u1', 'in:0xtie:0', 'in', '2026-11-06T08:59:30.000Z', 5)
    expect(await status(db)).toBe('partial')
    db.raw.exec(`DELETE FROM account_flows WHERE flow_id = 'in:0xtie:0'`)
    // A mint after the read, likewise.
    await cover(db, 143, S2, { from: 6000, through: 12_000, open: [], mints: [mintMonad, { ...mintMonad, block: 9500, t: Date.parse('2026-11-06T12:00:00.000Z') / 1000 }] })
    expect(await status(db)).toBe('partial')
    // A Safe still placing value is never vouched past its read: it must be read again.
    db.raw.exec(`DELETE FROM yield_ledger_bridges WHERE id = 'b2'`)
    db.raw.exec(`UPDATE account_daily SET total_close_usdc = ${1100 * USDC} WHERE chain_id = 8453 AND day = '2026-11-06'`)
    await cover(db, 8453, S1, { from: 50, through: 700, open: [], mints: [] })
    await cover(db, 143, S2, { from: 6000, through: 12_000, open: [], mints: [mintMonad] })
    expect(await status(db)).toBe('partial')
    await cover(db, 143, S2, { from: 6000, through: 9000, open: [], mints: [mintMonad] })
    expect(await status(db)).toBe('complete') // read at the block it is vouched through
  })

  test('first day: the positions move with price (1 % of their principal) and earn their fees; a missed deposit beyond that, or the smallest one on a day without positions, is partial', async () => {
    const first = (close: number, o: { lp?: number; fees?: number }) => {
      const db = seed()
      daily(db, '2026-11-04', 8453, 'base-u1', close, 100, o)
      latest(db, 8453, 'base-u1', 500)
      flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-04T09:00:00.000Z', 2547.45)
      return db
    }
    const check = async (db: Db) => {
      await cover(db, 8453, S1, { from: 50, through: 500, open: [], mints: [] })
      return status(db)
    }
    // 5a7e0048's Base first day: 2,551.86 at the close for 2,547.45 in, 1,051.41 in positions, 0.30 of fees.
    expect(await check(first(2_551_860_935, { lp: 1_051_408_510, fees: 300_929 }))).toBe('complete')
    // The same day with 20 USDC more than price and fees explain: a deposit not recorded.
    expect(await check(first(2_571_860_935, { lp: 1_051_408_510, fees: 300_929 }))).toBe('partial')
    // Without positions only rounding and yield are allowed: 1 USDC missed (the smallest deposit that deploys) is caught.
    const small = (close: number) => {
      const db = seed()
      daily(db, '2026-11-04', 8453, 'base-u1', close, 100, { lp: 0 })
      latest(db, 8453, 'base-u1', 500)
      flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-04T09:00:00.000Z', 100)
      return db
    }
    expect(await check(small(100_400_000))).toBe('complete')
    expect(await check(small(101_000_000))).toBe('partial')
  })
})

describe('writeCover', () => {
  test('one row per chain and account, replaced each pull; unknown Safes and malformed covers are not written', async () => {
    const db = seed()
    expect(await writeCover(db, { chainId: 8453, receipts: [{ safe: S1.toUpperCase().replace('0X', '0x'), cover: { from: 1, through: 2, open: ['x'], mints: [] } }, { safe: '0xff', cover: { from: 1, open: [], mints: [] } }, { safe: S1, cover: { from: -1, open: [], mints: [] } }] }, NOW, resolve)).toBe(1)
    await writeCover(db, { chainId: 8453, receipts: [{ safe: S1, cover: { from: 1, open: [], mints: [] } }] }, NOW, resolve)
    // A flow writeFlows would skip: the cover is not written (the row stays as it was).
    expect(await writeCover(db, { chainId: 8453, receipts: [{ safe: S1, flows: [{ id: 'in:0x1:0', t: 1, kind: 'in', usdc: '0' }], cover: { from: 9, through: 9, open: [], mints: [] } }] }, NOW, resolve)).toBe(0)
    expect(db.raw.query('SELECT chain_id, account_key, from_block, through_block, open_json, mints_json FROM account_flow_cover').all()).toEqual([
      { chain_id: 8453, account_key: 'base-u1', from_block: 1, through_block: null, open_json: '[]', mints_json: '[]' },
    ])
  })
})
