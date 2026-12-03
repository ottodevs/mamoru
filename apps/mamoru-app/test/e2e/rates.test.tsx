import { describe, expect, test } from 'bun:test'
import type { ApyView, FundingView } from '@mamoru/domain'
import { fixtureFunding, vsIdleFixture } from '../../src/web/fixtures/client.ts'
import { axisDays, BreakdownCard, chartRows, chartScale, PERIODS, periodView, valueRows, signed, type Period, type PeriodView } from '../../src/web/components/top-row.tsx'
import { maskDigits, setAmountsHidden } from '../../src/web/lib/mask.ts'
import { split } from '../../src/web/lib/money.ts'
import { bucketOf, currentRate, DAY_S, idleReason, monthlyRate, MONTH_S, positionRates, sourceName, unratedLabels, valueOf, workedRate } from '../../src/web/lib/rates.ts'
import { agoText, Balance, IdleNote, Indicators, Working } from '../../src/web/routes/home.tsx'
import { registries } from '@mamoru/registry'
import { render } from './render.ts'
import type { VsIdleView } from '../../src/web/api/client.ts'

// otto/mamoru#193: the dashboard's rates and the idle/working split.

const apy: ApyView = {
  pool: 'conservador-live-v2',
  currentPct: 6.4,
  currentWindow: '24h',
  currentSource: 'Plan pools, fee APR · GeckoTerminal/DefiLlama',
  monthlyPct: 5.9,
  monthlySource: 'Plan pools, 30-day mean · DefiLlama',
  byPool: [
    { pool: 'pool:USDC/USDT/100', weight: 5000, currentPct: 3.0, monthlyPct: 4.5 },
    { pool: 'pool:USDC/cbBTC/500', weight: 4000, currentPct: 7.3, monthlyPct: 18.9 },
    { pool: 'pool:WETH/USDC/3000', weight: 1000, currentPct: 20, monthlyPct: 55.1 },
  ],
  asOf: '2026-10-22T00:00:00.000Z',
}

const pos = (tokenId: string, pool: string, valueUsdc: string, inRange = true): FundingView['positions'][number] => ({ tokenId, pool, liquidity: '1', inRange, amountUsdc: '0', amountCbbtc: '0', valueUsdc })

// The mockup's account: 50.12 Stable, 39.80 Balanced, 9.97 Growth paused, 0.11 USDC idle.
const placed: FundingView = {
  ...fixtureFunding,
  active: true,
  usdc: '110000',
  idle: [{ token: 'USDC', amount: '110000', decimals: 6, valueUsdc: '110000' }],
  engine: { placing: false, nextReviewAt: null },
  positions: [pos('1', 'pool:USDC/USDT/100', '50120000'), pos('2', 'pool:USDC/cbBTC/500', '39800000'), pos('3', 'pool:WETH/USDC/3000', '9970000', false)],
}

describe('rates per position', () => {
  test('bucket, share and the pool rates; a paused position earns 0% today', () => {
    const rows = positionRates(placed, apy)
    expect(rows.map((r) => r.bucket)).toEqual(['Stable', 'Balanced', 'Growth'])
    expect(rows.map((r) => Math.round(r.sharePct!))).toEqual([50, 40, 10])
    expect(rows.map((r) => r.currentPct)).toEqual([3.0, 7.3, 0])
    expect(rows.map((r) => r.monthlyPct)).toEqual([4.5, 18.9, 55.1])
  })
  test('a pool given by address resolves to its plan pool and bucket', () => {
    expect(bucketOf('0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef')).toBe('Balanced')
    const rows = positionRates({ ...placed, positions: [pos('1', '0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef', '1000000')] }, apy)
    expect(rows[0]!.currentPct).toBe(7.3)
  })
  test('a pool with no rate source is null (n/a), not a guess', () => {
    const rows = positionRates({ ...placed, positions: [pos('1', 'pool:WETH/USDC/500', '1000000')] }, apy)
    expect(rows[0]!.currentPct).toBeNull()
    expect(rows[0]!.monthlyPct).toBeNull()
  })
})

