import { describe, expect, test } from 'bun:test'
import type { OwnerResponse } from '@mamoru/domain'
import { memoryD1 } from './d1.ts'
import { harness, register, PASSKEY_A, PASSKEY_B, sessionCookie } from './helpers.ts'
import { loadValueSeries } from '../../src/api/accounts/value-series.ts'
import { writeFlows } from '../../src/api/flows-ledger.ts'

// Spec 013 STATS-R14 / STATS-S10, S19: the Portfolio's Total value series.

const USDC = 1_000_000
const NOW = new Date('2026-11-06T18:00:00.000Z')

function seed() {
  const db = memoryD1()
  db.raw.exec(`INSERT INTO users (user_id, email, created_at) VALUES ('u1', 'a@b.c', '2026-10-01T00:00:00.000Z'), ('u2', 'b@b.c', '2026-10-01T00:00:00.000Z')`)
  const acct = (key: string, user: string, chain: number, safe: string, cred: string) =>
    db.raw.exec(
      `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, policy_version, created_at)
       VALUES ('${key}', '${user}', ${chain}, '${safe}', '[]', '${cred}', '0x1', '0x2', '1', 'v1', '2026-10-01T00:00:00.000Z')`,
    )
  acct('base-u1', 'u1', 8453, '0x00000000000000000000000000000000000000b1', 'c1')
  acct('monad-u1', 'u1', 143, '0x00000000000000000000000000000000000000b1', 'c2')
  acct('base-u2', 'u2', 8453, '0x00000000000000000000000000000000000000b2', 'c3')
  return db
}
function daily(db: ReturnType<typeof seed>, day: string, chain: number, key: string, total: number, blockClose = 1) {
  db.raw.exec(
    `INSERT INTO account_daily (day, chain_id, address, account_key, env, block_open, block_close, total_open_usdc, total_close_usdc, idle_close_usdc, lp_close_usdc, fees_open_usdc, fees_close_usdc)
     VALUES ('${day}', ${chain}, '${key}', '${key}', 'prod', 1, ${blockClose}, ${total}, ${total}, 0, ${total}, 0, 0)`,
  )
}
function latest(db: ReturnType<typeof seed>, chain: number, key: string, readAt: string) {
  db.raw.exec(
    `INSERT INTO account_snapshot_latest (chain_id, address, account_key, env, block, read_at, deployed, idle_usdc, lp_usdc, fees_usdc, owed_usdc, total_usdc, positions_json, updated_at)
     VALUES (${chain}, '${key}', '${key}', 'prod', 1, '${readAt}', 1, 0, 0, 0, 0, 0, '[]', '${readAt}')`,
  )
}

