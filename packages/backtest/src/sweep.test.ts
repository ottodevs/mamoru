import { describe, expect, test } from 'bun:test'
import { conservadorLabGuardsV1, conservadorLiveV2, conservadorLiveV8, conservadorLiveV9, ENGINE_SETTINGS_TEMPLATES, v7EnginePolicy, withEngineSettings, type PolicyVersion } from '@mamoru/policy'
import { syntheticDataset } from './fixtures.ts'
import { marketOfDataset, moveOf } from './market.ts'
import { runBacktest } from './run.ts'
import { aggregate, applyOverrides, cellMetrics, markdown, overridesFromAssignments, policyOf, rankByNetYield, sortCells, worstDayBps, type Aggregate, type Cell, type CellMetrics } from './sweep.ts'
import { readVaultPrices, vaultPriceGap } from './vaults.ts'
import { blockAt, blockTime, LAB_WINDOWS, windowBlocks } from './windows.ts'

const H = 3600
const SLOW = 60_000

describe('worst day', () => {
  test('the largest fall from a high of the previous 24 hours', () => {
    // 100 -> 120 -> 90 inside one day: 25% from the high, not 10% from the start.
    expect(worstDayBps([0, H, 2 * H], [100n, 120n, 90n])).toBe(2500)
  })
  test('a high older than 24 hours does not count', () => {
    expect(worstDayBps([0, 25 * H, 26 * H], [200n, 100n, 95n])).toBe(500)
  })
  test('a high exactly 24 hours old still counts', () => {
    expect(worstDayBps([0, 24 * H], [200n, 100n])).toBe(5000)
  })
  test('a rising series has no worst day', () => {
    expect(worstDayBps([0, H, 2 * H], [1n, 2n, 3n])).toBe(0)
  })
  test('matches the quadratic definition on a noisy series', () => {
    const time: number[] = []
    const value: bigint[] = []
    let v = 1_000_000n
    for (let i = 0; i < 600; i++) {
      v += BigInt(((i * 7919) % 2001) - 1000) * 50n
      time.push(i * 600)
      value.push(v)
    }
    let worst = 0
    for (let i = 0; i < value.length; i++)
      for (let k = 0; k < i; k++) if (time[i]! - time[k]! <= 86_400 && value[k]! > value[i]!) worst = Math.max(worst, Number(((value[k]! - value[i]!) * 1_000_000n) / value[k]!) / 100)
    expect(worstDayBps(time, value)).toBe(worst)
  })
})

describe('market summary', () => {
  test('move, drawdown, worst day and volatility of a log-price path', () => {
    const lp = [0, Math.log(1.1), Math.log(0.88), Math.log(0.99)]
    const m = moveOf([0, H, 2 * H, 3 * H], lp)
    expect(m.move).toBeCloseTo(-0.01, 10)
    expect(m.maxDrawdown).toBeCloseTo(0.2, 10)
    expect(m.worstDay).toBeCloseTo(-0.2, 10)
    expect(m.vol).toBeGreaterThan(0)
  })
  test('a constant price has zero volatility and no drawdown', () => {
    const m = moveOf([0, 1, 2], [1, 1, 1])
    expect(m).toEqual({ move: 0, maxDrawdown: 0, worstDay: 0, vol: 0 })
  })
  test('the tick direction follows which token is priced', () => {
    // cbBTC is token1 of USDC/cbBTC: its tick falling means cbBTC rising. WETH is token0 of WETH/USDC.
    const ds = syntheticDataset({ samples: 3, tick: (k, i) => (k === 0 ? 0 : k === 1 ? -1000 * i : 1000 * i) })
    const m = marketOfDataset(ds)
    expect(m.btc!.move).toBeCloseTo(1.0001 ** 2000 - 1, 8)
    expect(m.eth!.move).toBeCloseTo(1.0001 ** 2000 - 1, 8)
    expect(m.usdtMaxOffPegBps!).toBeCloseTo((1 - 1.0001 ** -9) * 10_000, 6)
  })
})