// Rowan, 2 Nov: the APY counts only the capital that works or worked in the window; idle money is not in it.
describe('rates over the working capital', () => {
  // Beta account 5a7e0031 on 2 Nov: 146.68 idle, 4.79 in WETH/USDC at about 12%.
  const rowan: FundingView = {
    ...fixtureFunding,
    usdc: '146680000',
    idle: [{ token: 'USDC', amount: '146680000', decimals: 6, valueUsdc: '146680000' }],
    positions: [pos('1', 'pool:WETH/USDC/3000', '4790000')],
  }
  const at12 = { ...apy, byPool: [{ pool: 'pool:WETH/USDC/3000', weight: 1000, currentPct: 12, monthlyPct: 53.1 }, { pool: 'pool:USDC/USDT/100', weight: 5000, currentPct: 3, monthlyPct: 4.5 }] }
  test('90% idle and 10% at 12%: the 24 h figure is 12%, not 0.4%', () => {
    expect(workedRate(rowan, null, at12, 'currentPct', DAY_S).pct).toBe(12)
    expect(currentRate(positionRates(rowan, at12), at12, split(rowan, null)).pct).toBeCloseTo(0.38, 1)
  })
  test('capital that worked earlier in the window at another rate still counts, by amount and time', () => {
    // 6.90 in USDC/USDT for 12 h, then 4.79 in WETH/USDC for 6 h.
    const day = [
      { pool: 'pool:USDC/USDT/100', usdSeconds: 6_900_000 * 43_200 },
      { pool: 'pool:WETH/USDC/3000', usdSeconds: 4_790_000 * 21_600 },
    ]
    const r = workedRate(rowan, day, at12, 'currentPct', DAY_S)
    const expected = (3 * 6_900_000 * 43_200 + 12 * 4_790_000 * 21_600) / (6_900_000 * 43_200 + 4_790_000 * 21_600)
    expect(r.pct).toBe(Math.round(expected * 100) / 100)
  })
  test('the 30-day figure is the pools\' 30-day means over the capital that worked in the month', () => {
    expect(workedRate(rowan, [{ pool: 'pool:WETH/USDC/3000', usdSeconds: 1 }], at12, 'monthlyPct', MONTH_S).pct).toBe(53.1)
  })
  test('a vault is measured like a pool: its vault:* name carries its rate from apy.byPool', () => {
    const rates = { ...at12, byPool: [...at12.byPool, { pool: 'vault:steakUSDC', weight: 0, currentPct: 5, monthlyPct: 5 }] }
    const r = workedRate(rowan, [{ pool: 'pool:WETH/USDC/3000', usdSeconds: 10_000_000 * DAY_S }, { pool: 'vault:steakUSDC', usdSeconds: 10_000_000 * DAY_S }], rates, 'currentPct', DAY_S)
    expect(r.pct).toBe(8.5)
  })
  test('money working on Monad has no samples yet: the Base figure stands and says it covers Base only', () => {
    const monad = { ...pos('9', 'pool:WMON/USDC/3000', '50000000'), chainId: 143 } as FundingView['positions'][number]
    const both = { ...rowan, positions: [...rowan.positions, monad] }
    const day = [{ pool: 'pool:WETH/USDC/3000', usdSeconds: 1 }]
    expect(workedRate(both, day, at12, 'currentPct', DAY_S)).toMatchObject({ pct: 12, baseOnly: true })
    expect(workedRate(rowan, day, at12, 'currentPct', DAY_S).baseOnly).toBeUndefined()
    const { html } = render(<Indicators f={both} apy={at12} price={null} worked={{ asOf: new Date().toISOString(), day, month: day }} />)
    expect(html).toContain('rate-base-only')
    expect(html).toContain('Both figures cover')
  })
  test('with Monad samples in the window the note is gone; without them in that window it stays (otto/mamoru#343 phase B)', () => {
    const monad = { ...pos('9', 'pool:WMON/USDC/3000', '50000000'), chainId: 143 } as FundingView['positions'][number]
    const both = { ...rowan, positions: [...rowan.positions, monad] }
    const day = [{ pool: 'pool:WETH/USDC/3000', usdSeconds: 1 }, { pool: 'pool:WMON/USDC/3000', usdSeconds: 1 }]
    expect(workedRate(both, day, at12, 'currentPct', DAY_S, null, true, true).baseOnly).toBeUndefined()
    const asOf = new Date().toISOString()
    const rates = { ...at12, byPool: [...at12.byPool, { pool: 'pool:WMON/USDC/3000', weight: 0, currentPct: 9, monthlyPct: 9 }] }
    const shown = (chains: { day: number[]; month: number[] }) => render(<Indicators f={both} apy={rates} price={null} otherChain worked={{ asOf, day, month: day, chains }} />).html
    expect(shown({ day: [143], month: [143] })).not.toContain('rate-base-only')
    const dayOnly = shown({ day: [], month: [143] })
    expect(dayOnly).toContain('rate-base-only')
    expect(dayOnly).toContain('The 24h figure covers')
    expect(shown({ day: [], month: [] })).toContain('Both figures cover')
  })
  test('a Monad sleeve alone (its position closed) still marks the figure Base only', () => {
    const day = [{ pool: 'pool:WETH/USDC/3000', usdSeconds: 1 }]
    expect(workedRate(rowan, day, at12, 'currentPct', DAY_S, null, true)).toMatchObject({ pct: 12, baseOnly: true })
    expect(workedRate(rowan, null, at12, 'currentPct', DAY_S, null, true).baseOnly).toBeUndefined()
  })
  test('a ledger more than 6 h old is not shown as the 30-day figure either', () => {
    const old = { asOf: new Date(Date.now() - 7 * 3_600_000).toISOString(), day: [{ pool: 'pool:USDC/USDT/100', usdSeconds: 1 }], month: [{ pool: 'pool:USDC/USDT/100', usdSeconds: 1 }] }
    const { html } = render(<Indicators f={rowan} apy={at12} price={null} worked={old} />)
    expect(html).toMatch(/data-testid="rate-monthly"[^>]*>[^<]*(<[^>]+>)*53/)
  })
  test('each figure has its own scope: a 24h with nothing measured falls back to every open position, the 30-day one is Base-measured', () => {
    const monad = { ...pos('9', 'pool:WMON/USDC/3000', '50000000'), chainId: 143 } as FundingView['positions'][number]
    const both = { ...rowan, positions: [...rowan.positions, monad] }
    const month = [{ pool: 'pool:WETH/USDC/3000', usdSeconds: 1 }]
    const rates = { ...at12, byPool: [...at12.byPool, { pool: 'pool:WMON/USDC/3000', weight: 0, currentPct: 9, monthlyPct: 9 }] }
    const { html } = render(<Indicators f={both} apy={rates} price={null} worked={{ asOf: new Date().toISOString(), day: [], month }} />)
    expect(html).toContain('The 30-day figure covers')
    expect(html).not.toContain('Both figures')
  })
  test('with nothing measured, only positions in range and with liquidity stand in: an out-of-range LP is n/a, never a pool rate', () => {
    const out = { ...rowan, positions: [pos('1', 'pool:WETH/USDC/3000', '4790000', false)] }
    expect(workedRate(out, null, at12, 'currentPct', DAY_S)).toMatchObject({ pct: null, gap: 'no-positions' })
    const empty = { ...rowan, positions: [{ ...pos('1', 'pool:WETH/USDC/3000', '0'), liquidity: '0' }] }
    expect(workedRate(empty, null, at12, 'currentPct', DAY_S)).toMatchObject({ pct: null, gap: 'no-positions' })
    const mixed = { ...rowan, positions: [pos('1', 'pool:WETH/USDC/3000', '4790000', false), pos('2', 'pool:USDC/USDT/100', '1000000')] }
    expect(workedRate(mixed, null, at12, 'currentPct', DAY_S).pct).toBe(3)
  })
  test('a pool that worked with no rate and no other pool rated: n/a', () => {
    const r = workedRate(rowan, [{ pool: 'pool:USDC/cbBTC/500', usdSeconds: 1 }], at12, 'currentPct', DAY_S)
    expect(r.pct).toBeNull()
    expect(r.gap).toBe('no-data')
  })
  // otto/mamoru#363: one pool without a rate no longer blanks the account; it is left out of the weights and named.
  describe('partial rates (#363)', () => {
    const monadPos = { ...pos('9', 'pool:WMON/USDC/3000', '50000000'), chainId: 143 } as FundingView['positions'][number]
    const base = { ...rowan, positions: [pos('1', 'pool:WETH/USDC/3000', '10000000'), pos('2', 'pool:USDC/USDT/100', '30000000')] }
    const mixed = { ...base, positions: [...base.positions, monadPos] }
    test('Base only: every pool rated, value-weighted, nothing left out', () => {
      const r = workedRate(base, null, at12, 'currentPct', DAY_S)
      expect(r.pct).toBe(5.25) // (12 * 10 + 3 * 30) / 40
      expect(r.unrated).toBeUndefined()
    })
    test('Base + Monad with no Monad rate: the Base figure, Monad named as left out', () => {
      const r = workedRate(mixed, null, at12, 'currentPct', DAY_S)
      expect(r).toMatchObject({ pct: 5.25, gap: null, covered: 2, of: 3, unrated: ['pool:WMON/USDC/3000'] })
      const m = workedRate(mixed, null, at12, 'monthlyPct', MONTH_S)
      expect(m.pct).toBeCloseTo(16.65, 1) // (53.1 * 10 + 4.5 * 30) / 40
      expect(m.unrated).toEqual(['pool:WMON/USDC/3000'])
    })
    test('Base + Monad once Monad is rated: all three, nothing left out', () => {
      const rated = { ...at12, byPool: [...at12.byPool, { pool: 'pool:WMON/USDC/3000', weight: 0, currentPct: 10, monthlyPct: 20 }] }
      const r = workedRate(mixed, null, rated, 'currentPct', DAY_S)
      expect(r.pct).toBe(7.89) // (12 * 10 + 3 * 30 + 10 * 50) / 90
      expect(r.unrated).toBeUndefined()
    })
    test('no position has a rate: n/a', () => {
      const none = { ...at12, byPool: [] }
      expect(workedRate(mixed, null, none, 'currentPct', DAY_S)).toMatchObject({ pct: null, gap: 'no-data', covered: 0, of: 3 })
    })
    test('on Home: both figures show a rate, each with what is excluded and how much, not n/a', () => {
      const { html } = render(<Indicators f={mixed} apy={at12} price={null} />)
      expect(html).toMatch(/data-testid="rate-current"[^>]*>[^<]*(<[^>]+>)*5\.3%/)
      expect(html).toMatch(/data-testid="rate-monthly"[^>]*>[^<]*(<[^>]+>)*16\.6%/)
      expect(html.match(/excludes WMON\/USDC, 56% of capital \(no rate yet\)/g)?.length).toBe(2)
    })
    test('plan pools before anything is placed keep their own note and never claim an exclusion', () => {
      const { html } = render(<Indicators f={{ ...rowan, positions: [] }} apy={at12} price={null} />)
      expect(html).toContain('plan pools, nothing placed yet')
      expect(html).not.toContain('excludes')
    })
    test('labels: duplicates collapse, the fee tier appears only on a clash, the chain only when the pair exists on two chains', () => {
      expect(unratedLabels(['pool:WMON/USDC/3000', 'pool:WMON/USDC/3000'])).toEqual(['WMON/USDC'])
      expect(unratedLabels(['pool:WETH/USDC/500', 'pool:WETH/USDC/3000'])).toEqual(['WETH/USDC 0.05%', 'WETH/USDC 0.3%'])
      expect(unratedLabels(['pool:WETH/USDC/500', 'pool:USDC/USDT/100'])).toEqual(['WETH/USDC', 'USDC/USDT'])
      expect(unratedLabels(['vault:gtUSDCp'])).toEqual(['gtUSDCp'])
    })
    test('a pool key names one chain: no registry name repeats across chains, so byPool never rates one chain with another\'s pool', () => {
      const names = registries.flatMap((r) => r.entries.map((e) => e.name).filter((n) => /^(pool|vault):/.test(n)))
      expect(new Set(names).size).toBe(names.length)
    })
  })
  test('on Home: a ledger day more than 6 h old is not shown; the positions open now stand in', () => {
    const old = { asOf: new Date(Date.now() - 7 * 60 * 60_000).toISOString(), day: [{ pool: 'pool:USDC/USDT/100', usdSeconds: 1 }], month: [] }
    const { html } = render(<Indicators f={rowan} apy={at12} price={null} worked={old} />)
    expect(html).toMatch(/data-testid="rate-current"[^>]*>[^<]*(<[^>]+>)*12/)
  })
  test('on Home: 12% under "APY · 24h avg" with most of the money idle', () => {
    const { html } = render(<Indicators f={rowan} apy={at12} price={null} />)
    expect(html).toMatch(/data-testid="rate-current"[^>]*>[^<]*(<[^>]+>)*12/)
  })
})

