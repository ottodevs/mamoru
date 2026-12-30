import { describe, expect, test } from 'bun:test'
import { memoryD1 } from './d1.ts'
import { fetchOperatorMetrics, pullOperatorMetrics, toStoredMetrics, writeOperatorMetrics, type OperatorMetricsWire } from '../../src/api/operator-metrics.ts'
import type { OperatorFetch } from '../../src/api/yield-ledger.ts'

const SECRET = 'test-operator-secret'

const AUTH = { account: '3f9a7c21', active: true, policyId: 'conservador-live-v2', policyVersion: '2', pools: ['pool:USDC/cbBTC/500'], validUntil: '2026-11-01T00:00:00.000Z', grants: [{ grant: 'enter-swap:pool:USDC/cbBTC/500', usedBps: 1200 }], capUsdc: 2000, capSource: 'override' as const, signedCapUsdc: 1000, holds: ['SESSION_RENEWAL_DUE'], deactivated: null, strategy: { choice: { id: 7, strategy: 'vault', policyId: null, kept: false }, runs: 'vault' as const, finished: true }, stop: null }

function rawMetrics(over: Partial<OperatorMetricsWire> = {}): OperatorMetricsWire {
  return {
    generatedAt: '2026-10-18T09:00:00.000Z',
    operator: {
      uptimeSeconds: 123,
      gitSha: '5efba44',
      chainId: 8453,
      live: true,
      policyId: 'conservador-live-v2',
      relayer: { address: '0x1111111111111111111111111111111111111111', balanceWei: '812345678901234567', balanceCachedAgeMs: 12 },
      accounts: { known: 14, active: 9, armed: 1 },
      settings: null,
    },
    rpc: {
      cumulative: { 'base-mainnet.g.alchemy.com#1': { eth_call: { requests: 1820, errors: { rateCapacity: 3, invalidParams: 0, timeout: 1, other: 0 }, fallbacks: 2, getLogsChunks: 0, cuEstimate: 47320 } } },
      cuEstimateTotal: 1_452_300,
      last48h: [{ hourStart: '2026-10-17T10:00:00.000Z', data: {} }],
      logRanges: { 'base-mainnet.g.alchemy.com#1': { accepted: 10, no_witness: 0, hash_mismatch: 0, provider_error: 0 } },
      byComponent: { cumulative: { engine: { eth_call: { requests: 100, cuEstimate: 2600 } } }, last48h: [] },
      note: "cuEstimate is a static per-method estimate (see metrics.ts CU_TABLE), not Alchemy's billed figure",
    },
    engines: [{ account: '3f9a7c21', lastReviewAt: '2026-10-18T08:59:00.000Z', lastDecisionCode: 'DECIDE_HOLD', consecutiveErrors: 0, lastErrorClass: null, lastErrorAt: null, reviewsLastHour: 58, errorsLastHour: 0, waitCode: 'DECIDE_IN_RANGE', waitSince: '2026-10-18T08:00:00.000Z' }],
    opsRecent: [{ accountKey: '3f9a7c21', kind: 'enter', state: 'confirmed', at: '2026-10-18T08:58:00.000Z', code: null, step: 'enter_mint', reason: 'DECIDE_ENTER' }],
    authorizations: [AUTH],
    ...over,
  }
}

const okFetcher = (body: OperatorMetricsWire): OperatorFetch => async () => new Response(JSON.stringify(body), { status: 200 })
const row = (db: ReturnType<typeof memoryD1>) => db.raw.query('SELECT * FROM operator_metrics_latest WHERE id = 1').get() as Record<string, unknown> | null