describe('overrides', () => {
  test('nested parameters merge, the rest of the policy is kept', () => {
    const p = applyOverrides(conservadorLiveV2, { range: { cooldownSeconds: 3600 } })
    expect(p.range.cooldownSeconds).toBe(3600)
    expect(p.range.widthTicks).toBe(conservadorLiveV2.range.widthTicks)
    expect(p.range.widthTicksByPool).toEqual(conservadorLiveV2.range.widthTicksByPool)
    expect(p.buckets).toBe(conservadorLiveV2.buckets)
  })
  test('a typo is refused, not run as the baseline under a new name', () => {
    expect(() => applyOverrides(conservadorLiveV2, { range: { cooldownSecond: 3600 } })).toThrow('range.cooldownSecond')
  })
  test('lab guard thresholds can be changed per bucket and new buckets added', () => {
    const p = applyOverrides(conservadorLabGuardsV1, { guards: { byBucket: { risk: { fallFreeze: { fallBps: 500 } }, stables: { fallFreeze: { fallBps: 1, volBps: 1 } } } } })
    expect(p.guards!.byBucket.risk!.fallFreeze).toEqual({ fallBps: 500, volBps: 10_000 })
    expect(p.guards!.byBucket.stables!.fallFreeze).toEqual({ fallBps: 1, volBps: 1 })
    expect(p.guards!.byBucket['btc-usdc']).toEqual(conservadorLabGuardsV1.guards!.byBucket['btc-usdc'])
  })
  test('typos under guards are refused too', () => {
    expect(() => applyOverrides(conservadorLabGuardsV1, { guards: { byBuckt: {} } })).toThrow('guards.byBuckt')
    expect(() => applyOverrides(conservadorLabGuardsV1, { guards: { byBucket: { risk: { fallFreez: {} } } } })).toThrow('fallFreez')
    expect(() => applyOverrides(conservadorLabGuardsV1, { guards: { byBucket: { risk: { fallFreeze: { fallBp: 500 } } } } })).toThrow('fallBp')
    expect(() => applyOverrides(conservadorLabGuardsV1, { guards: { byBucket: { riks: {} } } })).toThrow('riks')
    expect(() => applyOverrides(conservadorLiveV2, { guards: { byBucket: { risk: { fallFreeze: { fallBps: 1, volBp: 1 } } } } })).toThrow('volBp')
  })
  test('a rule the base policy lacks must be given whole', () => {
    expect(() => applyOverrides(conservadorLiveV2, { guards: { byBucket: { risk: { fallFreeze: { fallBps: 500 } } } } })).toThrow('volBps')
    expect(applyOverrides(conservadorLiveV2, { guards: { byBucket: { risk: { fallFreeze: { fallBps: 500, volBps: 1 } } } } }).guards).toEqual({ byBucket: { risk: { fallFreeze: { fallBps: 500, volBps: 1 } } } })
  })
  test('the #101 rebalance options can be added, whole', () => {
    const lazy = { edgeBufferTicks: 200, minDwellSeconds: 1800, horizonSeconds: 86_400, lvrWeightBps: 10_000 }
    expect(applyOverrides(conservadorLiveV2, { range: { lazy } }).range.lazy).toEqual(lazy)
    expect(() => applyOverrides(conservadorLiveV2, { range: { lazy: { edgeBufferTicks: 200 } } })).toThrow('minDwellSeconds')
    expect(applyOverrides(conservadorLiveV2, { volTarget: { targetVolBps: 4500, bandBps: 2500, stepBps: 2500 } }).volTarget).toEqual({ targetVolBps: 4500, bandBps: 2500, stepBps: 2500 })
    expect(applyOverrides(conservadorLiveV2, { cppi: { floorBps: 9000, multiplier: 3 } }).cppi).toEqual({ floorBps: 9000, multiplier: 3 })
    expect(() => applyOverrides(conservadorLiveV2, { cppi: { floorBps: 9000, multiplir: 3 } })).toThrow('multiplier')
  })
  test('the #101 round 3 options can be added, whole, with their enums checked', () => {
    const depegGuard = { thresholdBps: 50, holdSeconds: 1800, action: 'exit', releaseBps: 20, releaseSeconds: 259_200, exitImpactBps: 20 }
    expect(applyOverrides(conservadorLiveV2, { depegGuard }).depegGuard).toEqual(depegGuard as never)
    expect(() => applyOverrides(conservadorLiveV2, { depegGuard: { ...depegGuard, action: 'sell' } })).toThrow('freeze | exit')
    expect(() => applyOverrides(conservadorLiveV2, { depegGuard: { thresholdBps: 50 } })).toThrow('holdSeconds')
    const stagedExit = { step1Bps: 300, step2Bps: 600, step3Bps: 1000, reentry: 'ladder', ladderGapBps: 1000 }
    expect(applyOverrides(conservadorLiveV2, { stagedExit }).stagedExit).toEqual(stagedExit as never)
    expect(() => applyOverrides(conservadorLiveV2, { stagedExit: { ...stagedExit, reentry: 'never' } })).toThrow('ema | ladder')
  })
  test('pool widths can be added to a policy that has none', () => {
    const { widthTicksByPool: _w, ...range } = conservadorLiveV2.range
    expect(applyOverrides<PolicyVersion>({ ...conservadorLiveV2, range }, { range: { widthTicksByPool: { 'pool:WETH/USDC/3000': 4000 } } }).range.widthTicksByPool).toEqual({ 'pool:WETH/USDC/3000': 4000 })
  })
  test('a new pool width is accepted', () => {
    expect(applyOverrides(conservadorLiveV2, { range: { widthTicksByPool: { 'pool:WETH/USDC/3000': 4000 } } }).range.widthTicksByPool).toEqual({ 'pool:USDC/USDT/100': 40, 'pool:WETH/USDC/3000': 4000 })
  })
  test('a value of the wrong type or outside its enum is refused', () => {
    expect(() => applyOverrides(conservadorLabGuardsV1, { guards: { byBucket: { risk: { fallFreeze: 500 } } } })).toThrow('want an object')
    expect(() => applyOverrides(conservadorLiveV2, { allocation: 'target-weight' })).toThrow('first-entry | target-weights')
    expect(() => applyOverrides(conservadorLiveV2, { range: { adjust: 'always' } })).toThrow('off | on_out_of_range')
    expect(() => applyOverrides(conservadorLiveV2, { range: { cooldownSeconds: '3600' } })).toThrow('want number')
    expect(() => applyOverrides(conservadorLiveV2, { minEntry: 5 })).toThrow('want bigint')
    expect(() => applyOverrides(conservadorLiveV2, { range: 5 })).toThrow('want an object')
    expect(() => applyOverrides(conservadorLiveV2, { guards: {} })).toThrow('give byBucket')
    expect(() => applyOverrides(conservadorLiveV2, { session: { grants: [null] } })).toThrow('lists are not overridden')
    expect(() => applyOverrides(conservadorLiveV2, { buckets: [{ id: 'x', preference: 1, pools: [] }] })).toThrow('want array')
    expect(applyOverrides(conservadorLiveV2, { buckets: [{ id: 'risk', preference: 10_000, pools: ['pool:WETH/USDC/3000'] }] }).buckets).toHaveLength(1)
  })
  test('"123n" from JSON becomes a bigint', () => {
    expect(applyOverrides(conservadorLiveV2, { minEntry: '5000000n' }).minEntry).toBe(5_000_000n)
  })
  test('--set assignments parse JSON values', () => {
    expect(overridesFromAssignments(['range.cooldownSeconds=3600', 'allocation=target-weights', 'range.widthTicksByPool={"pool:USDC/USDT/100":20}'])).toEqual({
      range: { cooldownSeconds: 3600, widthTicksByPool: { 'pool:USDC/USDT/100': 20 } },
      allocation: 'target-weights',
    })
  })
  test('a variant gets its own policy id; the baseline keeps the live one', () => {
    expect(policyOf({ name: 'conservador-live-v2', policy: 'conservador-live-v2' })).toBe(conservadorLiveV2)
    expect(policyOf({ name: 'cd1h', policy: 'conservador-live-v2', overrides: { range: { cooldownSeconds: 3600 } } }).policyId).toBe('conservador-live-v2+cd1h')
  })
})

