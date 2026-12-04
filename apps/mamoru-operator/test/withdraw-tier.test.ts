import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8 } from '@mamoru/policy'
import { ctx, quiet, sign, TO, world } from './owner-world.ts'
import type { StoredOp } from '../src/state.ts'
import { tierMeta } from '../src/operator.ts'
import type { TransferRequest } from '@mamoru/domain'

// otto/mamoru#202 (withdraw_tiers): `tier: 'savings'` pays from the Safe's USDC and its vaults only. It never adds an
// unwind: short of savings it is refused with SAVINGS_SHORT. No tier, or 'all', is the plan as before.
const VAULT = 'vault:gtUSDCp'

type Privates = { account: (c: typeof ctx) => { acc: { ops: StoredOp[]; policyId?: string; admittedTokenIds?: string[] } }; readOf: (...a: unknown[]) => Promise<Record<string, unknown>> }

function setup(idle: bigint, vaultUsdc: bigint, positions: { tokenId: bigint; liquidity: bigint }[] = [], fee = false) {
  const w = world(idle, { v8Policy: conservadorLiveV8, ...(fee ? { opsFlags: () => ({ yield_fee: true }), opsScopedFlags: () => ({ yield_fee: null }) } : {}) })
  w.chain.deployed = true
  w.chain.positions = positions
  const op = w.op as unknown as Privates
  const { acc } = op.account(ctx)
  acc.policyId = conservadorLiveV8.policyId
  // With the fee: 2 USDC of yield collected since it started, so 0.20 USDC is owed (yield-fee.test.ts).
  if (fee) acc.ops.push({ opId: 'eng-h1', kind: 'reduce', state: 'confirmed', updatedAt: '2026-11-05T10:00:00Z', txHash: '0xaa', facts: { at: '2026-11-05T10:00:00.000Z', gasWei: '1', fees: [{ tokenId: '1', pool: 'pool:WETH/USDC/3000', fee0: '1', fee1: '1', usdc: '2000000' }], feeable: true } } as unknown as StoredOp)
  if (positions.length) acc.admittedTokenIds = positions.map((p) => p.tokenId.toString())
  const read = op.readOf.bind(w.op)
  op.readOf = async (...a: unknown[]) => {
    const r = await read(...a)
    return vaultUsdc ? { ...r, vaults: [{ name: VAULT, shares: vaultUsdc * 10n ** 12n, assets: vaultUsdc, maxRedeem: vaultUsdc * 10n ** 12n, maxWithdraw: vaultUsdc }] } : r
  }
  return { w, acc }
}

async function prepare(s: ReturnType<typeof setup>, req: Omit<TransferRequest, 'to'>) {
  return (await quiet(() => s.w.op.prepareTransfer(ctx, { to: TO, ...req }))).out
}

async function refusal(s: ReturnType<typeof setup>, req: Omit<TransferRequest, 'to'>) {
  return (await quiet(() => s.w.op.prepareTransfer(ctx, { to: TO, ...req }).catch((e: unknown) => e))).out as { status?: number; code?: string; message?: string }
}

const POSITION = { tokenId: 7n, liquidity: 1_000_000_000n }