describe('toStoredMetrics (otto/mamoru#129 follow-up)', () => {
  test('drops rpc.cumulative, rpc.logRanges and the chainId/live/policyId/balanceCachedAgeMs fields', () => {
    const stored = toStoredMetrics(rawMetrics())
    expect('cumulative' in stored.rpc).toBe(false)
    expect('logRanges' in stored.rpc).toBe(false)
    expect('chainId' in stored.operator).toBe(false)
    expect('live' in stored.operator).toBe(false)
    expect('policyId' in stored.operator).toBe(false)
    expect('balanceCachedAgeMs' in stored.operator.relayer).toBe(false)
    expect(JSON.stringify(stored)).not.toContain('base-mainnet.g.alchemy.com')
  })

  test('keeps gitSha, uptimeSeconds, relayer.{address,balanceWei}, accounts, settings, rpc.{last48h,cuEstimateTotal,byComponent}, engines, opsRecent', () => {
    const stored = toStoredMetrics(rawMetrics())
    expect(stored.operator.gitSha).toBe('5efba44')
    expect(stored.operator.uptimeSeconds).toBe(123)
    expect(stored.operator.relayer).toEqual({ address: '0x1111111111111111111111111111111111111111', balanceWei: '812345678901234567' })
    expect(stored.operator.accounts).toEqual({ known: 14, active: 9, armed: 1 })
    expect(stored.rpc.cuEstimateTotal).toBe(1_452_300)
    expect(stored.rpc.last48h).toEqual([{ hourStart: '2026-10-17T10:00:00.000Z', data: {} }])
    expect(stored.engines.length).toBe(1)
    expect(stored.opsRecent).toEqual([{ accountKey: '3f9a7c21', kind: 'enter', state: 'confirmed', at: '2026-10-18T08:58:00.000Z', code: null, step: 'enter_mint', reason: 'DECIDE_ENTER' }])
  })
})

describe('fetchOperatorMetrics', () => {
  test('null, not thrown, on a non-200 answer', async () => {
    const got = await fetchOperatorMetrics('http://operator', SECRET, async () => new Response('{}', { status: 503 }))
    expect(got).toBeNull()
  })

  test('null, not thrown, when the fetcher itself throws (operator unreachable)', async () => {
    const got = await fetchOperatorMetrics('http://operator', SECRET, async () => {
      throw new Error('connect refused')
    })
    expect(got).toBeNull()
  })

  test('a 200 answer parses to the raw JSON, untyped (never cast to OperatorMetricsWire)', async () => {
    const got = await fetchOperatorMetrics('http://operator', SECRET, okFetcher(rawMetrics()))
    expect((got as { operator: { gitSha: string } }).operator.gitSha).toBe('5efba44')
  })
})