describe('the live policies that are not in POLICIES (otto/mamoru#623)', () => {
  const engine = ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!
  test('v8 and v9 run as the operator builds them, under the settings given', () => {
    for (const p of [conservadorLiveV8, conservadorLiveV9]) {
      const { actionPolicy, ...rest } = policyOf({ name: p.policyId, policy: p.policyId, engine })
      expect(rest as PolicyVersion).toEqual(withEngineSettings(v7EnginePolicy(p), engine))
      expect(actionPolicy?.contractVersion).toBe(3)
      // One with an override never goes by the id of the policy, whatever it is called.
      expect(policyOf({ name: p.policyId, policy: p.policyId, engine, overrides: { range: { cooldownSeconds: 3600 } } }).policyId).toBe(`${p.policyId}+${p.policyId}`)
      expect(policyOf({ name: 'other', policy: p.policyId, engine }).policyId).toBe(`${p.policyId}+other`)
      expect(policyOf({ name: 'wide', policy: p.policyId, engine, overrides: { range: { cooldownSeconds: 3600 } } })).toMatchObject({ policyId: `${p.policyId}+wide`, range: { cooldownSeconds: 3600 }, depth: { maxImpactBps: 30 } })
    }
  })
  test('without settings, or with half of them, they are refused: nothing is defaulted', () => {
    expect(() => policyOf({ name: 'x', policy: 'conservador-live-v8' })).toThrow('engine settings in force')
    expect(() => policyOf({ name: 'x', policy: 'conservador-live-v9', engine: { depth: engine.depth } })).toThrow('engine settings refused')
  })
  test('a price file is read whole or refused, and a gap in it is named', () => {
    const file = (vaults: unknown) => JSON.stringify({ format: 'mamoru-vault-prices-v1', vaults })
    const ok = readVaultPrices(file({ 'vault:gtUSDCp': { prices: [{ time: 100, price: 1.1 }, { time: 200, price: 1.2 }] } }))
    expect(vaultPriceGap(ok, ['vault:gtUSDCp'], [100, 150, 200])).toBeNull()
    expect(vaultPriceGap(ok, ['vault:gtUSDCp'], [100, 201])).toContain('no share price of vault:gtUSDCp at 201')
    expect(vaultPriceGap(undefined, ['vault:gtUSDCp'], [100])).toContain('no share price of vault:gtUSDCp at 100')
    expect(vaultPriceGap(undefined, [], [100])).toBeNull()
    expect(() => readVaultPrices('{}')).toThrow('mamoru-vault-prices-v1')
    expect(() => readVaultPrices(file({ USDC: { prices: [{ time: 1, price: 1 }] } }))).toThrow('not a vault')
    expect(() => readVaultPrices(file({ 'vault:gtUSDCp': { prices: [{ time: 2, price: 1 }, { time: 1, price: 1 }] } }))).toThrow('time order')
  })
})

