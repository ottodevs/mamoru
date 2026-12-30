import { describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { loadVsIdle } from '../../src/api/accounts/vs-idle.ts'
import { loadValueSeries } from '../../src/api/accounts/value-series.ts'

// otto/mamoru#633: the figure is missing, and says why, only when the rest of its pull is on its way; and a pull that is not whole
// (two Workers writing the same D1, a reader between two writes) never shows a deposit as a loss.

const USDC = 1_000_000
const NOW = new Date('2026-11-06T18:00:00.000Z')
const DAY = '2026-11-06'
const S1 = '0x00000000000000000000000000000000000000b1'
const S2 = '0x00000000000000000000000000000000000000c1'
const t = (hhmm: string) => Date.parse(`${DAY}T${hhmm}:00.000Z`) / 1000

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
const day = (db: Db, chain: number, key: string, total: number, open: number, close: number) =>
  db.raw.exec(`INSERT OR REPLACE INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc) VALUES ('${DAY}', ${chain}, '${key}', '${key}', 'prod', ${open}, ${close}, ${total}, ${total}, 0, ${total}, 0, 0)`)
const latest = (db: Db, chain: number, key: string, block: number, readAt: string, total: number, updatedAt = readAt) =>
  db.raw.exec(`INSERT OR REPLACE INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at) VALUES (${chain}, '${key}', '${key}', 'prod', ${block}, '${readAt}', 1, 0, ${total}, 0, 0, ${total}, '[]', '${updatedAt}')`)
const flow = (db: Db, chain: number, key: string, id: string, kind: 'in' | 'out', at: number, usdc: number) =>
  db.raw.exec(`INSERT OR IGNORE INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (${chain}, '${key}', '${id}', '${kind}', ${at}, ${usdc * USDC}, '${DAY}T17:56:00.000Z')`)
const cover = (db: Db, chain: number, key: string, through: number, from = 50) =>
  db.raw.exec(`INSERT OR REPLACE INTO account_flow_cover (chain_id, account_key, from_block, through_block, open_json, mints_json, updated_at) VALUES (${chain}, '${key}', ${from}, ${through}, '[]', '[]', '${DAY}T17:56:00.000Z')`)
const LATER = new Date('2026-11-06T18:10:00.000Z')
const series = async (db: Db, now = NOW) => (await loadValueSeries(db, 'u1', now)).netDeposited
const net = async (db: Db, now = NOW) => (await loadVsIdle(db, 'u1', now)).breakdown?.netUsd

/** One pull of the Base Safe as a Worker writes it: value (latest + day row), the flows it knows and the cover, at one block. */
type Pull = { block: number; at: string; total: number; flows: [string, 'in' | 'out', string, number][] }
const old: Pull = { block: 500, at: `${DAY}T17:50:00.000Z`, total: 100, flows: [['in:a', 'in', '09:00', 100]] }
// The deposit of 50 lands at 17:52, between the two reads.
const fresh: Pull = { block: 600, at: `${DAY}T17:55:00.000Z`, total: 150, flows: [['in:a', 'in', '09:00', 100], ['in:b', 'in', '17:52', 50]] }
const dip: Pull = { block: 600, at: `${DAY}T17:55:00.000Z`, total: 60, flows: [['in:a', 'in', '09:00', 100], ['out:b', 'out', '17:52', 40]] }
function write(db: Db, p: Pull, updatedAt = `${DAY}T17:56:00.000Z`) {
  latest(db, 8453, 'base-u1', p.block, p.at, p.total * USDC, updatedAt)
  day(db, 8453, 'base-u1', p.total * USDC, 400, p.block)
  for (const [id, kind, at, usdc] of p.flows) flow(db, 8453, 'base-u1', id, kind, t(at), usdc)
  cover(db, 8453, 'base-u1', p.block)
}
/** Production's old writer: the value and day row of ITS read (an older block, no notice of what is there), then the flows it knows and the cover. */
const upsertOld = (db: Db, p: Pull) => write(db, p)

describe('the figure waits for its cover (the old writer, a cover on its way)', () => {
  test('a cover behind the last read, otherwise whole, with the row written minutes ago: wait; it goes when the cover is through', async () => {
    const db = seed()
    latest(db, 8453, 'base-u1', 600, `${DAY}T17:55:00.000Z`, 150 * USDC, `${DAY}T17:56:00.000Z`)
    day(db, 8453, 'base-u1', 150 * USDC, 400, 600)
    flow(db, 8453, 'base-u1', 'in:a', 'in', t('09:00'), 100)
    flow(db, 8453, 'base-u1', 'in:b', 'in', t('10:00'), 50)
    cover(db, 8453, 'base-u1', 500)
    expect(await series(db)).toMatchObject({ status: 'partial', wait: 'cover-behind' })
    expect((await loadVsIdle(db, 'u1', NOW)).wait).toBe('cover-behind')
    cover(db, 8453, 'base-u1', 600)
    const done = await series(db)
    expect(done.status).toBe('complete')
    expect(done.wait).toBeUndefined()
  })

  test('the same, but its row was written hours ago: partial, not waiting: it is not coming', async () => {
    const db = seed()
    latest(db, 8453, 'base-u1', 600, `${DAY}T10:00:00.000Z`, 150 * USDC, `${DAY}T10:00:00.000Z`)
    day(db, 8453, 'base-u1', 150 * USDC, 400, 600)
    flow(db, 8453, 'base-u1', 'in:a', 'in', t('09:00'), 150)
    cover(db, 8453, 'base-u1', 500)
    expect(await series(db)).toEqual({ usd: 150, status: 'partial', since: DAY })
  })

  test('no cover at all, or one that starts late: partial, no wait', async () => {
    const db = seed()
    write(db, fresh)
    db.raw.exec('DELETE FROM account_flow_cover')
    expect((await series(db)).wait).toBeUndefined()
    cover(db, 8453, 'base-u1', 600, 700)
    expect(await series(db)).toMatchObject({ status: 'partial' })
    expect((await series(db)).wait).toBeUndefined()
  })

  test('the wait is only for the chain whose cover is behind: flows after the read on another chain are not hidden behind it', async () => {
    const db = seed()
    write(db, fresh)
    cover(db, 8453, 'base-u1', 500) // Base is behind
    latest(db, 143, 'monad-u1', 9000, `${DAY}T17:50:00.000Z`, 40 * USDC, `${DAY}T17:56:00.000Z`)
    day(db, 143, 'monad-u1', 40 * USDC, 8000, 9000)
    flow(db, 143, 'monad-u1', 'in:m', 'in', t('17:49'), 40) // Monad: a deposit inside its read's span, cover through its read
    cover(db, 143, 'monad-u1', 9000)
    expect((await series(db)).wait).toBeUndefined()
  })
})

describe('two Workers on one D1, a deposit between their reads', () => {
  const putBack = (db: Db) => {
    // The old Worker's put-back: its older read over the newer, its cover of its own block.
    latest(db, 8453, 'base-u1', 500, old.at, 100 * USDC, `${DAY}T17:57:00.000Z`)
    day(db, 8453, 'base-u1', 100 * USDC, 400, 500)
    cover(db, 8453, 'base-u1', 500)
  }
  test('production reads block 500 and writes after beta wrote block 600: partial and waiting, no net, never a loss', async () => {
    const db = seed()
    write(db, old)
    expect((await series(db)).status).toBe('complete')
    write(db, fresh) // beta (the new writer): the deposit is inside this read's span
    expect(await series(db)).toMatchObject({ status: 'partial', wait: 'cover-behind' })
    putBack(db)
    const s = await series(db)
    expect(s.status).toBe('partial')
    expect(s.wait).toBe('cover-behind')
    expect(await net(db)).toBeNull() // a 50 USDC "loss" is the one thing it must not show
  })

  test('the other order, production first and beta after: also held for the span, then whole, with the deposit in value and net', async () => {
    const db = seed()
    upsertOld(db, old)
    write(db, fresh)
    expect(await series(db)).toMatchObject({ status: 'partial', wait: 'cover-behind' })
    // The next read, past the span of the one that held it: both Workers agree again.
    write(db, { block: 700, at: `${DAY}T18:05:00.000Z`, total: 150, flows: fresh.flows }, `${DAY}T18:06:00.000Z`)
    expect(await series(db, LATER)).toMatchObject({ status: 'complete', usd: 150 })
    expect(await net(db, LATER)).toBeGreaterThanOrEqual(-0.01)
  })

  test('the same with a withdrawal: the put-back gives no gain either, and the next read is whole', async () => {
    const db = seed()
    write(db, old)
    write(db, dip)
    expect((await series(db)).status).toBe('partial')
    putBack(db)
    expect((await series(db)).status).toBe('partial')
    expect(await net(db)).toBeNull()
    write(db, { block: 700, at: `${DAY}T18:05:00.000Z`, total: 60, flows: dip.flows }, `${DAY}T18:06:00.000Z`)
    expect(await series(db, LATER)).toMatchObject({ status: 'complete', usd: 60 })
  })

  test('a deposit from long before the read does not hold the figure back', async () => {
    const db = seed()
    write(db, { ...old, flows: [['in:a', 'in', '09:00', 100]] })
    expect((await series(db)).status).toBe('complete')
  })
})

describe('today\'s close is of the block that is vouched for', () => {
  test('the latest row of one block and the day row of an older: wait (the old writer between its two writes)', async () => {
    const db = seed()
    write(db, old)
    latest(db, 8453, 'base-u1', 600, fresh.at, 150 * USDC, `${DAY}T17:56:00.000Z`)
    expect(await series(db)).toMatchObject({ status: 'partial', wait: 'cover-behind' })
  })
  test('a Safe that holds nothing and left has its latest row go on with no day row: not a mismatch', async () => {
    const db = seed()
    write(db, old)
    latest(db, 8453, 'base-u1', 700, fresh.at, 0, `${DAY}T17:56:00.000Z`)
    cover(db, 8453, 'base-u1', 700)
    expect((await series(db)).wait).toBeUndefined()
  })
})

describe('a reader paused across a commit', () => {
  /** Runs `commit` once the reader has read its first flows (the value rows are read by then), `times` times in all. */
  function pausing(db: Db, commit: () => void, times: number) {
    let left = times
    const prepare = db.prepare
    db.prepare = (sql: string) => {
      if (left > 0 && /FROM account_flows WHERE chain_id = \? AND account_key = \? ORDER BY/.test(sql)) {
        left--
        commit()
      }
      return prepare(sql)
    }
  }
  test('it reads again, and shows the new pull whole: value, flows and cover of one read', async () => {
    const db = seed()
    write(db, old)
    const next: Pull = { block: 700, at: `${DAY}T17:58:00.000Z`, total: 150, flows: [['in:a', 'in', '09:00', 100], ['in:b', 'in', '10:00', 50]] }
    pausing(db, () => write(db, next), 1)
    const s = await series(db)
    // The first reading had the value of the old pull and the flows and cover of the new: the reader read again, all of the new one.
    expect(s).toMatchObject({ status: 'complete', usd: 150 })
    expect(typeof (await net(db))).toBe('number')
  })
  test('it was moved under twice: partial and waiting, never the mix of the two reads', async () => {
    const db = seed()
    write(db, old)
    let n = 0
    pausing(db, () => write(db, n++ % 2 === 0 ? fresh : { ...fresh, block: 700, at: `${DAY}T17:58:00.000Z`, total: 160 }), 2)
    const s = await series(db)
    expect(s.status).toBe('partial')
    expect(s.wait).toBe('cover-behind')
  })
})