// otto/mamoru#198: the current rate is the whole balance's last 24 h: paused positions and idle money at 0%.
describe('current rate', () => {
  test('over the whole balance: paused and idle count at 0%', () => {
    const r = currentRate(positionRates(placed, apy), apy, split(placed, null))
    // (50.12 * 3.0 + 39.80 * 7.3) / (50.12 + 39.80 + 9.97 + 0.11) = 4.41
    expect(r.pct).toBeCloseTo(4.41, 2)
    expect(r.gap).toBeNull()
    expect([r.covered, r.of]).toEqual([2, 2])
  })
  test('10 USDC earning 3% beside 90 paused is 0.3% for the account, never 3%', () => {
    const big = { ...placed, positions: [pos('1', 'pool:USDC/USDT/100', '10000000'), pos('2', 'pool:WETH/USDC/3000', '90000000', false)] }
    expect(currentRate(positionRates(big, apy), apy).pct).toBe(0.3)
  })
  test('idle money counts at 0% too', () => {
    const idle = { ...placed, positions: [pos('1', 'pool:USDC/USDT/100', '10000000')], usdc: '90000000', idle: [{ token: 'USDC', amount: '90000000', decimals: 6, valueUsdc: '90000000' }] }
    expect(currentRate(positionRates(idle, apy), apy, split(idle, null)).pct).toBe(0.3)
  })
  test('everything paused earns 0%, said as a figure', () => {
    const paused = { ...placed, positions: [pos('1', 'pool:USDC/USDT/100', '1000000', false)] }
    expect(currentRate(positionRates(paused, apy), apy)).toMatchObject({ pct: 0, gap: null })
  })
  test('n/a with a reason: loading, nothing placed, no data', () => {
    expect(currentRate([], undefined).gap).toBe('loading')
    expect(currentRate([], apy).gap).toBe('no-positions')
    const noData = { ...apy, byPool: [] }
    expect(currentRate(positionRates(placed, noData), noData)).toMatchObject({ pct: null, gap: 'no-data' })
  })
  test('a position earning at an unknown rate makes the account rate n/a, never dropped from the base', () => {
    const mixed = { ...placed, positions: [pos('1', 'pool:USDC/USDT/100', '10000000'), pos('2', 'pool:WETH/USDC/500', '90000000')] }
    expect(currentRate(positionRates(mixed, apy), apy)).toMatchObject({ pct: null, gap: 'no-data', covered: 1, of: 2 })
  })
  test('a Base + Monad account gets a 24h figure once the Monad pool is rated (otto/mamoru#349)', () => {
    const monad = { ...pos('9', 'pool:WMON/USDC/3000', '50000000'), chainId: 143 } as FundingView['positions'][number]
    const f: FundingView = { ...placed, positions: [placed.positions[0]!, monad] }
    expect(currentRate(positionRates(f, apy), apy)).toMatchObject({ pct: null, gap: 'no-data' })
    const rated: ApyView = { ...apy, byPool: [...apy.byPool!, { pool: 'pool:WMON/USDC/3000', weight: 0, currentPct: 10, monthlyPct: 20 }] }
    expect(currentRate(positionRates(f, rated), rated)).toMatchObject({ pct: 6.5, gap: null, covered: 2 })
  })
  test('a cbBTC position with no price is not weighted on a guess', () => {
    const old = { ...placed, positions: [{ tokenId: '1', pool: 'pool:USDC/cbBTC/500', liquidity: '1', inRange: true, amountUsdc: '1000000', amountCbbtc: '1000' }] }
    expect(currentRate(positionRates(old, apy, null), apy)).toMatchObject({ pct: null, gap: 'no-value' })
    expect(currentRate(positionRates(old, apy, 100_000_000_000n), apy).pct).toBe(7.3)
  })
  test('an unpriced idle token makes it n/a: the base would be short', () => {
    const s = { ...split(placed, null), idleTokens: [{ token: 'cbBTC', amount: 1000n, decimals: 8, valueUsdc: 0n, unpriced: true }] }
    expect(currentRate(positionRates(placed, apy), apy, s)).toMatchObject({ pct: null, gap: 'no-value' })
  })
})