describe('toStoredMetrics never spreads the input (code-review finding, PR #92)', () => {
  test('an opsRecent item carrying ownerGrants/sessionKey/signature is stored without them', () => {
    const dirty = rawMetrics({
      opsRecent: [
        {
          accountKey: '3f9a7c21',
          kind: 'enter',
          state: 'confirmed',
          at: '2026-10-18T08:58:00.000Z',
          code: null,
          // @ts-expect-error extra fields a real engine op may carry, that must never reach storage
          ownerGrants: [{ name: 'enter-swap', grant: {}, permissionId: '0x01' }],
          sessionKey: '0xdeadbeef',
          signature: '0xabc123',
          permissionId: '0x01',
          calls: [{ to: '0x1', data: '0x2' }],
        },
      ],
    })
    const stored = toStoredMetrics(dirty)
    expect(stored.opsRecent).toEqual([{ accountKey: '3f9a7c21', kind: 'enter', state: 'confirmed', at: '2026-10-18T08:58:00.000Z', code: null, step: null, reason: null }])
    expect(Object.keys(stored.opsRecent[0]!).sort()).toEqual(['accountKey', 'at', 'code', 'kind', 'reason', 'state', 'step'])
    const dump = JSON.stringify(stored)
    expect(dump).not.toContain('ownerGrants')
    expect(dump).not.toContain('sessionKey')
    expect(dump).not.toContain('signature')
    expect(dump).not.toContain('permissionId')
    expect(dump).not.toContain('deadbeef')
  })

  test('a response without opsRecent at all stores opsRecent: [] (older operator, otto/mamoru#129)', () => {
    const noOpsRecent = rawMetrics() as unknown as Record<string, unknown>
    delete noOpsRecent.opsRecent
    const stored = toStoredMetrics(noOpsRecent)
    expect(stored.opsRecent).toEqual([])
    expect('opsRecent' in stored).toBe(true)
  })

  test('a non-array opsRecent, or an item missing a required field, is dropped rather than stored malformed', () => {
    expect(toStoredMetrics(rawMetrics({ opsRecent: 'not an array' as unknown as never })).opsRecent).toEqual([])
    const stored = toStoredMetrics(rawMetrics({ opsRecent: [{ accountKey: '3f9a7c21', kind: 'enter' } as never, { accountKey: '9b0e41aa', kind: 'renew', state: 'confirmed', at: '2026-10-18T08:00:00.000Z', code: null, step: null, reason: null }] }))
    expect(stored.opsRecent).toEqual([{ accountKey: '9b0e41aa', kind: 'renew', state: 'confirmed', at: '2026-10-18T08:00:00.000Z', code: null, step: null, reason: null }])
  })

  test('otto/mamoru#525: opsRecent keeps step and reason, engines keep waitCode/waitSince; a non-string becomes null', () => {
    const stored = toStoredMetrics(
      rawMetrics({
        opsRecent: [
          { accountKey: '3f9a7c21', kind: 'reduce', state: 'confirmed', at: '2026-12-03T10:00:00.000Z', code: null, step: 'rerange', reason: 'DECIDE_RANGE_ADJUST' },
          { accountKey: '9b0e41aa', kind: 'reduce', state: 'confirmed', at: '2026-12-03T09:00:00.000Z', code: null, step: 7 as never, reason: {} as never },
        ],
        engines: [{ account: '3f9a7c21', lastReviewAt: null, lastDecisionCode: 'DECIDE_HOLD', consecutiveErrors: 0, lastErrorClass: null, lastErrorAt: null, reviewsLastHour: 1, errorsLastHour: 0, waitCode: 'DECIDE_ENTRY_PAUSED_FALL', waitSince: '2026-12-03T10:05:00.000Z' }],
      }),
    )
    expect(stored.opsRecent.map((o) => [o.step, o.reason])).toEqual([
      ['rerange', 'DECIDE_RANGE_ADJUST'],
      [null, null],
    ])
    expect(stored.engines[0]).toMatchObject({ waitCode: 'DECIDE_ENTRY_PAUSED_FALL', waitSince: '2026-12-03T10:05:00.000Z' })
    // A since that is not a date, or without a code, is dropped.
    const bad = rawMetrics()
    expect(toStoredMetrics({ ...bad, engines: [{ ...bad.engines[0]!, waitSince: 'yesterday' }] }).engines[0]!.waitSince).toBeNull()
    expect(toStoredMetrics({ ...bad, engines: [{ ...bad.engines[0]!, waitCode: null }] }).engines[0]!.waitSince).toBeNull()
    expect(toStoredMetrics({ ...bad, engines: [{ ...bad.engines[0]!, waitCode: '' }] }).engines[0]).toMatchObject({ waitCode: null, waitSince: null })
    // An operator that predates #525: both null.
    const older = rawMetrics()
    const { waitCode: _c, waitSince: _s, ...engine } = older.engines[0]!
    const { step: _st, reason: _r, ...op } = older.opsRecent[0]!
    const stale = toStoredMetrics({ ...older, engines: [engine], opsRecent: [op] })
    expect(stale.engines[0]).toMatchObject({ waitCode: null, waitSince: null })
    expect(stale.opsRecent[0]).toMatchObject({ step: null, reason: null })
  })

  test('a whole operator/rpc/engines section that is missing, or not the right shape, defaults rather than throws', () => {
    expect(toStoredMetrics({})).toEqual({
      generatedAt: '',
      operator: { gitSha: '', uptimeSeconds: 0, relayer: { address: '', balanceWei: '' }, accounts: { known: 0, active: 0, armed: 0 }, settings: null },
      rpc: { last48h: [], cuEstimateTotal: 0, byComponent: { cumulative: {}, last48h: [] } },
      engines: [],
      opsRecent: [],
      authorizations: [],
    })
    expect(toStoredMetrics(null)).toEqual(toStoredMetrics({}))
    expect(toStoredMetrics('garbage')).toEqual(toStoredMetrics({}))
  })

  test('an extra top-level or nested property anywhere in the input never reaches the stored object', () => {
    const dirty = { ...rawMetrics(), operatorSecret: 'OPERATOR_SECRET_LEAK', operator: { ...rawMetrics().operator, relayer: { ...rawMetrics().operator.relayer, privateKey: '0xleaked' } } }
    const dump = JSON.stringify(toStoredMetrics(dirty))
    expect(dump).not.toContain('OPERATOR_SECRET_LEAK')
    expect(dump).not.toContain('privateKey')
    expect(dump).not.toContain('0xleaked')
  })
})