describe('cell metrics', () => {
  test(
    'come from the run: return, vs hold, drawdown, ops, gas, fees, time out of range',
    () => {
      const ds = syntheticDataset({ samples: 400, tick: (k, i) => (k === 0 ? 0 : -Math.round(800 * Math.sin(i / 40))), growth: [1n << 100n, 1n << 100n, 1n << 100n] })
      const r = runBacktest(ds, conservadorLiveV2, { deposit: 1_000_000_000n })
      const m = cellMetrics(r, 6)
      expect(m.returnPct).toBe(r.metrics.returnBps / 100)
      expect(m.end).toBeCloseTo(Number(r.metrics.end) / 1e6, 9)
      expect(m.vsHoldPct).toBeCloseTo((Number(r.metrics.vsHodl) / Number(r.metrics.start)) * 100, 3)
      expect(m.maxDrawdownPct).toBe(r.metrics.maxDrawdownBps / 100)
      expect(m.worstDayPct).toBeLessThanOrEqual(m.maxDrawdownPct)
      expect(m.ops).toBe(Object.values(r.metrics.operations).reduce((a, b) => a + b, 0))
      expect(m.ops).toBeGreaterThan(0)
      expect(m.gas).toBeCloseTo(Number(r.metrics.gas) / 1e6, 9)
      expect(m.fees).toBeCloseTo(Number(r.metrics.fees) / 1e6, 9)
      expect(m.outOfRangePct).toBe((10_000 - r.metrics.timeInRangeBps) / 100)
      expect(cellMetrics(runBacktest(ds, conservadorLiveV2, { deposit: 1_000_000_000n }), 6)).toEqual(m)
    },
    SLOW,
  )
})