// otto/mamoru#193 review (P2 1): a view without valueUsdc never values a USDT or WETH leg at 0.
describe('positions without valueUsdc', () => {
  const noValue = (tokenId: string, pool: string, amounts?: NonNullable<FundingView['positions'][number]['amounts']>, inRange = true): FundingView['positions'][number] => ({ tokenId, pool, liquidity: '1', inRange, amountUsdc: '1000000', amountCbbtc: '0', ...(amounts ? { amounts } : {}) })
  const usdt = noValue('2', 'pool:USDC/USDT/100', [{ token: 'USDC', amount: '1000000', decimals: 6 }, { token: 'USDT', amount: '1000000', decimals: 6 }])
  const weth = noValue('3', 'pool:WETH/USDC/3000')
  test('each leg with its own value counts; a leg nothing prices leaves the value unknown', () => {
    expect(valueOf(noValue('1', 'pool:USDC/USDT/100', [{ token: 'USDC', amount: '1000000', decimals: 6, valueUsdc: '1000000' }, { token: 'USDT', amount: '1000000', decimals: 6, valueUsdc: '999000' }]), null)).toEqual({ value: 1_999_000n, unpriced: [] })
    expect(valueOf(usdt, null)).toEqual({ value: null, unpriced: ['USDT'] })
    // An older view without amounts: the WETH leg's amount is not even known.
    expect(valueOf(weth, null)).toEqual({ value: null, unpriced: ['WETH'] })
    // A leg holding nothing needs no price.
    expect(valueOf(noValue('4', 'pool:USDC/USDT/100', [{ token: 'USDC', amount: '1000000', decimals: 6 }, { token: 'USDT', amount: '0', decimals: 6 }]), null)).toEqual({ value: 1_000_000n, unpriced: [] })
  })
  test('an unvalued position makes value, share and both account rates n/a, even with the rest valued', () => {
    const f = { ...placed, positions: [pos('1', 'pool:USDC/cbBTC/500', '5000000'), usdt] }
    const rows = positionRates(f, apy)
    expect(rows.map((r) => r.valueUsdc)).toEqual([5_000_000n, null])
    expect(rows.map((r) => r.sharePct)).toEqual([null, null])
    // Round 2: the unvalued one may hold most of the capital, so no rate that leaves it out.
    expect(currentRate(rows, apy)).toMatchObject({ pct: null, gap: 'no-value', of: 2 })
    expect(monthlyRate(rows, apy)).toMatchObject({ pct: null, gap: 'no-value', of: 2 })
    const { text } = render(<Working f={f} s={split(f, null)} apy={apy} />)
    expect(text).toContain('n/a: no USDC price for USDT in this view yet, so its value, its share and the account rates show n/a.')
    expect(text).toContain('Share n/a')
  })
  test('a paused unvalued position makes both account rates n/a', () => {
    const rows = positionRates({ ...placed, positions: [pos('1', 'pool:USDC/USDT/100', '1000000'), noValue('2', 'pool:WETH/USDC/3000', undefined, false)] }, apy)
    // A paused unvalued position is in the base now (#198): no current rate without its value either.
    expect(currentRate(rows, apy)).toMatchObject({ pct: null, gap: 'no-value' })
    expect(monthlyRate(rows, apy)).toMatchObject({ pct: null, gap: 'no-value' })
  })
  test('nothing valued: n/a for the account rates, with the reason', () => {
    const rows = positionRates({ ...placed, positions: [weth] }, apy)
    expect(currentRate(rows, apy)).toMatchObject({ pct: null, gap: 'no-value', covered: 0, of: 1 })
    expect(monthlyRate(rows, apy)).toMatchObject({ pct: null, gap: 'no-value' })
  })
  test('the compact (mobile) APR carries its label for screen readers, not aria-hidden', () => {
    const { html } = render(<Working f={placed} s={split(placed, null)} apy={apy} />)
    const compact = html.match(/<span class="wc-apr-m[^"]*"[^>]*>.*?<\/span>/)?.[0] ?? ''
    expect(html).not.toMatch(/class="wc-apr-m[^"]*"[^>]*aria-hidden/)
    expect(compact).toContain('<span class="sr-only">APR · 30d </span>')
  })
})

