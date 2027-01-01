import { describe, expect, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import { heldOps, strategyOps } from '../../src/web/fixtures/money.ts'
import { changeStepLine, historyRows } from '../../src/web/lib/history.ts'
import { opLine } from '../../src/web/lib/ops.ts'
import { progressLine } from '../../src/web/lib/positions.ts'

// otto/mamoru#472: the history's own messages for the Stable vault, savings and bridges. Regression of #393: a vault
// deposit read "Opened USDC/cbBTC position" and a vault withdrawal "Rebalanced USDC/cbBTC".

const TX = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as `0x${string}`
const at = (min: number) => new Date(Date.parse('2026-11-29T12:00:00.000Z') + min * 60_000).toISOString()
const op = (p: Partial<OpView> & { opId: string; kind: OpView['kind'] }): OpView => ({ state: 'confirmed', updatedAt: at(0), ...p })
const VAULT = 'vault:gtUSDCp'
const rows = (ops: OpView[]) => historyRows(ops, { chainName: 'Base', now: Date.parse(at(60)) })

describe('the Stable vault (regression of #393)', () => {
  const deposit = op({ opId: 'eng-1-1-op-1-vault_deposit', kind: 'enter', step: 'vault_deposit', pool: VAULT, tokenIn: 'USDC', tokenOut: VAULT, amountIn: '40000000', txHash: TX(1), block: 10 })
  const redeem = op({ opId: 'eng-1-1-op-2-vault_redeem', kind: 'reduce', step: 'vault_redeem', pool: VAULT, tokenIn: VAULT, tokenOut: 'USDC', amountIn: '99000000000000000000', amountOut: '100000000', txHash: TX(2), block: 11 })

  test('a deposit is a Stable row that names the vault, never a pool', () => {
    const [r] = rows([deposit])
    expect(r).toMatchObject({ bucket: 'stable', text: 'Deposited 40.00 USDC into Morpho vault', detail: 'USDC vault · Morpho · Base', usdc: { amount: '40000000', sign: '' }, txHash: TX(1) })
    expect(opLine({ ...deposit, state: 'submitted' })).toBe('Depositing 40.00 USDC into Morpho vault')
  })

  test('a withdrawal from the vault names the USDC it gave, not the shares', () => {
    const [r] = rows([redeem])
    expect(r).toMatchObject({ bucket: 'stable', text: 'Took 100.00 USDC out of Morpho vault', detail: 'back to your mix', txHash: TX(2) })
    expect(opLine({ ...redeem, amountOut: undefined })).toBe('Took USDC out of Morpho vault')
  })

  test('rows stored before `step` existed are told apart by their id', () => {
    const old = [{ ...deposit, step: undefined }, { ...redeem, step: undefined, amountOut: undefined }]
    expect(old.map(opLine)).toEqual(['Deposited 40.00 USDC into Morpho vault', 'Took USDC out of Morpho vault'])
  })

  test('no vault row reads as a pool position or a rebalance', () => {
    for (const r of rows([deposit, redeem, { ...deposit, opId: 'eng-1-1-op-9-vault_deposit', step: undefined }])) {
      expect(r.text).not.toMatch(/position|Rebalanc|cbBTC/)
    }
  })

  test('the Aave vault by its protocol', () => {
    expect(opLine({ ...deposit, pool: 'vault:waBasUSDC' })).toBe('Deposited 40.00 USDC into Aave vault')
  })

  test('the status line while it runs', () => {
    expect(progressLine({ step: 'opening', pool: VAULT, since: at(0) })).toBe('Depositing USDC into Morpho vault')
    expect(progressLine({ step: 'rebalancing', pool: VAULT, since: at(0) })).toBe('Taking USDC out of Morpho vault')
    expect(progressLine({ step: 'opening', pool: 'pool:USDC/cbBTC/500', since: at(0) })).toBe('Opening USDC/cbBTC position')
  })
})

describe('savings', () => {
  const POOL = 'pool:WETH/USDC/3000'
  const harvest = op({ opId: 'eng-1-1-op-3-harvest', kind: 'reduce', step: 'harvest', pool: POOL, savingsIn: true, txHash: TX(3), block: 20, updatedAt: at(1), facts: { at: at(1), gasWei: '1', fees: [{ tokenId: '7', pool: POOL, fee0: '89000000000000', fee1: '310000', usdc: '580000' }] } })
  const sweep = op({ opId: 'eng-1-1-op-4-vault_deposit', kind: 'enter', step: 'vault_deposit', savings: true, pool: VAULT, amountIn: '580000', txHash: TX(4), block: 21, updatedAt: at(2) })

  test('harvested USDC put in the vault is a Savings row: what, from where, into which vault', () => {
    const [s, h] = rows([harvest, sweep])
    expect(s).toMatchObject({ bucket: 'savings', text: 'Sent 0.58 USDC to savings', detail: 'from USDC/WETH fees · into Morpho vault', usdc: { amount: '580000', sign: '+' }, txHash: TX(4) })
    expect(h).toMatchObject({ bucket: 'pools', text: 'Collected fees from USDC/WETH', detail: '0.31 USDC + 0.000089 WETH', usdc: { amount: '580000', sign: '+' } })
  })

  test('a sweep of fees a previous sweep already took names none of them', () => {
    const later = { ...sweep, opId: 'eng-1-1-op-5-vault_deposit', block: 30, updatedAt: at(5), txHash: TX(5) }
    expect(rows([harvest, sweep, later])[0]).toMatchObject({ text: 'Sent 0.58 USDC to savings', detail: 'from pool fees · into Morpho vault' })
  })
})

describe('between networks', () => {
  const bridge = (b: Partial<NonNullable<OpView['bridge']>>) => op({ opId: 'eng-1-1-op-6-bridge_out', kind: 'enter', step: 'bridge_out', pool: 'pool:WMON/USDC/3000', amountIn: '30000000', txHash: TX(6), block: 40, bridge: { chainId: 143, amountUsdc: '30000000', state: 'sending', ...b } })

  test('one message per step: leaving, on its way, arrived with the time it took, did not move and why', () => {
    expect(rows([bridge({ state: 'sending' })])[0]).toMatchObject({ bucket: 'networks', text: 'Moving 30.00 USDC to Monad', detail: 'leaving Base' })
    expect(rows([bridge({ state: 'burned' })])[0]).toMatchObject({ text: 'Moving 30.00 USDC to Monad', detail: 'left Base · arrives in about 20 minutes' })
    expect(rows([bridge({ state: 'burned', stuckAt: at(30) })])[0]).toMatchObject({ detail: 'left Base · taking longer than it should' })
    expect(rows([bridge({ state: 'minted', burnedAt: at(0), mintedAt: at(18) })])[0]).toMatchObject({ text: 'Moved 30.00 USDC to Monad', detail: 'arrived in 18 min · Growth bucket', usdc: { amount: '30000000', sign: '' }, txHash: TX(6) })
    expect(rows([bridge({ state: 'failed' })])[0]).toMatchObject({ text: 'Did not move 30.00 USDC to Monad', detail: 'the transfer did not go through, so your USDC stayed on Base' })
  })

  test('a bridge-out row without its progress is still a move, never "Opened … position"', () => {
    const bare = { ...bridge({}), bridge: undefined }
    expect(opLine(bare)).toBe('Moved 30.00 USDC to Monad')
    expect(rows([bare])[0]).toMatchObject({ bucket: 'networks', text: 'Moved 30.00 USDC to Monad' })
    expect(opLine({ ...bare, step: undefined })).toBe('Moved 30.00 USDC to Monad')
  })
})

describe('the account and what stays hidden', () => {
  test('a withdrawal the vault paid: one Account row, the fee and what the vault paid under it (otto/mamoru#486)', () => {
    const w = op({ opId: 'own-7-transfer', kind: 'transfer', amountUsdc: '100000000', feeUsdc: '880000', to: `0x${'7a'.repeat(20)}`, vaultOut: [{ vault: VAULT, amountUsdc: '100000000' }], txHash: TX(7), block: 50 })
    const r = rows([w])
    expect(r.map((x) => [x.bucket, x.text, x.detail])).toEqual([
      ['account', 'Withdrew 100.00 USDC to 0x7a7a…7a7a', 'Mamoru fee 0.88 USDC · took 100.00 USDC out of Morpho vault'],
    ])
    expect(r.map((x) => x.txHash)).toEqual([TX(7)])
    expect(r[0]!.usdc).toEqual({ amount: '100000000', sign: '-' })
    // otto/mamoru#326: network fees paid back go beside the fee, never in the line.
    expect(rows([{ ...w, gasPaybackUsdc: '700000' }]).map((x) => [x.text, x.detail])).toEqual([['Withdrew 100.00 USDC to 0x7a7a…7a7a', 'Mamoru fee 0.88 USDC · Network fees 0.70 USDC · took 100.00 USDC out of Morpho vault']])
    expect(rows([{ ...w, state: 'failed', code: 'OWNER_TX_FAILED' }]).map((x) => x.bucket)).toEqual(['account'])
  })

  test('swaps that adjust amounts, converts and trims are not rows; a standalone convert never reads "Rebalanced"', () => {
    const convert = op({ opId: 'eng-1-1-op-8-convert', kind: 'reduce', step: 'convert', pool: 'pool:USDC/cbBTC/500', txHash: TX(8) })
    const internal = [
      op({ opId: 'eng-1-1-op-9-enter_swap', kind: 'enter', step: 'enter_swap', pool: 'pool:USDC/cbBTC/500', tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: '1000000', txHash: TX(9) }),
      convert,
      op({ opId: 'eng-1-1-op-10-reduce', kind: 'reduce', step: 'reduce', pool: 'pool:USDC/cbBTC/500', txHash: TX(10) }),
    ]
    const shown = op({ opId: 'eng-1-1-op-11-enter_mint', kind: 'enter', step: 'enter_mint', pool: 'pool:USDC/cbBTC/500', txHash: TX(11) })
    expect(rows([...internal, shown]).map((r) => [r.bucket, r.text])).toEqual([['pools', 'Opened USDC/cbBTC position']])
    expect(opLine(convert)).toBe('Converted USDC/cbBTC tokens to USDC')
  })

  test('owner actions and deposits are Account rows, each with its transaction', () => {
    const ops = [op({ opId: 'own-1-activate', kind: 'activate', txHash: TX(12), updatedAt: at(-5) }), op({ opId: `dep-${TX(13)}-1`, kind: 'deposit', amountUsdc: '120000000', from: `0x${'7a'.repeat(20)}`, txHash: TX(13), updatedAt: at(-10) })]
    expect(rows(ops).map((r) => [r.bucket, r.text, r.detail, r.txHash])).toEqual([
      ['account', 'Mamoru started', null, TX(12)],
      ['account', 'Added 120.00 USDC from 0x7a7a…7a7a', 'Base', TX(13)],
    ])
  })
})

describe('a change of strategy (otto/mamoru#617, spec 019 S-09)', () => {
  const NOW = Date.parse(at(60))
  const of = (stage: 'running' | 'done' | 'left') => historyRows(strategyOps(stage, NOW), { chainName: 'Base', now: NOW })

  test('one new entry with its steps, none of them alone; a deposit made during the move, and what came after it, are', () => {
    const r = of('done')
    expect(r.map((x) => [x.bucket, x.text, x.detail, x.tone])).toEqual([
      ['stable', 'Deposited 25.00 USDC into Morpho vault', 'USDC vault · Morpho · Base', 'done'],
      ['account', 'Changed strategy to 100% vault', '3 steps', 'done'],
      ['account', 'Added 50.00 USDC from 0x5a7e…003f', 'Base', 'done'],
    ])
    expect(r[1]).toMatchObject({ id: 'strategy-7', usdc: null, txHash: TX(33), at: at(49) })
    expect(r[1]!.steps).toEqual(['1 of 3 · Took capital out of USDC/WETH', '2 of 3 · Swapped 0.0115 WETH to 41.19 USDC', '3 of 3 · Deposited 132.40 USDC into Morpho vault'])
  })

  test('while it runs it says so, and never how many steps are left; it keeps its id', () => {
    const [r, ...rest] = of('running')
    expect(rest).toEqual([])
    expect(r).toMatchObject({ id: 'strategy-7', text: 'Changing strategy to 100% vault', detail: '2 steps so far', tone: 'pending', txHash: TX(31) })
    expect(r!.steps).toEqual(['1 · Took capital out of USDC/WETH', '2 · Swapping 0.0115 WETH to about 41.20 USDC'])
  })

  test('one left before its end never reads as finished, and waits for nothing', () => {
    const [r, ...rest] = of('left')
    expect(rest).toEqual([])
    expect(r).toMatchObject({ id: 'strategy-7', text: 'Started changing strategy to 100% vault', detail: '2 steps', tone: 'done' })
    expect(r!.steps![0]).toBe('1 · Took capital out of USDC/WETH')
  })

  test('one step reads as one, and the other strategy by its name', () => {
    const one = op({ opId: 'eng-1-1-op-9-vault_deposit', kind: 'enter', step: 'vault_deposit', pool: VAULT, amountIn: '1000000', choice: { id: 8, strategy: 'policy', done: true } })
    expect(rows([one])[0]).toMatchObject({ text: 'Changed strategy to 70 / 30', detail: '1 step' })
  })

  test('a choice that moved nothing is an entry of its own; one with steps is only its change', () => {
    const choice = (id: number, strategy: 'vault' | 'policy', min: number) => ({ id, strategy, policyId: null, approvedAt: at(min) })
    const all = historyRows(strategyOps('done', NOW), { chainName: 'Base', now: NOW, choices: [choice(9, 'policy', 59), choice(7, 'vault', 45), choice(3, 'vault', 1)] })
    expect(all.filter((r) => r.entry.type === 'strategy').map((r) => [r.id, r.text, r.detail, r.txHash, r.tone, r.at])).toEqual([
      ['strategy-9', 'Chose 70 / 30', null, null, 'done', at(59)],
      ['strategy-7', 'Changed strategy to 100% vault', '3 steps', TX(33), 'done', at(49)],
      ['strategy-3', 'Chose 100% vault', null, null, 'done', at(1)],
    ])
    expect(historyRows([], { choices: [choice(3, 'vault', 1)] })).toHaveLength(1)
  })

  test('a step without its amounts still says what it did', () => {
    const swap = op({ opId: 'eng-1-1-op-9-enter_swap', kind: 'enter', step: 'enter_swap', pool: 'pool:USDC/cbBTC/500', tokenIn: 'cbBTC', tokenOut: 'USDC', amountIn: '1000000' })
    expect(changeStepLine(swap)).toBe('Swapped 0.01 cbBTC to USDC')
    expect(changeStepLine(op({ opId: 'eng-1-1-op-9-reduce', kind: 'reduce', step: 'reduce', state: 'submitted', pool: 'pool:USDC/cbBTC/500' }))).toBe('Taking capital out of USDC/cbBTC')
  })
})

describe('70 / 30 (otto/mamoru#618, spec 020 HB-22, spec 019 ST-15)', () => {
  const NOW = Date.parse(at(60))
  const all = historyRows(heldOps(NOW), { chainName: 'Base', now: NOW })

  test('a buy after a deposit is an entry of its own; the change is one entry whose first step is what the owner signed', () => {
    expect(all.map((r) => [r.bucket, r.text, r.tone])).toEqual([
      ['account', 'Bought 0.0003 cbBTC with 30.00 USDC', 'done'],
      ['account', 'Added 100.00 USDC from 0x5a7e…003f', 'done'],
      ['account', 'Changed strategy to 70 / 30', 'done'],
    ])
    expect(all[0]).toMatchObject({ usdc: { amount: '30000000', sign: '' }, txHash: TX(45) })
    expect(all[2]!.steps).toEqual(['1 of 3 · Approved 70 / 30', '2 of 3 · Took 2,970.00 USDC out of Morpho vault', '3 of 3 · Bought 0.0297 cbBTC with 2,970.00 USDC'])
  })

  test('a buy that failed bought nothing: no entry', () => {
    const ops = heldOps(NOW).map((o, i) => (i === 0 ? { ...o, state: 'failed' as const } : o))
    expect(historyRows(ops, { chainName: 'Base', now: NOW }).map((r) => r.text)).toEqual(all.slice(1).map((r) => r.text))
  })

  test('until the receipt is read the amount is the quote, and says about; a sale names both sides', () => {
    const buy = heldOps(NOW)[0]!
    expect(rows([{ ...buy, facts: undefined }])[0]!.text).toBe('Bought about 0.0003001 cbBTC with 30.00 USDC')
    expect(rows([{ ...buy, facts: undefined, state: 'submitted' }])[0]!).toMatchObject({ text: 'Buying about 0.0003001 cbBTC with 30.00 USDC', tone: 'pending' })
    const sale = { ...buy, tokenIn: 'cbBTC', tokenOut: 'USDC', amountIn: '30000', amountOut: '30100000', facts: undefined }
    expect(rows([sale])[0]!).toMatchObject({ text: 'Sold 0.0003 cbBTC for about 30.10 USDC', usdc: { amount: '30100000', sign: '' } })
  })

  test('the vault redeem that pays a later buy says what it is for; any other swap of the engine stays out of History', () => {
    const [buy, , , redeem] = heldOps(NOW)
    expect(rows([{ ...redeem!, choice: undefined }])[0]!).toMatchObject({ bucket: 'stable', detail: 'to buy bitcoin' })
    expect(rows([{ ...buy!, hold: undefined }])).toEqual([])
  })
})