describe('report', () => {
  const metrics = (returnPct: number): CellMetrics => ({ returnPct, vsHoldPct: 0, end: 0, hold: 0, maxDrawdownPct: -returnPct, worstDayPct: 1, ops: 2, opsByKind: {}, refused: 0, gas: 0.5, fees: 1, outOfRangePct: 0, samples: 10, gaps: 0, resultHash: '0x' })
  const cell = (window: string, split: 'train' | 'test', variant: string, deposit: number, ret: number): Cell => ({ window, split, regime: 'calm', deposit, variant, policyId: variant, status: 'ok', metrics: metrics(ret) })
  const windows = LAB_WINDOWS
  const variants = [{ name: 'a', policy: 'p' }, { name: 'b', policy: 'p' }]
  test('cells come out in Lab order whatever order they finished in', () => {
    const cells = [cell('apr2025', 'test', 'b', 1000, 1), cell('sep2026', 'train', 'b', 1000, 1), cell('sep2026', 'train', 'a', 100000, 1), cell('sep2026', 'train', 'a', 1000, 1)]
    expect(sortCells(cells, windows, variants, [1000, 100000]).map((c) => `${c.window}/${c.variant}/${c.deposit}`)).toEqual(['sep2026/a/1000', 'sep2026/a/100000', 'sep2026/b/1000', 'apr2025/b/1000'])
  })
  test('TRAIN and TEST are aggregated apart; skipped cells do not count', () => {
    const cells: Cell[] = [cell('sep2026', 'train', 'a', 1000, 2), cell('oct2025', 'train', 'a', 1000, -4), cell('apr2025', 'test', 'a', 1000, -1), { window: 'aug2024', split: 'train', regime: 'crash', deposit: 1000, variant: 'a', policyId: 'a', status: 'skipped', reason: 'no data' }]
    const aggs = aggregate(cells)
    const train = aggs.find((a) => a.split === 'train')!
    expect(train).toMatchObject({ cells: 2, meanReturnPct: -1, worstReturnPct: -4, worstDrawdownPct: 4, ops: 4, gas: 1 })
    expect(aggs.find((a) => a.split === 'test')).toMatchObject({ cells: 1, meanReturnPct: -1 })
    const md = markdown(cells, aggs)
    expect(md).toContain('### TRAIN')
    expect(md).toContain('### TEST')
    expect(md).toContain('skipped: no data')
  })
})

describe('windows', () => {
  test('block numbers from time match the recorded datasets', () => {
    // base-2025-02-crash-10m starts at block 25,702,800, 2025-01-29 23:55:47 UTC.
    expect(blockAt('2025-01-29T23:55:47Z')).toBe(25_702_800)
    expect(windowBlocks(LAB_WINDOWS.find((w) => w.id === 'sep2026')!)).toEqual({ fromBlock: 50_757_600, toBlock: 52_053_600 })
  })
  test('ids and files are unique, both splits exist, TEST has a crash, a rally and a calm window', () => {
    expect(new Set(LAB_WINDOWS.map((w) => w.id)).size).toBe(LAB_WINDOWS.length)
    expect(new Set(LAB_WINDOWS.map((w) => w.file)).size).toBe(LAB_WINDOWS.length)
    const test = LAB_WINDOWS.filter((w) => w.split === 'test')
    for (const r of ['crash', 'rally', 'calm']) expect(test.some((w) => w.regime === r)).toBe(true)
  })
  test('a window after Base left two seconds a block carries its own blocks (#550)', () => {
    const w = LAB_WINDOWS.find((x) => x.id === 'nov2026')!
    expect(windowBlocks(w)).toEqual({ fromBlock: 53_664_000, toBlock: 66_120_000 })
    // 10 min at 200 ms a block, and both ends on the sampling grid.
    expect(w.step).toBe(3000)
    expect(w.blocks!.from % w.step).toBe(0)
    expect(w.blocks!.to % w.step).toBe(0)
    // The two-second rule would put the window 28 days of blocks short of where the chain has it.
    expect(blockAt(w.to) - blockAt(w.from)).toBeLessThan((w.blocks!.to - w.blocks!.from) / 5)
  })
  test('no two windows share a sampled block', () => {
    const spans = LAB_WINDOWS.map(windowBlocks).sort((a, b) => a.fromBlock - b.fromBlock)
    for (let i = 1; i < spans.length; i++) expect(spans[i]!.fromBlock).toBeGreaterThan(spans[i - 1]!.toBlock)
  })
  test('a window samples from its start time on, not the sample before it', () => {
    const w = { id: 'x', file: 'x', split: 'train' as const, regime: 'calm' as const, label: '', from: '2026-05-01T00:00:00Z', to: '2026-05-02T00:00:00Z', step: 300 }
    const { fromBlock, toBlock } = windowBlocks(w)
    expect(blockTime(fromBlock)).toBeGreaterThanOrEqual(Date.parse(w.from) / 1000)
    expect(blockTime(fromBlock - 300)).toBeLessThan(Date.parse(w.from) / 1000)
    expect(blockTime(toBlock)).toBeLessThanOrEqual(Date.parse(w.to) / 1000)
    expect(fromBlock % 300).toBe(0)
  })
})

