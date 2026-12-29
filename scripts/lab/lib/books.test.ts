// otto/mamoru#623: the Lab keeps an account's books as its operations land (packages/backtest/src/books.ts); the operator
// derives them from its stored ops. The same operations must leave the same books, or a run stops deciding like the live one.
import { describe, expect, test } from 'bun:test'
import { bookOp, booksObs, clampBooks, holdDeposit, holdOp, newBooks, newHold, newWorld, type Done } from '../../../packages/backtest/src/index.ts'
import type { Observation, Proposal } from '../../../packages/decide/src/index.ts'
import { conservadorLiveV9 } from '../../../packages/policy/src/index.ts'
import { baseRegistry, entry, type RegistryName } from '../../../packages/registry/src/index.ts'
import { harvestedOf } from '../../../apps/mamoru-operator/src/harvested.ts'
import { countDeposits, dueOf, holdWaits, type HoldBook } from '../../../apps/mamoru-operator/src/hold-book.ts'
import { savingsObs, savingsOf } from '../../../apps/mamoru-operator/src/savings.ts'
import type { StoredOp } from '../../../apps/mamoru-operator/src/state.ts'

const WETH = 'pool:WETH/USDC/3000'
const BTC = 'pool:USDC/cbBTC/500'
const GT = 'vault:gtUSDCp'
const T0 = 1_790_900_000

type Step = { p: Partial<Proposal> & { kind: string; pool: RegistryName }; done: Done; stored: Partial<StoredOp> }
const harvest = (pool: RegistryName, fee0: bigint, fee1: bigint): Step => ({
  p: { kind: 'harvest', pool }, done: { fees0: fee0, fees1: fee1 },
  stored: { step: 'harvest', pool, savingsIn: true, facts: { fees: [{ pool, fee0: fee0.toString(), fee1: fee1.toString() }] } as never },
})
const swap = (pool: RegistryName, tokenIn: RegistryName, amountIn: bigint, out: bigint, harvestSale = false): Step => ({
  p: { kind: 'enter_swap', pool, tokenIn, amountIn, ...(harvestSale ? { harvestSale: true } : {}) } as never, done: { fees0: 0n, fees1: 0n, out },
  stored: { step: 'enter_swap', pool, tokenIn, amountIn: amountIn.toString(), ...(harvestSale ? { savingsIn: true, userOpHash: '0x5a7e', facts: { fees: [], usdcNet: out.toString() } as never } : {}) },
})
const save = (assets: bigint, shares: bigint): Step => ({
  p: { kind: 'vault_deposit', pool: GT, vault: GT, assets, savings: true } as never, done: { fees0: 0n, fees1: 0n, out: shares },
  stored: { step: 'vault_deposit', pool: GT, savings: true, tokenIn: 'USDC', tokenOut: GT, amountIn: assets.toString(), facts: { fees: [], vaultFlows: [{ kind: 'deposit', vault: GT, assets: assets.toString(), shares: shares.toString() }] } as never },
})
const plain = (kind: 'enter_mint' | 'increase_liquidity' | 'rerange' | 'reduce', pool: RegistryName): Step => ({ p: { kind, pool }, done: { fees0: 5n, fees1: 7n }, stored: { step: kind, pool } })

const op = (s: Partial<StoredOp>, k: number): StoredOp => {
  const at = new Date((T0 + k * 900) * 1000).toISOString()
  return { opId: `eng-${k}`, state: 'confirmed', block: 100 + k, updatedAt: at, ...s, ...(s.facts ? { facts: { ...s.facts, at } } : {}) } as StoredOp
}