// otto/mamoru#380: Working capital columns Position, Amount, Share, APR 30d, Earned; no Current rate.
describe('working capital: APR 30d and Earned', () => {
  const view = (pools: { pool: string; earnedUsd: number; aprPct: number | null }[]) => pools
  test('the columns, with no Current rate or Monthly rate', () => {
    const { text } = render(<Working f={placed} s={split(placed, null)} apy={apy} pools={view([])} />)
    expect(text).toContain('Position Amount · 30D · 24H Share 30D · 24H Earned')
    expect(text).not.toContain('Current rate')
    expect(text).not.toContain('Monthly rate')
  })
  test("first 30 days (#481): a pool that earned but has no APR of its own yet shows the pool's 30-day rate; later, n/a", () => {
    const young = render(<Working f={placed} s={split(placed, null)} apy={apy} firstDays pools={view([{ pool: 'pool:USDC/USDT/100', earnedUsd: 1.23, aprPct: null }])} />)
    expect(young.html).toMatch(/data-testid="position-apr"[^>]*><span class="sr-only">APR · 30d <\/span>4\.5%/)
    const old = render(<Working f={placed} s={split(placed, null)} apy={apy} pools={view([{ pool: 'pool:USDC/USDT/100', earnedUsd: 1.23, aprPct: null }])} />)
    expect(old.html).toMatch(/data-testid="position-apr"[^>]*><span class="sr-only">APR · 30d <\/span>n\/a/)
  })
  test('a pool with earnings shows its APR and earned; none measured says n/a and why; not loaded shows n/a only', () => {
    const got = render(<Working f={placed} s={split(placed, null)} apy={apy} pools={view([{ pool: 'pool:USDC/USDT/100', earnedUsd: 1.23, aprPct: 4.5 }])} />)
    expect(got.html).toMatch(/data-testid="position-apr"[^>]*><span class="sr-only">APR · 30d <\/span>4\.5%/)
    expect(got.html).toContain('+1.23')
    const none = render(<Working f={placed} s={split(placed, null)} apy={apy} pools={view([])} />)
    expect(none.text).toContain('Not measured yet on this network.')
    expect(none.text).toContain('n/a')
    const loading = render(<Working f={placed} s={split(placed, null)} apy={apy} />)
    expect(loading.text).not.toContain('Not measured yet on this network.')
  })
  test('savings sit next to the Stable vault amount, small and green, and never in a share', () => {
    const vaultPos = { ...pos('9', 'pool:USDC/USDT/100', '50000000'), vault: { name: 'vault:gtUSDCp', label: 'Gauntlet USDC Prime', shares: '1' } } as unknown as FundingView['positions'][number]
    const f = { ...placed, positions: [vaultPos] } as FundingView
    const { html } = render(<Working f={f} s={split(f, null)} apy={apy} pools={[]} savingsUsd={2.5} />)
    expect(html).toContain('data-testid="position-savings"')
    expect(html).toContain('+2.50')
    // otto/mamoru#469 (v23): a pill under the amount, where pools show their second token.
    expect(html).toMatch(/class="wc-savings"[^>]*><span class="fig">\+2\.50<\/span><span class="wc-savings-unit"> USDC<\/span> <i>savings<\/i>/)
    const none = render(<Working f={f} s={split(f, null)} apy={apy} pools={[]} savingsUsd={0} />)
    expect(none.html).not.toContain('position-savings')
  })
})

describe('monthly rate', () => {
  test('every position, paused ones included, weighted by USDC value', () => {
    // (50.12 * 4.5 + 39.80 * 18.9 + 9.97 * 55.1) / 99.89 = 15.3
    expect(monthlyRate(positionRates(placed, apy), apy).pct).toBeCloseTo(15.3, 1)
  })
  test('before any position: the plan pools figure, marked as such', () => {
    expect(monthlyRate([], apy)).toMatchObject({ pct: 5.9, plan: true, gap: null })
  })
  test('the source is the name after the last dot', () => {
    expect(sourceName(apy.monthlySource)).toBe('DefiLlama')
    expect(sourceName(apy.currentSource)).toBe('GeckoTerminal/DefiLlama')
    expect(sourceName(undefined)).toBeNull()
  })
})

// otto/mamoru#193 review (P2 2): a view without the operator's idle list keeps its cbBTC visible.
describe('idle breakdown without the operator list', () => {
  const old: FundingView = { ...placed, idle: undefined, usdc: '2000000', cbbtc: '5000', positions: [] }
  test('USDC and cbBTC rebuilt from the view, cbBTC valued at the pool price', () => {
    const s = split(old, 100_000_000_000n)
    expect(s.idleTokens.map((t) => [t.token, String(t.amount), String(t.valueUsdc)])).toEqual([
      ['USDC', '2000000', '2000000'],
      ['cbBTC', '5000', '5000000'],
    ])
    // otto/mamoru#486: one note, the cbBTC counted in its USDC value.
    expect(render(<IdleNote s={s} />).text).toContain('Idle 7.00 USDC waits for the next move.')
  })
  test('cbBTC with no price stays listed, its value n/a; the idle line counts USDC only (the frame names cbBTC, tabs.test)', () => {
    const s = split(old, null)
    expect(s.idleTokens.map((t) => [t.token, t.unpriced ?? false])).toEqual([
      ['USDC', false],
      ['cbBTC', true],
    ])
    // otto/mamoru#510: two lines at most; what is not priced yet is a notice in the tabs' frame, on every tab.
    const { text } = render(<IdleNote s={s} />)
    expect(text).toContain('Idle 2.00 USDC waits for the next move.')
  })
  test('only unpriced cbBTC idle: listed, never "nothing idle"', () => {
    const only = { ...old, usdc: '0' }
    const s = split(only, null)
    expect(s.idle).toBe(0n)
    expect(idleReason(only, s)).toBe('waiting to be placed')
    expect(render(<IdleNote s={s} />).html).toContain('data-testid="idle-note"')
  })
  test('compact rows keep the token line in the markup', () => {
    const { html } = render(<Working f={placed} s={split(placed, null)} apy={apy} />)
    expect(html).toContain('class="wc-legs"')
  })
  test('otto/mamoru#350: no row says In range or draws a range gauge, even with the ticks', () => {
    const ranged = { ...placed, positions: placed.positions.map((p) => ({ ...p, range: { lower: -100, upper: 100, tick: 0 } })) }
    const { html } = render(<Working f={ranged} s={split(ranged, null)} apy={apy} />)
    expect(html).not.toContain('class="gauge')
    expect(html).not.toContain('In range')
  })
  test('a single non-USDC idle token is named on the line', () => {
    const only = { ...old, usdc: '0' }
    expect(render(<IdleNote s={split(only, 100_000_000_000n)} />).text).toContain('Idle 5.00 USDC waits for the next move.')
  })
})