describe('writeOperatorMetrics / pullOperatorMetrics (otto/mamoru#129 follow-up)', () => {
  test('writes one row', async () => {
    const db = memoryD1()
    await writeOperatorMetrics(db, toStoredMetrics(rawMetrics()), new Date('2026-10-18T09:00:05.000Z'))
    const r = row(db)
    expect(r?.id).toBe(1)
    expect(r?.generated_at).toBe('2026-10-18T09:00:00.000Z')
    expect(r?.fetched_at).toBe('2026-10-18T09:00:05.000Z')
    const payload = JSON.parse(r?.payload_json as string)
    expect(payload.operator.gitSha).toBe('5efba44')
  })

  test('overwrites on the next pull, not a second row', async () => {
    const db = memoryD1()
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics()), new Date('2026-10-18T09:00:05.000Z'))
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '2026-10-18T09:10:00.000Z', operator: { ...rawMetrics().operator, gitSha: '6a01bee' } })), new Date('2026-10-18T09:10:05.000Z'))
    expect(db.raw.query('SELECT COUNT(*) as n FROM operator_metrics_latest').get()).toEqual({ n: 1 })
    const r = row(db)
    expect(r?.generated_at).toBe('2026-10-18T09:10:00.000Z')
    expect(JSON.parse(r?.payload_json as string).operator.gitSha).toBe('6a01bee')
  })

  test('an older payload after a newer one leaves the newer row (freshness guard, code-review finding PR #92)', async () => {
    const db = memoryD1()
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '2026-10-18T09:10:00.000Z', operator: { ...rawMetrics().operator, gitSha: 'newer-sha' } })), new Date('2026-10-18T09:10:05.000Z'))
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '2026-10-18T09:00:00.000Z', operator: { ...rawMetrics().operator, gitSha: 'older-sha' } })), new Date('2026-10-18T09:00:05.000Z'))
    const r = row(db)
    expect(r?.generated_at).toBe('2026-10-18T09:10:00.000Z')
    expect(JSON.parse(r?.payload_json as string).operator.gitSha).toBe('newer-sha')
  })

  test('a non-ISO generatedAt is refused: nothing is written, the existing row (if any) is untouched', async () => {
    const db = memoryD1()
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '2026-10-18T09:00:00.000Z' })), new Date())
    const before = row(db)
    const wrote = await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: 'not-a-date' })), new Date())
    expect(wrote).toBe(false)
    expect(row(db)).toEqual(before)

    const fresh = memoryD1()
    await expect(writeOperatorMetrics(fresh, toStoredMetrics(rawMetrics({ generatedAt: '' })), new Date())).resolves.toBeUndefined()
    expect(row(fresh)).toBeNull()
  })

  test('a Date.parse-only timestamp (no ISO date-time with zone) is refused (review r2, PR #92)', async () => {
    const db = memoryD1()
    const wrote = await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '10/18/2026 09:20:00' })), new Date())
    expect(wrote).toBe(false)
    expect(row(db)).toBeNull()
  })

  test('a two-digit year is not remapped to the 1900s by the calendar check (review r4, PR #92)', async () => {
    const db = memoryD1()
    expect(await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '0099-12-31T23:59:59Z' })), new Date())).toBe(true)
    expect(row(db)?.generated_at).toBe('0099-12-31T23:59:59.000Z')
  })

  test('an impossible calendar date is refused, not rolled over by Date.parse (review r3, PR #92)', async () => {
    for (const bad of ['2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-10-18T24:00:00Z', '2026-10-18T10:61:00Z', '2026-10-18T10:00:00+15:00']) {
      const db = memoryD1()
      expect(await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: bad })), new Date())).toBe(false)
      expect(row(db)).toBeNull()
    }
  })

  test('an offset timestamp is stored as canonical UTC, so an earlier instant never wins the guard (review r2, PR #92)', async () => {
    const db = memoryD1()
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '2026-10-18T10:00:00.000Z', operator: { ...rawMetrics().operator, gitSha: 'ten-utc' } })), new Date())
    // 11:00+02:00 is 09:00Z: older, even though the raw string sorts after the stored one.
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '2026-10-18T11:00:00+02:00', operator: { ...rawMetrics().operator, gitSha: 'nine-utc' } })), new Date())
    expect(row(db)?.generated_at).toBe('2026-10-18T10:00:00.000Z')
    expect(JSON.parse(row(db)?.payload_json as string).operator.gitSha).toBe('ten-utc')
    const fresh = memoryD1()
    await pullOperatorMetrics(fresh, 'http://operator', SECRET, okFetcher(rawMetrics({ generatedAt: '2026-10-18T13:00:00+02:00' })), new Date())
    expect(row(fresh)?.generated_at).toBe('2026-10-18T11:00:00.000Z')
  })

  test('a failed fetch writes nothing and does not throw', async () => {
    const db = memoryD1()
    await expect(
      pullOperatorMetrics(db, 'http://operator', SECRET, async () => {
        throw new Error('connect refused')
      }, new Date()),
    ).resolves.toBe(false)
    expect(row(db)).toBeNull()
  })

  test('a 404 (operator reachable, no /metrics) also writes nothing and does not throw', async () => {
    const db = memoryD1()
    const wrote = await pullOperatorMetrics(db, 'http://operator', SECRET, async () => new Response('{}', { status: 404 }), new Date())
    expect(wrote).toBe(false)
    expect(row(db)).toBeNull()
  })

  test('the stored row never carries rpc.cumulative, rpc.logRanges, chainId/live/policyId or balanceCachedAgeMs', async () => {
    const db = memoryD1()
    await pullOperatorMetrics(db, 'http://operator', SECRET, okFetcher(rawMetrics()), new Date())
    const raw = row(db)?.payload_json as string
    expect(raw).not.toContain('base-mainnet.g.alchemy.com')
    expect(raw).not.toContain('balanceCachedAgeMs')
    expect(raw).not.toContain('logRanges')
    const payload = JSON.parse(raw)
    expect('cumulative' in payload.rpc).toBe(false)
    expect('chainId' in payload.operator).toBe(false)
    expect('live' in payload.operator).toBe(false)
    expect('policyId' in payload.operator).toBe(false)
  })
})