describe('withdraw tiers (otto/mamoru#202)', () => {
  test('savings: exactly idle + vault pays from them, no unwind, and stores the path', async () => {
    const s = setup(1_000_000n, 2_000_000n, [POSITION])
    const plan = await prepare(s, { amountUsdc: '3000000', tier: 'savings' })
    expect(plan.reduce).toEqual([])
    await quiet(() => s.w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
    const op = s.acc.ops.find((o) => o.kind === 'transfer')
    expect(op?.tier).toBe('savings')
    expect(op?.unwind).toBeUndefined()
    expect(op?.vaultOut).toEqual([{ vault: VAULT, amountUsdc: '2000000' }])
  })

  test('savings: one unit above what savings pay is refused, never unwound', async () => {
    const s = setup(1_000_000n, 2_000_000n, [POSITION])
    const e = await refusal(s, { amountUsdc: '3000001', tier: 'savings' })
    expect(e.code).toBe('SAVINGS_SHORT')
    expect(e.status).toBe(409)
    expect(e.message).toContain('savings can pay about 3.00 USDC')
  })

  test('all: the same unit above savings unwinds a position, and the op names it', async () => {
    const s = setup(1_000_000n, 2_000_000n, [POSITION])
    const plan = await prepare(s, { amountUsdc: '3000001', tier: 'all' })
    expect(plan.reduce.map((r) => r.tokenId)).toEqual(['7'])
    await quiet(() => s.w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
    const op = s.acc.ops.find((o) => o.kind === 'transfer')
    expect(op?.tier).toBe('all')
    expect(op?.unwind?.map((u) => u.tokenId)).toEqual(['7'])
  })

  test('no tier: the same plan and summary as before, and nothing new on the op', async () => {
    const a = setup(1_000_000n, 2_000_000n, [POSITION])
    const plain = await prepare(a, { amountUsdc: '3000001' })
    const b = setup(1_000_000n, 2_000_000n, [POSITION])
    const all = await prepare(b, { amountUsdc: '3000001', tier: 'all' })
    expect(plain.ownerTx.summary).toEqual(all.ownerTx.summary)
    expect(plain.ownerTx.safeTxHash).toBe(all.ownerTx.safeTxHash)
    await quiet(() => a.w.op.submit(ctx, 'transfer', sign(plain.ownerTx)))
    const op = a.acc.ops.find((o) => o.kind === 'transfer')
    expect(op?.tier).toBeUndefined()
    expect(op?.unwind).toBeUndefined()
  })

  test('savings within savings signs the same transaction as no tier', async () => {
    const a = setup(1_000_000n, 2_000_000n, [POSITION])
    const b = setup(1_000_000n, 2_000_000n, [POSITION])
    expect((await prepare(a, { amountUsdc: '2500000', tier: 'savings' })).ownerTx.safeTxHash).toBe((await prepare(b, { amountUsdc: '2500000' })).ownerTx.safeTxHash)
  })

  test('above the total: refused as today on either path', async () => {
    const s = setup(1_000_000n, 0n)
    expect((await refusal(s, { amountUsdc: '5000000', tier: 'all' })).code).toBe('INSUFFICIENT_FUNDS')
    expect((await refusal(s, { amountUsdc: '5000000', tier: 'savings' })).code).toBe('SAVINGS_SHORT')
  })

  test('an unknown tier is a bad request', async () => {
    const s = setup(1_000_000n, 0n)
    expect((await refusal(s, { amountUsdc: '500000', tier: 'some' as never })).code).toBe('BAD_REQUEST')
  })

  describe('with Mamoru\'s fee owed (0.20 USDC): the fee comes out of the amount, never from a position', () => {
    async function submitted(amount: string) {
      const s = setup(1_000_000n, 2_000_000n, [POSITION], true)
      const plan = await prepare(s, { amountUsdc: amount, tier: 'savings' })
      await quiet(() => s.w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
      return { plan, op: s.acc.ops.find((o) => o.kind === 'transfer') }
    }

    test('savings - fee (2.80): amount and fee both fit, no unwind', async () => {
      const { plan, op } = await submitted('2800000')
      expect(plan.reduce).toEqual([])
      expect(plan.fee).toEqual({ feeUsdc: '200000', requestedUsdc: '2800000', sentUsdc: '2800000' })
      expect(op?.unwind).toBeUndefined()
    })

    test('exactly savings (3.00, Max from savings): the fee comes out of it, 2.80 sent, no unwind', async () => {
      const { plan, op } = await submitted('3000000')
      expect(plan.reduce).toEqual([])
      expect(plan.fee).toEqual({ feeUsdc: '200000', requestedUsdc: '3000000', sentUsdc: '2800000' })
      expect(plan.ownerTx.summary.some((l: string) => l.includes('The fee comes out of this withdrawal'))).toBe(true)
      expect(op).toMatchObject({ amountUsdc: '2800000', feeUsdc: '200000', tier: 'savings' })
    })

    test('savings + 1 unit: refused, never unwound', async () => {
      const s = setup(1_000_000n, 2_000_000n, [POSITION], true)
      expect((await refusal(s, { amountUsdc: '3000001', tier: 'savings' })).code).toBe('SAVINGS_SHORT')
    })
  })

  test('the real op view (GET /ops): a tiered withdrawal carries tier, unwind and swapBack, with an own-<n>-transfer id', async () => {
    const s = setup(1_000_000n, 2_000_000n, [POSITION])
    const plan = await prepare(s, { amountUsdc: '3000001', tier: 'all' })
    await quiet(() => s.w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
    // Through the JSON the operator serves, as the app Worker forwards it.
    const served = JSON.parse(JSON.stringify(s.w.op.ops(ctx, null))) as { ops: Record<string, unknown>[] }
    const op = served.ops.find((o) => o.kind === 'transfer')!
    expect(op.opId).toMatch(/^own-\d+-transfer$/)
    expect(op.tier).toBe('all')
    expect(op.unwind).toEqual([{ pool: expect.any(String), tokenId: '7', bps: expect.any(Number) }])
    // This world's collect pays USDC only, so nothing is swapped back: the op says so, as the signed summary does.
    expect(plan.ownerTx.summary.some((l: string) => l.startsWith('Swap '))).toBe(false)
    expect(op.swapBack).toBeUndefined()
  })

  test('tierMeta: each swap back is stored by token and pool, each unwind by pool, tokenId and bps', () => {
    expect(tierMeta('all', [{ pos: { tokenId: 7n, pool: 'pool:WETH/USDC/3000' }, bps: 3500 }], [{ token: 'WETH', pool: 'pool:WETH/USDC/3000' }])).toEqual({
      tier: 'all',
      unwind: [{ pool: 'pool:WETH/USDC/3000', tokenId: '7', bps: 3500 }],
      swapBack: [{ token: 'WETH', pool: 'pool:WETH/USDC/3000' }],
    })
    expect(tierMeta('savings', [], [])).toEqual({ tier: 'savings' })
  })
})