describe('idle and working split', () => {
  test('working is every position, paused included; idle is what sits outside', () => {
    const s = split(placed, null)
    expect(s.working).toBe(99_890_000n)
    expect(s.idle).toBe(110_000n)
    expect(s.total).toBe(100_000_000n)
    expect(idleReason(placed, s)).toBe('waiting to be placed')
  })
  test('the reason follows the engine', () => {
    const placing = { ...placed, engine: { placing: true, nextReviewAt: null } }
    expect(idleReason(placing, split(placing, null))).toBe('being placed')
    // otto/mamoru#472: a vault deposit in flight names the vault, never a pool.
    const lending = { ...placed, progress: { step: 'opening' as const, pool: 'vault:gtUSDCp', since: '2026-12-01T10:00:00.000Z' } }
    expect(idleReason(lending, split(lending, null))).toBe('going into the Morpho vault')
    const stopped = { ...placed, active: false }
    expect(idleReason(stopped, split(stopped, null))).toBe('Mamoru is stopped')
    const dust = { ...placed, usdc: '300', idle: [{ token: 'USDC', amount: '300', decimals: 6, valueUsdc: '300' }] }
    expect(idleReason(dust, split(dust, null))).toBe('nothing idle')
  })
  // otto/mamoru#194 (Rowan 21-oct): «Being placed 0.01» while the engine was mid-entry.
  test('under the smallest entry, what is outside is left over, not being placed', () => {
    const crumbs = { ...placed, usdc: '10000', idle: [{ token: 'USDC', amount: '10000', decimals: 6, valueUsdc: '10000' }], engine: { placing: true, nextReviewAt: null } }
    expect(idleReason(crumbs, split(crumbs, null))).toBe('left over, under the 0.10 USDC minimum')
    const idle = { ...crumbs, engine: { placing: false, nextReviewAt: null } }
    expect(idleReason(idle, split(idle, null))).toBe('left over, under the 0.10 USDC minimum')
  })
})

// otto/mamoru#380: vs idle USDC is the headline next to the total value; not known says n/a, never a guess.
const vsIdle = (over: Partial<VsIdleView> = {}): VsIdleView => ({
  asOf: '2026-11-19T10:00:00.000Z',
  totalUsd: 985.31,
  netDeposited: { usd: 974.76, status: 'complete', since: '2026-10-21' },
  since: '2026-10-21',
  breakdown: { feesUsd: 6.62, priceMoveUsd: 5.1, costsUsd: -0.62, mamoruFeeUsd: -0.55, netUsd: 10.55 },
  pendingUsd: 0,
  savingsUsd: 0,
  pools: [],
  apr: { pct: 33.9, reason: null },
  status: 'complete',
  notCounted: [],
  series: [],
  ...over,
})
describe('vs idle USDC with the value', () => {
  const s = split(fixtureFunding, null)
  const noop = { onAdd: () => {}, onWithdraw: () => {} }
  // Rows of each day, in cents, that add up: net = yield + price + network + fee.
  const series = [
    { day: '2026-11-17', netUsd: 1, yieldUsd: 2, costsUsd: -0.1, feeUsd: 0 },
    { day: '2026-11-18', netUsd: 4.5, yieldUsd: 5, costsUsd: -0.3, feeUsd: -0.2 },
    { day: '2026-11-19', netUsd: 10.55, yieldUsd: 6.62, costsUsd: -0.62, feeUsd: -0.55 },
  ]
  test('Total value, the deposited line, the pill with its since, and the two APRs', () => {
    const { text } = render(<Balance s={s} vsIdle={vsIdle({ series, since: '2026-11-17', valueUsd: 985.31, apr24h: { pct: 17.2, reason: null } })} {...noop} />)
    expect(text).toContain('Total value Hide 985.31 USDC deposited 974.76')
    expect(text).toContain('vs. idle USDC +10.55 USDC since 17 Nov')
    expect(text).toContain('33.9% APR · 30-DAY AVG')
    expect(text).toContain('17.2% APR · LAST 24H')
    expect(text).not.toContain('after')
    expect(text).not.toContain('Total earned')
  })
  test('actions: ADD CAPITAL and WITHDRAW; REPORT stays hidden until the report ships', () => {
    const { html, text } = render(<Balance s={s} vsIdle={vsIdle({ series })} {...noop} />)
    expect(text).toContain('Add capital Withdraw Total value')
    expect(text).not.toContain('Report')
    expect(html).not.toContain('report-button')
  })
  test('a loss: red pill, ▼ and a real minus', () => {
    const down = series.map((p, i) => (i === 2 ? { ...p, netUsd: -4.35 } : p))
    const { text, html } = render(<Balance s={s} vsIdle={vsIdle({ series: down, breakdown: { feesUsd: 6.62, priceMoveUsd: -9.8, costsUsd: -0.62, mamoruFeeUsd: -0.55, netUsd: -4.35 } })} {...noop} />)
    expect(text).toContain('−4.35 USDC')
    expect(html).toContain('tr-pill down')
  })
  test('a baseline that is not complete (#481): only the net is n/a; deposited says n/a; the chart is Total value by day', () => {
    const values = [
      { day: '2026-11-17', usd: 980.1 },
      { day: '2026-11-18', usd: 983.4 },
      { day: '2026-11-19', usd: 985.31 },
    ]
    const part = render(<Balance s={s} vsIdle={vsIdle({ netDeposited: { usd: 974.76, status: 'partial', since: '2026-10-21' }, breakdown: { feesUsd: 6.62, priceMoveUsd: null, costsUsd: -0.62, mamoruFeeUsd: -0.55, netUsd: null }, series: [], valueUsd: 985.31, values })} {...noop} />)
    expect(part.text).toContain('Total value Hide 985.31 USDC deposited n/a')
    expect(part.text).not.toContain('974.76')
    expect(part.text).toContain('vs. idle USDC n/a')
    expect(part.text).toContain('33.9%')
    expect(part.text).not.toContain('since')
    expect(part.html).not.toContain('net-chart')
    expect(part.html).toContain('value-chart')
    expect(part.text).toContain('17 NOV 18 NOV 19 NOV')
  })
  test('a complete baseline never falls back to the Total value chart', () => {
    const values = [{ day: '2026-11-18', usd: 983.4 }, { day: '2026-11-19', usd: 985.31 }]
    const one = render(<Balance s={s} vsIdle={vsIdle({ series: series.slice(-1), values })} {...noop} />)
    expect(one.html).not.toContain('value-chart')
  })
  test('valueRows: the period is the last n days plus the day before; one point is no chart', () => {
    const values = Array.from({ length: 40 }, (_, i) => ({ day: `d${i}`, usd: i }))
    expect(valueRows({ values }, 'ALL')!.length).toBe(40)
    expect(valueRows({ values }, '1W')!.map((r) => r.day)).toEqual(['d32', 'd33', 'd34', 'd35', 'd36', 'd37', 'd38', 'd39'])
    expect(valueRows({ values }, '1M')!.length).toBe(31)
    expect(valueRows({ values: values.slice(0, 1) }, 'ALL')).toBeNull()
    expect(valueRows({}, 'ALL')).toBeNull()
  })
  test('no figure at all (no flow known; loading, failed): n/a, deposited n/a only once read, the live total', () => {
    const none = render(<Balance s={s} vsIdle={vsIdle({ breakdown: null, netDeposited: { usd: 0, status: 'none' } })} {...noop} />)
    expect(none.text).toContain('vs. idle USDC n/a')
    expect(none.text).toContain('deposited n/a')
    const unloaded = render(<Balance s={s} {...noop} />)
    expect(unloaded.text).not.toContain('deposited')
    expect(unloaded.text).toContain('vs. idle USDC n/a')
    expect(unloaded.text).toContain('20.00 USDC')
  })
  test("APR: the account's own once it has 30 days, the Mamoru average before, n/a when nothing is known; 24 h n/a without a figure", () => {
    expect(render(<Balance s={s} vsIdle={vsIdle({ apr: { pct: null, reason: 'first-30-days' } })} mamoruAprPct={5.9} {...noop} />).text).toContain('5.9%')
    expect(render(<Balance s={s} vsIdle={vsIdle({ apr: { pct: null, reason: 'not-measured' } })} mamoruAprPct={5.9} {...noop} />).text).not.toContain('5.9%')
    expect(render(<Balance s={s} vsIdle={vsIdle()} {...noop} />).text).toContain('n/a APR · LAST 24H')
  })
  test('the section is named by "Total value" alone', () => {
    const { html } = render(<Balance s={s} vsIdle={vsIdle()} {...noop} />)
    expect(html).toContain('id="total-title">Total value</span>')
  })
})