describe('loadValueSeries', () => {
  test('S19: Base and Monad summed per day by last known value; a missing Monad day carries its close and is partial', async () => {
    const db = seed()
    daily(db, '2026-11-04', 8453, 'base-u1', 1000 * USDC)
    daily(db, '2026-11-05', 8453, 'base-u1', 1010 * USDC)
    daily(db, '2026-11-06', 8453, 'base-u1', 1020 * USDC)
    daily(db, '2026-11-05', 143, 'monad-u1', 37 * USDC) // Monad starts on the 5th, misses the 6th
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    latest(db, 143, 'monad-u1', '2026-11-06T17:55:00.000Z')
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.points).toEqual([
      { day: '2026-11-04', usd: 1000 },
      { day: '2026-11-05', usd: 1047 },
      { day: '2026-11-06', usd: 1057, partial: true },
    ])
    expect(v.chains).toEqual([8453, 143])
    expect(v.asOf).toBe('2026-11-06T17:50:00.000Z')
  })

  test('a chain read older than 30 min marks the last point partial; another owner is never summed', async () => {
    const db = seed()
    daily(db, '2026-11-06', 8453, 'base-u1', 500 * USDC)
    daily(db, '2026-11-06', 8453, 'base-u2', 9999 * USDC)
    latest(db, 8453, 'base-u1', '2026-11-06T17:00:00.000Z')
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.points).toEqual([{ day: '2026-11-06', usd: 500, partial: true }])
  })

  // otto/mamoru#460. Rowan, 23-Nov: Leave Monad sent 148 home (burn at Monad block 101, mint at Base block 500).
  function home(db: ReturnType<typeof seed>, id: string, amount: number, state: string, burnBlock: number | null, mintedBlock: number | null) {
    db.raw.exec(
      `INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at)
       VALUES ('${id}', 'home', 'base-u1', 'prod', ${amount}, '${state}', ${burnBlock ?? 'NULL'}, NULL, ${mintedBlock ?? 'NULL'}, NULL, '2026-11-06T17:00:00.000Z')`,
    )
  }

  test('the left chain is taken out the day Base holds the money, never carried after, and stops making the series stale', async () => {
    const db = seed()
    daily(db, '2026-11-04', 8453, 'base-u1', 800 * USDC, 400)
    daily(db, '2026-11-04', 143, 'monad-u1', 148 * USDC, 90)
    daily(db, '2026-11-05', 8453, 'base-u1', 948 * USDC, 600) // Base closed after the mint
    daily(db, '2026-11-05', 143, 'monad-u1', 148 * USDC, 100) // Monad's last read, before the burn
    daily(db, '2026-11-06', 8453, 'base-u1', 950 * USDC, 700) // Monad no longer read
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    latest(db, 143, 'monad-u1', '2026-11-05T16:18:00.000Z')
    home(db, 'h1', 148 * USDC, 'minted', 101, 500)
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.points).toEqual([
      { day: '2026-11-04', usd: 948 },
      { day: '2026-11-05', usd: 948 },
      { day: '2026-11-06', usd: 950 },
    ])
    expect(v.asOf).toBe('2026-11-06T17:50:00.000Z')
  })

  test('review #426: a later zero read of Monad does not bring the mint-day double count back', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 948 * USDC, 600)
    daily(db, '2026-11-05', 143, 'monad-u1', 148 * USDC, 100)
    daily(db, '2026-11-06', 8453, 'base-u1', 950 * USDC, 700)
    daily(db, '2026-11-06', 143, 'monad-u1', 0, 120) // one read after the burn, then nothing
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    latest(db, 143, 'monad-u1', '2026-11-06T01:00:00.000Z')
    db.raw.exec(`UPDATE account_snapshot_latest SET block = 120 WHERE chain_id = 143`)
    home(db, 'h1', 148 * USDC, 'minted', 101, 500)
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.points).toEqual([
      { day: '2026-11-05', usd: 948 },
      { day: '2026-11-06', usd: 950 },
    ])
    expect(v.asOf).toBe('2026-11-06T17:50:00.000Z')
  })

  test('review #426: money Base has not read yet stays on Monad while unburned; in flight it is not guessed, only partial', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 800 * USDC, 450) // Base closed before the mint at 500
    daily(db, '2026-11-05', 143, 'monad-u1', 148 * USDC, 100) // Monad closed before the burn
    daily(db, '2026-11-06', 8453, 'base-u1', 800 * USDC, 480) // still before the mint
    daily(db, '2026-11-06', 143, 'monad-u1', 0, 130) // after the burn: the 148 is in flight
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    latest(db, 143, 'monad-u1', '2026-11-06T17:55:00.000Z')
    home(db, 'h1', 148 * USDC, 'minted', 101, 500)
    expect((await loadValueSeries(db, 'u1', NOW)).points).toEqual([
      { day: '2026-11-05', usd: 948 },
      { day: '2026-11-06', usd: 800, partial: true },
    ])
  })

  test('review #426 r2: an adopted mint (minted_block recorded later than the real mint) never adds the money twice', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 948 * USDC, 600) // real mint at 500: Base holds it
    daily(db, '2026-11-05', 143, 'monad-u1', 0, 130) // after the burn
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    latest(db, 143, 'monad-u1', '2026-11-06T17:55:00.000Z')
    home(db, 'h1', 148 * USDC, 'minted', 101, 700) // adoption found it at 700
    expect((await loadValueSeries(db, 'u1', NOW)).points).toEqual([{ day: '2026-11-05', usd: 948, partial: true }])
  })

  test('review #426 r3: money that reached Monad after its read and went straight home is not taken out of that read', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 148 * USDC, 600) // after the home mint at 500
    daily(db, '2026-11-05', 143, 'monad-u1', 800 * USDC, 100) // read before the 148 arrived (out mint at 105)
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    latest(db, 143, 'monad-u1', '2026-11-06T17:55:00.000Z')
    db.raw.exec(
      `INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at)
       VALUES ('o1', 'out', 'base-u1', 'prod', ${148 * USDC}, 'minted', 300, NULL, 105, NULL, '2026-11-05T10:00:00.000Z')`,
    )
    home(db, 'h1', 148 * USDC, 'minted', 110, 500)
    expect((await loadValueSeries(db, 'u1', NOW)).points).toEqual([{ day: '2026-11-05', usd: 948, partial: true }])
  })

  test('a transfer not minted yet, with the source read still holding it, changes nothing', async () => {
    const db = seed()
    daily(db, '2026-11-06', 8453, 'base-u1', 800 * USDC, 450)
    daily(db, '2026-11-06', 143, 'monad-u1', 100 * USDC, 100)
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    latest(db, 143, 'monad-u1', '2026-11-06T17:55:00.000Z')
    home(db, 'flying', 30 * USDC, 'burned', 250, null)
    home(db, 'asked', 20 * USDC, 'requested', null, null)
    expect((await loadValueSeries(db, 'u1', NOW)).points).toEqual([{ day: '2026-11-06', usd: 900 }])
  })

  test('no rows yet: empty series, no asOf', async () => {
    expect(await loadValueSeries(seed(), 'u1', NOW)).toEqual({ asOf: null, points: [], chains: [], netDeposited: { usd: 0, status: 'none' } })
  })
})

