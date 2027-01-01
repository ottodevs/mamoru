// otto/mamoru#623: the live policies with Stable in lending vaults (v8) and with a held token (v9), run whole.
import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8, conservadorLiveV9, ENGINE_SETTINGS_TEMPLATES, v7EnginePolicy, withEngineSettings, type PolicyVersion } from '@mamoru/policy'
import type { Proposal } from '@mamoru/decide'
import { baseRegistry, entry } from '@mamoru/registry'
import { bookOp, newBooks } from './books.ts'
import { syntheticDataset, type Path } from './fixtures.ts'
import { runBacktest } from './run.ts'
import type { SimConfig } from './types.ts'
import { assetsOf, readVaultPrices, sharesOf, vaultObs, vaultsAt, VAULT_PRICES_FORMAT, type VaultMarkets } from './vaults.ts'
import { apply, newWorld } from './world.ts'

const USDC = 1_000_000n
const DEPOSIT = 10_000n * USDC
const settings = ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!
const live = (p: PolicyVersion) => withEngineSettings(v7EnginePolicy(p), { ...settings, capUsdc: 10_000 })
const T0 = 1_790_900_000
/** Both vaults, growing 1 % a day, over `days`. */
const markets = (days = 30, daily = 0.01): VaultMarkets => {
  const prices = Array.from({ length: days + 1 }, (_, d) => ({ time: T0 + d * 86_400, price: 1.02 * (1 + daily) ** d }))
  return { 'vault:gtUSDCp': { prices }, 'vault:waBasUSDC': { prices: prices.map((p) => ({ ...p, price: p.price * 1.1 })) } }
}
const run = (policy: PolicyVersion, path: Path, config: Partial<SimConfig> = {}) => runBacktest(syntheticDataset(path), policy, { deposit: DEPOSIT, vaults: markets(), ...config })