// otto/mamoru#468: 1W / 1M / ALL: the breakdown rows add up exactly to the pill, and the pill is the chart's end.
describe('periodView', () => {
  const f = vsIdleFixture()
  test.each(PERIODS.map((p) => [p]))('%s: rows add up to the pill, to the cent; Network and Mamoru fee are rows of their own', (period) => {
    const p = periodView(f, period as Period)!
    expect(p.yield + p.price + p.network + p.fee).toBe(p.net)
    const { text, html } = render(<BreakdownCard p={p} deposited={1020} />)
    expect(text).toContain(`vs. idle USDC ${signed(p.net / 100)}`)
    expect(text).toContain(`Network ${signed(p.network / 100)} Mamoru fee ${signed(p.fee / 100)}`)
    expect(text).not.toContain('Costs')
    expect(html).toMatch(/data-testid="bd-network"><td>Network<\/td><td class="v a">/)
    expect(html).toMatch(/data-testid="bd-fee"><td>Mamoru fee<\/td><td class="v a">/)
  })
  test('ALL is the whole breakdown: the API rows, from the first day', () => {
    const p = periodView(f, 'ALL')!
    expect(p).toMatchObject({ since: f.since, yield: 3160, network: -84, fee: -316, net: 1916, price: -844 })
    const { text } = render(<BreakdownCard p={p} deposited={1020} />)
    expect(text).toContain('Yield +31.60 Price movement −8.44 Network −0.84 Mamoru fee −3.16 vs. idle USDC +19.16')
    expect(text).toContain('Compared with keeping 1,020.00 USDC idle.')
    expect(text).toContain(`Breakdown · since ${new Date(`${f.since}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`)
  })
  test('1W starts at the point before the last 7 days', () => {
    const p = periodView(f, '1W')!
    expect(p.since).toBe(f.series[f.series.length - 8]!.day)
  })
  test('an account younger than the period shows all of it; no series is null', () => {
    const young = { since: '2026-11-18', series: f.series.slice(-3) }
    expect(periodView(young, '1M')!.since).toBe('2026-11-18')
    expect(periodView(young, '1M')!.net).toBe(periodView(young, 'ALL')!.net)
    expect(periodView({ since: null, series: [] }, 'ALL')).toBeNull()
  })
})

// otto/mamoru#486: the chart is Total value by day against net deposited by day, a step on each flow.
describe('Total value vs. deposited chart', () => {
  const f = vsIdleFixture()
  test('the line ends on the Total value shown; deposited is value − net that day and steps on each flow', () => {
    const rows = chartRows(f, 'ALL')!
    expect(rows).toHaveLength(f.series.length)
    expect(rows.at(-1)!.usd).toBe(f.valueUsd)
    expect(rows.at(-1)!.dep).toBe(f.netDeposited.usd)
    expect([...new Set(rows.map((r) => r.dep))]).toEqual([920, 1070, 1020])
    for (const [i, r] of rows.entries()) expect(Math.round((r.usd - r.dep!) * 100)).toBe(Math.round(f.series[i]!.netUsd * 100))
  })
  test('1W is the last 7 days plus the day before; 1M the last 30 plus one', () => {
    expect(chartRows(f, '1W')!.map((r) => r.day)).toEqual(f.series.slice(-8).map((p) => p.day))
    expect(chartRows(f, '1M')!).toHaveLength(31)
  })
  test('net deposited partial (Ot, 2 Dec): the value line alone, no deposited', () => {
    const rows = chartRows({ ...f, netDeposited: { ...f.netDeposited, status: 'partial' }, series: [] }, 'ALL')!
    expect(rows).toHaveLength(f.values.length)
    expect(rows.every((r) => r.dep === undefined)).toBe(true)
  })
  test('days the series does not reach are left out; one day is no chart', () => {
    const rows = chartRows({ ...f, series: f.series.slice(-5) }, 'ALL')!
    expect(rows.map((r) => r.day)).toEqual(f.series.slice(-5).map((p) => p.day))
    expect(chartRows({ ...f, series: f.series.slice(-1) }, 'ALL')).toBeNull()
  })
  test('scale: 1W is the week of values alone; 1M and ALL take deposited in', () => {
    const week = chartRows(f, '1W')!
    const w = chartScale(week, '1W')
    expect(w.lo).toBeGreaterThan(1020)
    const all = chartScale(chartRows(f, 'ALL')!, 'ALL')
    expect(all.lo).toBeLessThan(920)
    expect(all.hi).toBeGreaterThan(1070)
  })
  test('four dates on the axis, fewer with fewer days', () => {
    expect(axisDays(8)).toEqual([0, 2, 5, 7])
    expect(axisDays(43)).toEqual([0, 14, 28, 42])
    expect(axisDays(2)).toEqual([0, 1])
  })
  test('the chart renders its card and four dates, the deposited chart when complete', () => {
    const s = split(fixtureFunding, null)
    const { html, text } = render(<Balance s={s} vsIdle={f} onAdd={() => {}} onWithdraw={() => {}} />)
    expect(html).toContain('tr-plate')
    expect(html).toContain('net-chart')
    const ax = axisDays(f.series.length).map((i) => new Date(`${f.series[i]!.day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).toUpperCase())
    expect(text).toContain(ax.join(' '))
  })
})