describe('harvested volatile and savings', () => {
  const steps: Step[] = [
    harvest(WETH, 4n * 10n ** 15n, 9_000_000n),
    harvest(WETH, 10n ** 15n, 1_000_000n),
    harvest(BTC, 700_000n, 1_200n),
    plain('reduce', WETH),
    swap(WETH, 'WETH', 5n * 10n ** 15n, 16_000_000n, true),
    save(20_000_000n, 19n * 10n ** 18n),
    harvest(WETH, 3n * 10n ** 15n, 2_000_000n),
    swap(WETH, 'WETH', 10n ** 15n, 3_000_000n),
    plain('rerange', BTC),
    harvest(BTC, 0n, 900n),
    plain('enter_mint', WETH),
    swap(BTC, 'cbBTC', 900n, 850_000n, true),
    save(9_550_000n, 9n * 10n ** 18n),
    harvest(BTC, 50n, 0n),
    plain('increase_liquidity', BTC),
  ]

  test('after every operation the Lab holds what the operator derives', () => {
    const books = newBooks()
    steps.forEach((s, k) => {
      bookOp(books, s.p as Proposal, entry(s.p.pool, baseRegistry), s.done, T0 + k * 900, 'USDC')
      const ops = steps.slice(0, k + 1).map((x, j) => op(x.stored, j))
      const lab = booksObs(books, 10n ** 12n)
      expect(lab.savings).toEqual(savingsObs(savingsOf(ops, baseRegistry)))
      expect(lab.harvested ?? {}).toEqual(harvestedOf(ops, baseRegistry)!)
    })
  })

  test('a balance below the books lowers them for good', () => {
    const w = newWorld('USDC', 0n)
    w.books = { harvested: { WETH: { amount: 100n, since: T0 } }, savings: { pending: 0n, shares: { [GT]: 50n } } }
    w.balances.WETH = 40n
    w.vaults = { [GT]: 30n }
    clampBooks(w)
    w.balances.WETH = 200n
    w.vaults[GT] = 90n
    clampBooks(w)
    expect(booksObs(w.books, 0n)).toEqual({ harvested: { WETH: { amount: 40n, since: T0 } }, savings: { pending: 0n, shares: { [GT]: 30n } } })
  })
})

test('what is left to buy of a held token falls with each buy and rises with each deposit, as in the operator', () => {
  const limits = { perWindow: 10n ** 12n, total: 10n ** 13n }
  const h = { ...newHold(), due: 300_000_000n, waitFrom: T0 as number | null }
  let open: NonNullable<HoldBook['open']> = { block: 100, due: '300000000', mark: '100', added: [] }
  const ops: StoredOp[] = []
  const deposits: { block: string; amountUsdc: string; txHash: `0x${string}` }[] = []
  const pool = { name: BTC, sqrtPriceX96: 2n ** 96n, tick: 0 }
  const events: ({ buy: bigint } | { deposit: bigint })[] = [{ buy: 120_000_000n }, { deposit: 100_000_000n }, { buy: 90_000_000n }, { deposit: 1_000_000_000n }, { buy: 400_000_000n }, { deposit: 7n }]
  events.forEach((e, k) => {
    const block = 101 + k
    const now = T0 + (k + 1) * 900
    if ('buy' in e) {
      holdOp(h, { kind: 'enter_swap', pool: BTC, tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: e.buy, hold: true } as unknown as Proposal, { block: { timestamp: BigInt(now) }, pools: [pool] } as unknown as Observation, conservadorLiveV9, limits)
      ops.push(op({ step: 'enter_swap', pool: BTC, tokenIn: 'USDC', amountIn: e.buy.toString(), hold: true } as never, block - 100))
    } else {
      holdDeposit(h, conservadorLiveV9, e.deposit)
      deposits.push({ block: String(block), amountUsdc: e.deposit.toString(), txHash: `0x5a7e${k}` })
      open = countDeposits(open, deposits as never, ops, BigInt(block), 3000, now * 1000)
    }
    expect(h.due).toBe(dueOf(open, ops, block))
    const waits = holdWaits(open, ops, block, now)
    open = waits.open
    // The Lab starts the day again at the review after the event, as the operator does.
    h.waitFrom ??= now
    expect(h.waitFrom).toBe(open.waits!.from)
  })
})