describe('a vault as the engine reads it', () => {
  const [gt, wa] = vaultsAt(markets(), ['vault:gtUSDCp', 'vault:waBasUSDC'], T0) as [ReturnType<typeof vaultsAt>[number], ReturnType<typeof vaultsAt>[number]]

  test('shares and assets round down, in each vault\'s own decimals', () => {
    expect(sharesOf(gt, 1020n * USDC)).toBe(1000n * 10n ** 18n)
    expect(assetsOf(gt, 1000n * 10n ** 18n)).toBe(1020n * USDC)
    expect(sharesOf(wa, 1122n * USDC)).toBe(1000n * USDC)
    expect(assetsOf(wa, 1n)).toBe(1n)
  })

  test('MetaMorpho answers a maxRedeem just under the holding, the Aave wrapper the holding', () => {
    const held = 123_456_789_012_345_678_901n
    const o = vaultObs(gt, held)
    expect(o.maxWithdraw).toBe(o.assets)
    expect(o.maxRedeem).toBeLessThan(held)
    expect(held - o.maxRedeem!).toBeLessThan(10n ** 12n)
    expect(vaultObs(wa, 987_654_321n).maxRedeem).toBe(987_654_321n)
  })

  test('its limits are the ones in force at the time', () => {
    const m: VaultMarkets = { 'vault:waBasUSDC': { ...markets()['vault:waBasUSDC']!, limits: [{ time: T0, maxDeposit: 5n * USDC, liquidity: 7n * USDC }, { time: T0 + 600, maxDeposit: 0n, liquidity: 9n * USDC }] } }
    const at = (t: number) => vaultObs(vaultsAt(m, ['vault:waBasUSDC'], t)[0]!, 1_000n * USDC)
    expect(at(T0 + 300)).toMatchObject({ maxDeposit: 5n * USDC, maxWithdraw: 7n * USDC })
    expect(at(T0 + 300).maxRedeem).toBeLessThan(7n * USDC)
    expect(at(T0 + 600)).toMatchObject({ maxDeposit: 0n, maxWithdraw: 9n * USDC })
  })

  test('a limit read later is not known before: there is none until then', () => {
    const later = { time: T0 + 600, maxDeposit: 0n, liquidity: 0n }
    const m: VaultMarkets = { 'vault:waBasUSDC': { ...markets()['vault:waBasUSDC']!, limits: [later] } }
    const at = (t: number) => vaultObs(vaultsAt(m, ['vault:waBasUSDC'], t)[0]!, 1_000n * USDC)
    const { limits: _none, ...free } = m['vault:waBasUSDC']!
    expect(at(T0 + 599)).toEqual(vaultObs(vaultsAt({ 'vault:waBasUSDC': free }, ['vault:waBasUSDC'], T0 + 599)[0]!, 1_000n * USDC))
    expect(at(T0 + 600)).toMatchObject({ maxDeposit: 0n, maxWithdraw: 0n })
  })

  test('a price file gives its limits too, and one that is not whole is refused by the name of the vault', () => {
    const limits = [{ time: T0, maxDeposit: '5000000', liquidity: '0' }, { time: T0 + 600, maxDeposit: '0', liquidity: '9000000' }]
    const read = (more: object) => readVaultPrices(JSON.stringify({ format: VAULT_PRICES_FORMAT, vaults: { 'vault:gtUSDCp': { prices: [{ time: T0, price: 1 }, { time: T0 + 900, price: 1 }], ...more } } }))['vault:gtUSDCp']!
    expect(read({ limits }).limits).toEqual([{ time: T0, maxDeposit: 5n * USDC, liquidity: 0n }, { time: T0 + 600, maxDeposit: 0n, liquidity: 9n * USDC }])
    expect(read({})).not.toHaveProperty('limits')
    for (const bad of [[], {}, null, [limits[1], limits[0]], [limits[0], limits[0]], [{ ...limits[0], maxDeposit: 5 }], [{ ...limits[0], liquidity: '-1' }], [{ time: T0, maxDeposit: '5' }], [{ ...limits[0], time: 1.5 }]]) {
      expect(() => read({ limits: bad })).toThrow(/vault:gtUSDCp: limits/)
    }
  })

  test('a redeem goes as far as the maximum the engine reads, and not one share further', () => {
    const limited: VaultMarkets = { 'vault:waBasUSDC': { ...markets()['vault:waBasUSDC']!, limits: [{ time: T0, maxDeposit: 0n, liquidity: 7n * USDC }] } }
    for (const [m, name, held] of [[markets(), 'vault:gtUSDCp', 50n * 10n ** 18n], [markets(), 'vault:waBasUSDC', 50n * USDC], [limited, 'vault:waBasUSDC', 50n * USDC]] as const) {
      const now = vaultsAt(m, [name], T0)
      const most = vaultObs(now[0]!, held).maxRedeem!
      const go = (shares: bigint) => apply({ ...newWorld('USDC', 0n), vaults: { [name]: held } }, { kind: 'vault_redeem', pool: name, vault: name, bucket: 'stables', grant: `vault-redeem:${name}`, shares } as unknown as Proposal, null, T0, 50, now)
      expect(go(most)).toMatchObject({ ok: true, out: assetsOf(now[0]!, most) })
      expect(go(most + 1n)).toMatchObject({ ok: false })
    }
  })

  test('a deposit or a redeem past them is refused, and nothing moves', () => {
    const m: VaultMarkets = { 'vault:waBasUSDC': { ...markets()['vault:waBasUSDC']!, limits: [{ time: T0, maxDeposit: 5n * USDC, liquidity: 7n * USDC }] } }
    const now = vaultsAt(m, ['vault:waBasUSDC'], T0)
    const w = newWorld('USDC', 100n * USDC)
    const op = (x: object) => ({ pool: 'vault:waBasUSDC', vault: 'vault:waBasUSDC', bucket: 'stables', grant: 'vault-supply:vault:waBasUSDC', ...x }) as unknown as Proposal
    expect(apply(w, op({ kind: 'vault_deposit', assets: 6n * USDC }), null, T0, 50, now)).toMatchObject({ ok: false })
    w.vaults = { 'vault:waBasUSDC': 50n * USDC }
    expect(apply(w, op({ kind: 'vault_redeem', shares: 20n * USDC }), null, T0, 50, now)).toMatchObject({ ok: false })
    expect(apply(w, op({ kind: 'vault_redeem', shares: 51n * USDC }), null, T0, 50, now)).toMatchObject({ ok: false })
    expect(w.balances.USDC).toBe(100n * USDC)
    expect(w.vaults['vault:waBasUSDC']).toBe(50n * USDC)
  })

  test('a bridge to another chain stays refused', () => {
    expect(apply(newWorld('USDC', USDC), { kind: 'bridge_out', pool: 'pool:USDC/cbBTC/500' } as unknown as Proposal, null, T0, 50)).toMatchObject({ ok: false })
  })
})

