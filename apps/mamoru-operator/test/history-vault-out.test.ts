import { describe, expect, test } from 'bun:test'
import { conservadorLiveV8 } from '@mamoru/policy'
import { ctx, quiet, sign, TO, world } from './owner-world.ts'
import type { StoredOp } from '../src/state.ts'

// otto/mamoru#472: a withdrawal the Stable vault pays first stores what it took out of each vault, so the history can
// say it ("Took X USDC out of Morpho vault · to pay your withdrawal") instead of folding it into the withdrawal.
const VAULT = 'vault:gtUSDCp'

async function withdrawn(amount: string, vaultUsdc: bigint) {
  const w = world(1_000_000n, { v8Policy: conservadorLiveV8 })
  w.chain.deployed = true
  const op = w.op as unknown as { account: (c: typeof ctx) => { acc: { ops: StoredOp[]; policyId?: string } }; readOf: (...a: unknown[]) => Promise<Record<string, unknown>> }
  const { acc } = op.account(ctx)
  acc.policyId = conservadorLiveV8.policyId
  const read = op.readOf.bind(w.op)
  op.readOf = async (...a: unknown[]) => {
    const r = await read(...a)
    return vaultUsdc ? { ...r, vaults: [{ name: VAULT, shares: vaultUsdc * 10n ** 12n, assets: vaultUsdc, maxRedeem: vaultUsdc * 10n ** 12n, maxWithdraw: vaultUsdc }] } : r
  }
  const plan = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: amount }))).out
  await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
  return { plan, op: acc.ops.find((o) => o.kind === 'transfer') }
}

describe('a withdrawal records what it took out of the vault (otto/mamoru#472)', () => {
  test('paid partly by the vault: the vault and the USDC it gave are on the op', async () => {
    const { plan, op } = await withdrawn('3000000', 5_000_000n)
    expect(plan.ownerTx.summary.some((l: string) => l.startsWith('Take 2.00 USDC out of'))).toBe(true)
    expect(op?.vaultOut).toEqual([{ vault: VAULT, amountUsdc: '2000000' }])
  })

  test('paid from idle USDC alone: nothing is stored', async () => {
    const { op } = await withdrawn('500000', 5_000_000n)
    expect(op?.vaultOut).toBeUndefined()
  })
})
