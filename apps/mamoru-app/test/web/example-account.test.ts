import { describe, expect, test } from 'bun:test'
import { MAMORU_FEE_BPS } from '../../src/api/accounts/vs-idle.ts'
import { ApiRequestError, type ApiClient } from '../../src/web/api/client.ts'
import { EXAMPLE_DEPOSIT, EXAMPLE_FEE_BPS, exampleAccount } from '../../src/web/example/account.ts'
import { exampleClient } from '../../src/web/example/client.ts'
import replay from '../../src/web/example/sep2026-10530.json'

// otto/mamoru#520: the visitor's example account is the Lab replay agreed on the ticket, turned into the account's payloads.
const NOW = Date.UTC(2026, 11, 7, 12, 0)
const a = exampleAccount(NOW)

describe('the example account', () => {
  test('is the replay of the live policy: 10,530 USDC, sep2026, conservador-live-v8', () => {
    expect(replay.source.resultHash).toBe('0x434cc2c2b70cc6d251f7a0202520be6ad1a845d160e5502b6b07bf3641369104')
    expect(replay.source.policyId).toBe('conservador-live-v8')
    expect(EXAMPLE_DEPOSIT).toBe(10_530)
  })
  test('charges the fee every account pays', () => expect(EXAMPLE_FEE_BPS).toBe(MAMORU_FEE_BPS))
  test('its month ends now and it opened 30 days before', () => {
    expect(a.valueSeries.points.at(-1)!.day).toBe('2026-12-07')
    expect(a.valueSeries.points[0]!.day).toBe('2026-11-07')
    expect(Math.round((NOW - a.openedAt) / 86_400_000)).toBe(30)
  })
  test('value: the replay\'s end less the fee; vs. idle adds up', () => {
    expect(a.vsIdle.valueUsd).toBe(10_754.58)
    const b = a.vsIdle.breakdown!
    expect(Math.round((b.feesUsd + b.priceMoveUsd! + b.costsUsd + b.mamoruFeeUsd) * 100) / 100).toBe(b.netUsd!)
    expect(b.netUsd).toBe(Math.round((a.vsIdle.valueUsd! - EXAMPLE_DEPOSIT) * 100) / 100)
  })
  test('three positions, one per bucket of the live policy: the Morpho vault, WETH/USDC, USDC/cbBTC', () => {
    expect(a.funding.positions.map((p) => p.pool)).toEqual(['vault:gtUSDCp', 'pool:WETH/USDC/3000', 'pool:USDC/cbBTC/500'])
    expect(a.apy.byPool!.map((b) => b.weight)).toEqual([5000, 2500, 2500])
  })
  test('positions and idle are the money map\'s total', () => {
    const placed = a.funding.positions.reduce((n, p) => n + BigInt(p.valueUsdc!), 0n)
    expect(placed + BigInt(a.funding.usdc)).toBe(BigInt(a.funding.money!.totalUsdc))
    expect(a.funding.positions.every((p) => p.inRange)).toBe(true)
  })
  test('history: every operation confirmed, newest first, no transaction to open', () => {
    expect(a.ops.length).toBe(replay.ops.length + 2)
    expect(a.ops.every((o) => o.state === 'confirmed' && !o.txHash)).toBe(true)
    expect(Date.parse(a.ops[0]!.updatedAt)).toBeGreaterThanOrEqual(Date.parse(a.ops.at(-1)!.updatedAt))
    expect(a.ops.at(-1)!.kind).toBe('deposit')
  })
})

describe('its client', () => {
  const live = { config: async () => ({}), feedback: async () => ({ id: 'x', received: true }), transferPrepare: async () => ({}), activate: async () => ({}) } as unknown as ApiClient
  const api = exampleClient(live, a)
  test('answers the account reads from the replay', async () => {
    expect((await api.funding('example')).money!.totalUsdc).toBe(a.funding.money!.totalUsdc)
    expect((await api.session())!.accountKey).toBe('example')
  })
  test('refuses every write', async () => {
    for (const call of [() => api.transferPrepare('example', { amountUsdc: '1', to: '0x0' } as never), () => api.activate('example', {} as never)]) {
      const e = await call().catch((x: unknown) => x)
      expect(e).toBeInstanceOf(ApiRequestError)
      expect((e as ApiRequestError).code).toBe('EXAMPLE_READ_ONLY')
    }
  })
})