describe('v8 in a run', () => {
  test('half goes to the vaults, the rest to its two pools, and the share price is earned', () => {
    const flat = run(live(conservadorLiveV8), { samples: 600 }, { vaults: markets(30, 0) })
    const paid = run(live(conservadorLiveV8), { samples: 600 })
    expect(flat.metrics.operations.vault_deposit).toBeGreaterThan(0)
    expect(flat.metrics.operations.enter_mint).toBe(2)
    expect(flat.ops.filter((o) => o.kind === 'vault_deposit').every((o) => o.ok && o.gasCost > 0n)).toBe(true)
    // About two days at 1 % a day on about half of the account.
    const gain = Number(paid.metrics.end - flat.metrics.end) / Number(DEPOSIT)
    expect(gain).toBeGreaterThan(0.009)
    expect(gain).toBeLessThan(0.0115)
    expect(paid.capacity.idleBps).toBeLessThan(500)
  })

  test('a vault without a price, or one that ends before the window, stops the run by name', () => {
    const { 'vault:gtUSDCp': gt } = markets()
    expect(() => run(live(conservadorLiveV8), { samples: 60 }, { vaults: undefined })).toThrow(/no share price of vault:gtUSDCp/)
    expect(() => run(live(conservadorLiveV8), { samples: 60 }, { vaults: { 'vault:gtUSDCp': gt! } })).toThrow(/no share price of vault:waBasUSDC/)
    expect(() => run(live(conservadorLiveV8), { samples: 400 }, { vaults: markets(1) })).toThrow(/no share price of vault:gtUSDCp at 1790986700/)
  })

  test('the price series is part of the result hash', () => {
    const a = run(live(conservadorLiveV8), { samples: 60 })
    expect(run(live(conservadorLiveV8), { samples: 60 }).resultHash).toBe(a.resultHash)
    expect(run(live(conservadorLiveV8), { samples: 60 }, { vaults: markets(30, 0.011) }).resultHash).not.toBe(a.resultHash)
  })

  test('a full vault takes nothing: the other one gets the money', () => {
    const v = markets()
    const r = run(live(conservadorLiveV8), { samples: 200 }, { vaults: { ...v, 'vault:gtUSDCp': { ...v['vault:gtUSDCp']!, limits: [{ time: T0, maxDeposit: 0n, liquidity: 0n }] } } })
    const to = new Set(r.ops.filter((o) => o.kind === 'vault_deposit').map((o) => o.pool))
    expect([...to]).toEqual(['vault:waBasUSDC'])
  })
})

describe('v9 in a run', () => {
  test('30 % is bought once and held, within the day\'s signed budget, and 70 % goes to the vaults', () => {
    const r = run(live(conservadorLiveV9), { samples: 600 }, { vaults: markets(30, 0) })
    const buys = r.ops.filter((o) => o.kind === 'enter_swap' && o.ok)
    expect(buys.length).toBeGreaterThan(0)
    expect(buys.every((o) => o.pool === 'pool:USDC/cbBTC/500')).toBe(true)
    const bought = buys.reduce((n, o) => n + o.spend![0]!.amount, 0n)
    expect(bought).toBe((DEPOSIT * 3000n) / 10_000n)
    expect(r.metrics.operations.enter_mint).toBe(0)
    expect(r.metrics.operations.vault_deposit).toBeGreaterThan(0)
    // The benchmark holds the same mix, so on a flat market the difference is what the buys and the gas cost.
    expect(Number(r.metrics.vsHodl) / Number(DEPOSIT)).toBeGreaterThan(-0.002)
    expect(r.metrics.vsHodl).toBeLessThan(0n)
  })

  test('a later deposit is split the same way; the held token never rebalances with the price', () => {
    // cbBTC up about 22 % after the buys (its price in USDC rises as the pool tick falls).
    const r = run(live(conservadorLiveV9), { samples: 900, tick: (_k, i) => (i < 300 ? 0 : -2_000) }, { vaults: markets(30, 0), topUps: [{ at: 600, amount: DEPOSIT / 2n }] })
    const bought = r.ops.filter((o) => o.kind === 'enter_swap' && o.ok).map((o) => [o.i < 600, o.spend![0]!] as const)
    expect(bought.every(([, s]) => s.token === 'USDC')).toBe(true)
    expect(bought.filter(([before]) => !before).reduce((n, [, s]) => n + s.amount, 0n)).toBe((DEPOSIT * 1500n) / 10_000n)
  })
})