describe('toStoredMetrics: authorizations (otto/mamoru#26)', () => {
  test('kept field by field; extra fields, bad entries and bad values dropped; an older operator stores []', () => {
    expect(toStoredMetrics(rawMetrics()).authorizations).toEqual([AUTH])
    const dirty = rawMetrics({
      authorizations: [
        { ...AUTH, account: '3f9a7c21-full-key', sessionKey: '0x' + 'ab'.repeat(32), grants: [{ grant: 'x', usedBps: 5, permissionId: '0x01' }, { usedBps: 1 }], capSource: 'whatever', validUntil: 'tomorrow', holds: ['SESSION_EXPIRED', 7] },
        { capUsdc: 5 },
      ] as never,
    })
    const [a, ...rest] = toStoredMetrics(dirty).authorizations
    expect(rest).toEqual([])
    expect(a).toEqual({ ...AUTH, account: '3f9a7c21', grants: [{ grant: 'x', usedBps: 5 }], capSource: 'default', validUntil: null, holds: ['SESSION_EXPIRED'] })
    expect(JSON.stringify(a)).not.toContain('abab')
    const old = rawMetrics() as Partial<OperatorMetricsWire>
    delete old.authorizations
    expect(toStoredMetrics(old).authorizations).toEqual([])
  })

  test('otto/mamoru#617: what the owner chose, field by field; a state this Worker does not know reads as unknown; null from an older operator', () => {
    const of = (strategy: unknown) => toStoredMetrics(rawMetrics({ authorizations: [{ ...AUTH, strategy }] as never })).authorizations[0]!.strategy
    const { choice } = AUTH.strategy!
    expect(of({ ...AUTH.strategy, approval: '0xab', choice: { ...choice, proof: '0xab' } })).toEqual(AUTH.strategy)
    expect(of({ choice: { ...choice, strategy: 'policy', policyId: 'conservador-live-v9', kept: true }, runs: 'unknown', finished: false })).toEqual({ choice: { id: 7, strategy: 'policy', policyId: 'conservador-live-v9', kept: true }, runs: 'unknown', finished: false })
    expect(of({ choice: null, runs: 'none', finished: false })).toEqual({ choice: null, runs: 'none', finished: false })
    expect(of({ choice, runs: 'half', finished: 'yes' })).toEqual({ choice, runs: 'unknown', finished: false })
    const waits = { code: 'DECIDE_WAIT_DEPTH', since: '2026-12-27T01:00:00.000Z' }
    expect(of({ ...AUTH.strategy, waits: { ...waits, amount: '5' } })).toEqual({ ...AUTH.strategy!, waits })
    for (const bad of [null, { code: 7, since: waits.since }, { code: 'x', since: 'soon' }]) expect(of({ ...AUTH.strategy, waits: bad })).toEqual(AUTH.strategy)
    for (const none of [undefined, null, 7, {}]) expect(of(none)).toBeNull()
  })

  test('otto/mamoru#553: the automatic stop field by field, or why there is none; one that cannot be read never says there is none', () => {
    const of = (stop: unknown) => toStoredMetrics(rawMetrics({ authorizations: [{ ...AUTH, stop }] as never })).authorizations[0]!.stop
    const stop = { off: null, floorBps: 8500, multiplier: 2, reentry: { decayDays: 30 }, highUsdc: 1000.5, highSince: '2026-12-28T01:00:00.000Z', floorUsdc: 850.42, shareBps: 2000, since: '2026-12-29T01:00:00.000Z', selling: true, readAt: '2026-12-29T02:00:00.000Z' }
    expect(of({ ...stop, high: '1', reentry: { decayDays: 30, x: 1 } })).toEqual(stop as never)
    for (const reentry of ['hand', 'ema']) expect(of({ ...stop, reentry })).toEqual({ ...stop, reentry } as never)
    const early = { ...stop, highUsdc: null, highSince: null, floorUsdc: null, shareBps: null, since: null, selling: false, readAt: null }
    expect(of(early)).toEqual(early as never)
    const unread = { why: 'its book is gone', since: '2026-12-29T03:00:00.000Z', lost: true }
    expect(of({ ...stop, unread })).toEqual({ ...stop, unread } as never)
    expect(of({ ...stop, unread: { why: 'x', since: unread.since, sells: true } })).toMatchObject({ unread: { why: 'x', since: unread.since, sells: true } } as never)
    expect(of({ ...stop, unread: { ...unread, lost: 'yes' } })).toEqual({ ...stop, unread: { why: unread.why, since: unread.since } } as never)
    expect(of({ ...stop, unread: { why: 7, since: stop.since } })).toEqual(stop as never)
    for (const off of ['not-set', 'not-named', 'refused', 'vault', 'strategy-unknown', 'strategy-unlisted', 'damaged', 'unknown']) expect(of({ off, floorBps: 8500 })).toEqual({ off } as never)
    expect(of({ off: 'a reason from the future' })).toEqual({ off: 'unknown' })
    // An operator that does not say whether it sells, nor when it last read.
    const { selling: _s, readAt: _r, ...before } = stop
    expect(of(before)).toEqual({ ...stop, selling: false, readAt: null } as never)
    // An older operator says nothing of it.
    for (const none of [undefined, null]) expect(of(none)).toBeNull()
    for (const bad of [7, {}, { ...stop, reentry: 'later' }, { ...stop, floorBps: '8500' }]) expect(of(bad)).toEqual({ off: null, unreadable: true })
  })
})