function flow(db: ReturnType<typeof seed>, chain: number, key: string, id: string, kind: 'in' | 'out' | 'gap', at: string, usdc: number) {
  db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (${chain}, '${key}', '${id}', '${kind}', ${Date.parse(at) / 1000}, ${usdc * USDC}, '${at}')`)
}

const cover = (db: ReturnType<typeof seed>, key = 'base-u1', chain = 8453) =>
  db.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (${chain}, '${key}', 'cover:0', 'cover', 1, 0, 'x')`)

describe('net deposited (otto/mamoru#380)', () => {
  test('each day carries the cumulative in minus out up to its end; the total is the net now', async () => {
    const db = seed()
    daily(db, '2026-11-04', 8453, 'base-u1', 1000 * USDC)
    daily(db, '2026-11-05', 8453, 'base-u1', 1500 * USDC)
    daily(db, '2026-11-06', 8453, 'base-u1', 1100 * USDC)
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-04T09:00:00.000Z', 1000)
    flow(db, 8453, 'base-u1', 'in:0xb:1', 'in', '2026-11-05T23:59:59.000Z', 400)
    flow(db, 8453, 'base-u1', 'out:0xc', 'out', '2026-11-06T08:00:00.000Z', 300)
    flow(db, 8453, 'base-u2', 'in:0xd:0', 'in', '2026-11-04T09:00:00.000Z', 9999) // another owner
    cover(db)
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.points.map((p) => p.deposited)).toEqual([1000, 1400, 1100])
    expect(v.netDeposited).toEqual({ usd: 1100, status: 'complete', since: '2026-11-04' })
  })

  test('value before the first known flow is partial; no flow at all is none, never a zero baseline', async () => {
    const db = seed()
    daily(db, '2026-11-01', 8453, 'base-u1', 500 * USDC)
    daily(db, '2026-11-06', 8453, 'base-u1', 520 * USDC)
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    expect((await loadValueSeries(db, 'u1', NOW)).netDeposited).toEqual({ usd: 0, status: 'none' })
    flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-05T09:00:00.000Z', 20)
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.netDeposited.status).toBe('partial')
    expect(v.points[0]!.deposited).toBe(0)
  })

  test('a first day the flows do not explain, and an operator gap, are partial; more out than in is a negative baseline, not zero', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 1020 * USDC)
    daily(db, '2026-11-06', 8453, 'base-u1', 1030 * USDC)
    latest(db, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-05T09:00:00.000Z', 20) // the 1,000 deposited before it was never kept
    expect((await loadValueSeries(db, 'u1', NOW)).netDeposited.status).toBe('partial')

    const ok = seed()
    daily(ok, '2026-11-05', 8453, 'base-u1', 100 * USDC)
    daily(ok, '2026-11-06', 8453, 'base-u1', 0)
    latest(ok, 8453, 'base-u1', '2026-11-06T17:50:00.000Z')
    flow(ok, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-05T09:00:00.000Z', 100)
    flow(ok, 8453, 'base-u1', 'out:0xb', 'out', '2026-11-06T09:00:00.000Z', 110)
    cover(ok)
    const v = await loadValueSeries(ok, 'u1', NOW)
    expect(v.points.map((p) => p.deposited)).toEqual([100, -10])
    expect(v.netDeposited).toEqual({ usd: -10, status: 'complete', since: '2026-11-05' })
    ok.raw.exec(`INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (8453, 'base-u1', 'gap:deposits-cap', 'gap', 1, 0, 'x')`)
    expect((await loadValueSeries(ok, 'u1', NOW)).netDeposited.status).toBe('partial')
  })

  test('without the operator\'s cover row the net deposited is never complete', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 100 * USDC)
    flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-05T01:00:00.000Z', 100)
    expect((await loadValueSeries(db, 'u1', NOW)).netDeposited.status).toBe('partial')
    cover(db)
    expect((await loadValueSeries(db, 'u1', NOW)).netDeposited.status).toBe('complete')
  })

  test('Base and Monad flows of one owner are summed', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 100 * USDC)
    daily(db, '2026-11-05', 143, 'monad-u1', 50 * USDC)
    flow(db, 8453, 'base-u1', 'in:0xa:0', 'in', '2026-11-05T01:00:00.000Z', 100)
    flow(db, 143, 'monad-u1', 'in:0xb:0', 'in', '2026-11-05T02:00:00.000Z', 50)
    cover(db)
    expect((await loadValueSeries(db, 'u1', NOW)).netDeposited.status).toBe('partial') // Monad is not vouched
    cover(db, 'monad-u1', 143)
    expect((await loadValueSeries(db, 'u1', NOW)).netDeposited).toEqual({ usd: 150, status: 'complete', since: '2026-11-05' })
  })
})