describe('a live policy in an ordinary run', () => {
  /** So much liquidity that one position more is nothing: the one thing a replay does otherwise is to take its own as already there. */
  const deep = (path: Path) => {
    const ds = syntheticDataset(path)
    return { ...ds, samples: ds.samples.map((s) => ({ ...s, pools: s.pools.map((p) => ({ ...p!, liquidity: p!.liquidity * 10n ** 12n })) })) }
  }
  test('is the replay of an account that starts with the same deposit, to the unit: mints, harvests, remainders of fees', () => {
    const ds = deep({ samples: 700, growth: [0n, 2n ** 128n / 9_000_000n, 2n ** 128n / 600_000_000_000n] })
    const reviewAt = new Set(ds.samples.keys())
    for (const policy of [live(conservadorLiveV8), { ...live(conservadorLiveV8), policyId: 'conservador-live-v8+other' }, live(conservadorLiveV9)]) {
      const go = (more: Partial<SimConfig>) => {
        const seen: unknown[] = []
        const r = runBacktest(ds, policy, { deposit: DEPOSIT, vaults: markets(), onSample: (...x) => void seen.push(x), ...more })
        return { ops: r.ops, value: r.series.value, seen }
      }
      const run = go({})
      if (!policy.hold) for (const kind of ['enter_mint', 'harvest']) expect(run.ops.filter((o) => o.kind === kind && o.ok).length).toBeGreaterThan(1)
      expect(run).toEqual(go({ replay: { seed: newWorld('USDC', DEPOSIT), reviewAt } }))
    }
  })
})

describe('a harvest that sells in the same operation', () => {
  test('books what it sold and what it got: the savings of both, and only the rest as still to sell', () => {
    const ds = syntheticDataset({ samples: 2 })
    const name = 'pool:WETH/USDC/3000'
    const s = ds.samples[0]!.pools[ds.pools.indexOf(name)]!
    const w = { ...newWorld('USDC', 0n), positions: [{ tokenId: 1n, pool: name, tickLower: s.tick - 600, tickUpper: s.tick + 600, liquidity: 10n ** 12n, owed0: 10n ** 16n, owed1: 30n * USDC, outSince: null }] } as ReturnType<typeof newWorld>
    const p = { kind: 'harvest', pool: name, bucket: 'eth', grant: `manage:1`, tokenId: 1n, convert: { token: 'WETH', amount: 4n * 10n ** 15n } } as unknown as Proposal
    const done = apply(w, p, s, T0, 50)
    if (!done.ok) throw new Error(done.detail)
    const { USDC: usdc, WETH: weth } = w.balances as Record<string, bigint>
    expect(done).toMatchObject({ sold: 4n * 10n ** 15n, out: usdc! - 30n * USDC })
    expect(done.out!).toBeGreaterThan(5n * USDC)
    const books = newBooks()
    bookOp(books, p, entry(name, baseRegistry), done, T0, 'USDC')
    expect(books).toEqual({ harvested: { WETH: { amount: weth!, since: T0 } }, savings: { pending: usdc!, shares: {} } })
    expect(weth).toBe(6n * 10n ** 15n)
    // All of it: nothing is left to sell.
    const all = newBooks()
    bookOp(all, { ...p, convert: { token: 'WETH', amount: 10n ** 16n } } as Proposal, entry(name, baseRegistry), { ...done, sold: 10n ** 16n }, T0, 'USDC')
    expect(all.harvested).toEqual({})
  })
})