describe('ranked by net yield (otto/mamoru#164)', () => {
  const agg = (variant: string, split: 'train' | 'test', deposit: number, meanVsHoldPct: number, meanReturnPct: number): Aggregate => ({ variant, split, deposit, cells: 3, meanReturnPct, meanVsHoldPct, worstReturnPct: -1, worstDrawdownPct: 2, worstDayPct: 1, ops: 10, gas: 1 })
  test('per split and deposit, best first by mean vs hold, then by mean return; TRAIN before TEST', () => {
    const ranked = rankByNetYield([
      agg('base', 'test', 1000, 0.1, 1),
      agg('base', 'train', 1000, -0.2, 1),
      agg('wide', 'train', 1000, 0.3, 0.5),
      agg('tight', 'train', 1000, 0.3, 0.9),
      agg('base', 'train', 100000, 0.0, 1),
    ])
    expect(ranked.map((a) => `${a.split}:${a.deposit}:${a.variant}`)).toEqual(['train:1000:tight', 'train:1000:wide', 'train:1000:base', 'train:100000:base', 'test:1000:base'])
  })
  test('the sweep report carries the ranking, numbered within each split and deposit', () => {
    const md = markdown([], [agg('base', 'train', 1000, -0.2, 1), agg('tight', 'train', 1000, 0.3, 0.9)])
    expect(md).toContain('### Ranked by net yield (vs hold, after gas)')
    expect(md).toContain('| train | 1000 | 1 | tight | 0.30 | 0.90 | -1.00 | 2.00 |')
    expect(md).toContain('| train | 1000 | 2 | base | -0.20 | 1.00 | -1.00 | 2.00 |')
  })

  test(
    'on real runs: vs hold is the end after gas less holding the mix, and the variant that nets more against hold ranks first',
    () => {
      const ds = syntheticDataset({ samples: 400, tick: (k, i) => (k === 0 ? 0 : -Math.round(800 * Math.sin(i / 40))), growth: [1n << 100n, 1n << 100n, 1n << 100n] })
      const cells: Cell[] = []
      for (const [variant, policy] of [['live', conservadorLiveV2], ['guards', conservadorLabGuardsV1]] as const) {
        const r = runBacktest(ds, policy, { deposit: 1_000_000_000n })
        // The sign the ranking relies on: positive when the run ended above holding the same mix, gas already paid.
        expect(r.metrics.vsHodl).toBe(r.metrics.end - r.metrics.hodl)
        cells.push({ window: 'w', split: 'train', regime: 'r', deposit: 1000, variant, policyId: policy.policyId, status: 'ok', metrics: cellMetrics(r, 6) })
      }
      const ranked = rankByNetYield(aggregate(cells))
      expect(ranked[0]!.meanVsHoldPct).toBeGreaterThanOrEqual(ranked[1]!.meanVsHoldPct)
      expect(ranked.map((a) => a.variant).sort()).toEqual(['guards', 'live'])
    },
    SLOW,
  )
})