// otto/mamoru#486 (12): tap the total to mask the money figures.
describe('masked amounts', () => {
  test('digits become the mock glyphs; signs, separators and the point stay', () => {
    expect(maskDigits('1,000.00')).toBe('*,"$%.)?')
    expect(maskDigits('−21.58')).toMatch(/^−[^0-9]{2}\.[^0-9]{2}$/)
  })
  test('hidden: Total value, deposited, the pill and the breakdown are masked; APRs and labels are not', () => {
    const s = split(fixtureFunding, null)
    const f = vsIdleFixture()
    setAmountsHidden(true)
    try {
      const { text, html } = render(<Balance s={s} vsIdle={f} onAdd={() => {}} onWithdraw={() => {}} />)
      expect(text).not.toContain(signed(f.valueUsd).slice(1))
      expect(text).not.toContain('1,020.00')
      expect(text).toContain('14.8%')
      expect(html).toContain('aria-pressed="true"')
      const p = periodView(f, 'ALL')!
      const card = render(<BreakdownCard p={p} deposited={1020} />).text
      // otto/mamoru#517 (v26e): masked, a figure keeps its width as zeros; any other digit would be a leak.
      expect(card).not.toMatch(/(?=[\d,.]*[1-9])\d[\d,]*\.\d+/)
      expect(card).toContain('Network')
    } finally {
      setAmountsHidden(false)
    }
    expect(render(<Balance s={s} vsIdle={f} onAdd={() => {}} onWithdraw={() => {}} />).text).toContain('deposited 1,020.00')
  })
})

// otto/mamoru#198: the current rate is the account's, so its label is one line with no scope words.
describe('rate labels', () => {
  test('"APY · 24h avg" and "APY · 30-day avg", one line each', () => {
    const { text } = render(<Indicators f={placed} apy={apy} price={null} />)
    expect(text).toContain('Current rate APY · 24h avg')
    expect(text).toContain('Monthly rate APY · 30-day avg')
    expect(text).not.toContain('earning now')
  })
})

// otto/mamoru#208: with no live read (the operator unreachable, incident #205), the last snapshot stands in, marked as past.
describe('past reading when the live balance cannot be read', () => {
  const past = { totalUsd: '6001234', readAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() }
  test('no live read: the last reading, how old it is, and Withdraw stays off', () => {
    const { text, html } = render(<Balance s={null} past={past} onAdd={() => {}} onWithdraw={() => {}} />)
    expect(text).toContain('6.00 USDC')
    expect(text).toContain('Last reading 3 h ago')
    expect(html).toContain('tr-tv past')
    expect(html).toMatch(/data-testid="withdraw-button"[^>]*disabled/)
    // The add dialog needs the live read, so Add is off too while only a past reading shows.
    expect(html).toMatch(/<button type="button" class="tr-btn dark" disabled/)
  })
  test('the rates say there is no live read instead of loading forever', () => {
    const { text } = render(<Indicators f={undefined} apy={undefined} price={null} noRead />)
    expect(text).toContain('no live read')
    expect(text).not.toContain('loading')
  })
  test('no past given: the live balance, no past marking', () => {
    const s = split(fixtureFunding, null)
    const { text, html } = render(<Balance s={s} onAdd={() => {}} onWithdraw={() => {}} />)
    expect(text).not.toContain('Last reading')
    expect(html).not.toContain('tr-tv past')
  })
})

describe('agoText', () => {
  const now = Date.parse('2026-10-26T10:00:00.000Z')
  test('minutes, hours under two days, then days', () => {
    expect(agoText('2026-10-26T09:55:00.000Z', now)).toBe('5 min')
    expect(agoText('2026-10-26T07:00:00.000Z', now)).toBe('3 h')
    expect(agoText('2026-10-24T01:30:00.000Z', now)).toBe('2 days')
    expect(agoText('2026-10-26T10:05:00.000Z', now)).toBe('under a minute')
    expect(agoText('2026-10-26T09:59:30.000Z', now)).toBe('under a minute')
  })
})