describe('writeFlows', () => {
  test('writes each flow once for a known Safe; unknown Safes, bad rows and repeats add nothing', async () => {
    const db = seed()
    const resolve = async (chainId: number, address: string) => (chainId === 8453 && address === '0x00000000000000000000000000000000000000b1' ? { accountKey: 'base-u1' } : null)
    const snap = {
      chainId: 8453,
      receipts: [
        { safe: '0x00000000000000000000000000000000000000B1', flows: [{ id: 'in:0xa:0', t: 1_762_000_000, kind: 'in' as const, usdc: '2000000' }, { id: 'out:0xb', t: 1_762_000_100, kind: 'out' as const, usdc: '0' }, { id: 'gap:x', t: 1_762_000_200, kind: 'gap' as const, usdc: '0' }, { id: 'gap:bad', t: 1_762_000_200, kind: 'gap' as const, usdc: '5' }] },
        { safe: '0x00000000000000000000000000000000000000ff', flows: [{ id: 'in:0xc:0', t: 1_762_000_000, kind: 'in' as const, usdc: '5' }] },
      ],
    }
    await writeFlows(db, snap, NOW, resolve)
    await writeFlows(db, snap, new Date('2026-11-07T00:00:00.000Z'), resolve)
    const rows = db.raw.query('SELECT account_key, flow_id, kind, usd, updated_at FROM account_flows ORDER BY flow_id').all()
    expect(rows).toEqual([
      { account_key: 'base-u1', flow_id: 'gap:x', kind: 'gap', usd: 0, updated_at: NOW.toISOString() },
      { account_key: 'base-u1', flow_id: 'in:0xa:0', kind: 'in', usd: 2_000_000, updated_at: NOW.toISOString() },
    ])
  })
})

describe('GET /api/accounts/:key/value-series (STATS-S10)', () => {
  test('needs a session; another owner and a malformed key get the same 404', async () => {
    const h = harness()
    const a = await register(h, PASSKEY_A)
    const b = await register(h, PASSKEY_B)
    const owner = (await a.json()) as OwnerResponse
    expect((await h.request(`/api/accounts/${owner.accountKey}/value-series`)).status).toBe(401)
    expect((await h.request(`/api/accounts/${owner.accountKey}/value-series`, { cookie: sessionCookie(b) })).status).toBe(404)
    expect((await h.request(`/api/accounts/not-a-key/value-series`, { cookie: sessionCookie(a) })).status).toBe(404)
    const res = await h.request(`/api/accounts/${owner.accountKey}/value-series`, { cookie: sessionCookie(a) })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ asOf: null, points: [], chains: [], netDeposited: { usd: 0, status: 'none' } })
  })
})

describe('flows before the migration', () => {
  test('a missing account_flows table leaves the Total value series working, baseline unknown', async () => {
    const db = seed()
    daily(db, '2026-11-05', 8453, 'base-u1', 100 * USDC)
    db.raw.exec('DROP TABLE account_flows')
    const v = await loadValueSeries(db, 'u1', NOW)
    expect(v.points).toEqual([{ day: '2026-11-05', usd: 100, partial: true }])
    expect(v.netDeposited).toEqual({ usd: 0, status: 'none' })
  })
})
