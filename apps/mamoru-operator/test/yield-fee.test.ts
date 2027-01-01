import { describe, expect, test } from 'bun:test'
import type { StoredOp } from '../src/state.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StateStore, stampVaultFeeFrom } from '../src/state.ts'
import { YIELD_FEE_FROM, YIELD_FEE_MIN, vaultGrowth, yieldFee } from '../src/yield-fee.ts'

const fee = (usdc?: string) => ({ tokenId: '1', pool: 'pool:WETH/USDC/3000', fee0: '1', fee1: '1', ...(usdc === undefined ? {} : { usdc }) })
const harvest = (at: string, ...usdc: (string | undefined)[]): StoredOp =>
  ({ opId: `eng-${at}`, kind: 'reduce', state: 'confirmed', updatedAt: at, txHash: `0x${Buffer.from(at).toString('hex')}`, facts: { at, gasWei: '1', fees: usdc.map(fee), feeable: true } }) as StoredOp
const outOfScope = (at: string, usdc: string): StoredOp => {
  const op = harvest(at, usdc)
  delete (op.facts as { feeable?: true }).feeable
  return op
}
const withdrawal = (state: StoredOp['state'], feeUsdc?: string, txHash?: string): StoredOp =>
  ({ opId: `own-${state}-${feeUsdc}-${txHash}`, kind: 'transfer', state, updatedAt: '2026-11-06T00:00:00Z', amountUsdc: '1000000', ...(feeUsdc ? { feeUsdc } : {}), ...(txHash ? { txHash } : {}) }) as StoredOp

describe('yieldFee (otto/mamoru#371)', () => {
  test('otto/mamoru#391: the remote Safes fee base adds to the home one, and home withdrawals cover both', () => {
    const at = '2026-11-10T00:00:00.000Z'
    expect(yieldFee([harvest(at, '20000000')], undefined, undefined, 30_000_000n)).toMatchObject({ collectedUsdc: 50_000_000n, feeUsdc: 5_000_000n, owedUsdc: 5_000_000n })
    expect(yieldFee([], undefined, undefined, 30_000_000n)).toMatchObject({ collectedUsdc: 30_000_000n, owedUsdc: 3_000_000n })
    expect(yieldFee([harvest(at, '20000000'), withdrawal('confirmed', '4000000', '0x01')], undefined, undefined, 30_000_000n)).toMatchObject({ chargedUsdc: 4_000_000n, owedUsdc: 1_000_000n })
    expect(yieldFee([harvest(at, '20000000')], undefined, undefined, -5n).collectedUsdc).toBe(20_000_000n)
  })

  test('otto/mamoru#423: a collect read on several stored ops is charged once', () => {
    const retry = (i: number, txHash = '0xAB'): StoredOp =>
      ({ opId: `eng-r${i}`, kind: 'reduce', state: 'confirmed', updatedAt: '2026-11-15T21:07:00.000Z', txHash, facts: { txHash, at: '2026-11-15T21:07:00.000Z', gasWei: '1', fees: [{ ...fee('5670000'), logIndex: 121 }], feeable: true } }) as StoredOp
    const ops = [...Array.from({ length: 130 }, (_, i) => retry(i)), retry(999, '0xab')]
    expect(yieldFee(ops).collectedUsdc).toBe(5_670_000n)
    expect(yieldFee([...ops, retry(1000, '0xcd')]).collectedUsdc).toBe(11_340_000n)
  })

  test('otto/mamoru#423: an out-of-scope or unpriced copy does not hide the charged one', () => {
    const copy = (id: string, feeable: boolean, usdc?: string): StoredOp =>
      ({ opId: id, kind: 'reduce', state: 'confirmed', updatedAt: '2026-11-15T21:07:00.000Z', txHash: '0xef', facts: { txHash: '0xef', v: 2, at: '2026-11-15T21:07:00.000Z', gasWei: '1', fees: [{ ...fee(usdc), logIndex: 3 }], ...(feeable ? { feeable: true } : {}) } }) as StoredOp
    // A collect is charged only when every copy of it was read in scope: when in doubt, the owner is not charged.
    expect(yieldFee([copy('eng-a', false, '5000000'), copy('eng-b', true, '5000000')]).collectedUsdc).toBe(0n)
    expect(yieldFee([copy('eng-a', true), copy('eng-b', false, '5000000')])).toMatchObject({ collectedUsdc: 0n, unpriced: 0 })
    // An unpriced copy does not hide a priced one.
    expect(yieldFee([copy('eng-a', true), copy('eng-b', true, '5000000')])).toMatchObject({ collectedUsdc: 5_000_000n, unpriced: 0 })
    // Copies of both layouts (the receipt is being read again): nothing is charged until the re-read is done.
    const legacy = { ...copy('own-l', true, '5000000'), facts: { txHash: '0xef', at: '2026-11-15T21:07:00.000Z', gasWei: '1', fees: [fee('5000000')], feeable: true } } as StoredOp
    const current = (feeable: boolean) => ({ ...copy('eng-c', feeable, '5000000'), userOpHash: '0x01' }) as StoredOp
    expect(yieldFee([legacy, current(true)]).collectedUsdc).toBe(0n)
    expect(yieldFee([current(true)]).collectedUsdc).toBe(5_000_000n)
    // Two older-layout reads, whole and per userOp: the whole one is the read.
    const legacyOwn = { ...legacy, opId: 'eng-l2', userOpHash: '0x01' } as StoredOp
    expect(yieldFee([legacy, legacyOwn]).collectedUsdc).toBe(5_000_000n)
    expect(yieldFee([{ ...legacy, facts: { ...legacy.facts!, feeable: undefined } } as StoredOp, legacyOwn]).collectedUsdc).toBe(0n)
    // Older-layout reads of two userOps of one bundle are distinct collects; one out of scope keeps both uncharged.
    const own = (id: string, hash: string, usdc: string, feeable: boolean) => ({ ...legacy, opId: id, userOpHash: hash, facts: { ...legacy.facts!, fees: [fee(usdc)], ...(feeable ? {} : { feeable: undefined }) } }) as StoredOp
    expect(yieldFee([own('eng-u1', '0x01', '5000000', true), own('eng-u2', '0x02', '3000000', false)]).collectedUsdc).toBe(0n)
    expect(yieldFee([own('eng-u1', '0x01', '5000000', true), own('eng-u2', '0x02', '3000000', true)]).collectedUsdc).toBe(8_000_000n)
    // A collect with an unreadable time is never charged.
    expect(yieldFee([{ ...copy('eng-n', true, '5000000'), facts: { ...copy('eng-n', true, '5000000').facts!, at: 'bad' } } as StoredOp]).collectedUsdc).toBe(0n)
  })

  test('10 % of the priced yield collected since the fee started; nothing before', () => {
    const f = yieldFee([harvest('2026-11-04T23:59:59.000Z', '5000000'), harvest('2026-11-05T10:00:00.000Z', '2000000', '1000000')])
    expect(f).toEqual({ collectedUsdc: 3_000_000n, vaultGrowthUsdc: 0n, unpriced: 0, feeUsdc: 300_000n, chargedUsdc: 0n, owedUsdc: 300_000n, owedVaultUsdc: 0n, unread: [] })
  })

  test('an unpriced fee is counted as pending, not owed yet', () => {
    const f = yieldFee([harvest('2026-11-05T10:00:00.000Z', '2000000', undefined)])
    expect(f.unpriced).toBe(1)
    expect(f.owedUsdc).toBe(200_000n)
  })

  test('a withdrawal that did not fail has paid its fee; in flight counts, failed does not', () => {
    const ops = [harvest('2026-11-05T10:00:00.000Z', '3000000'), withdrawal('confirmed', '100000'), withdrawal('submitted', '50000'), withdrawal('failed', '150000')]
    const f = yieldFee(ops)
    expect(f.chargedUsdc).toBe(150_000n)
    expect(f.owedUsdc).toBe(150_000n)
  })

  test('a signed withdrawal being sent (proposed, no transaction yet) has paid: a prepare meanwhile never prices it again', () => {
    const base = harvest('2026-11-05T10:00:00.000Z', '3000000')
    expect(yieldFee([base, withdrawal('proposed', '100000')]).chargedUsdc).toBe(100_000n)
    expect(yieldFee([base, withdrawal('failed', '100000', '0xab')]).chargedUsdc).toBe(0n)
  })

  test('only yield whose facts were taken while in scope is charged: out-of-scope yield never, whenever it was', () => {
    const ops = [outOfScope('2026-11-06T10:00:00.000Z', '5000000'), harvest('2026-11-08T10:00:00.000Z', '1000000'), outOfScope('2026-11-09T10:00:00.000Z', '4000000')]
    expect(yieldFee(ops).collectedUsdc).toBe(1_000_000n)
    expect(yieldFee(ops).owedUsdc).toBe(100_000n)
  })

  test('leaving scope and coming back keeps the books right: paid fees and in-scope yield both accumulate', () => {
    // In scope: 100 collected, 10 charged. Out: 50 collected (not feeable). Back in: 50 collected -> owed 5.
    const ops = [harvest('2026-11-06T10:00:00.000Z', '100000000'), withdrawal('confirmed', '10000000'), outOfScope('2026-11-20T10:00:00.000Z', '50000000'), harvest('2027-01-02T10:00:00.000Z', '50000000')]
    expect(yieldFee(ops).owedUsdc).toBe(5_000_000n)
  })

  test('the charged fee survives a restart: what the state file keeps is what is counted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-fee-'))
    const store = new StateStore(dir)
    store.state.accounts.k = { accountKey: 'k', ops: [harvest('2026-11-05T10:00:00.000Z', '3000000'), withdrawal('confirmed', '300000')] } as never
    store.save()
    const again = new StateStore(dir)
    expect(yieldFee(again.state.accounts.k!.ops).owedUsdc).toBe(0n)
  })

  test('never below zero, and nothing under a cent', () => {
    expect(yieldFee([harvest('2026-11-05T10:00:00.000Z', '1000000'), withdrawal('confirmed', '500000')]).owedUsdc).toBe(0n)
    const tiny = yieldFee([harvest('2026-11-05T10:00:00.000Z', String(YIELD_FEE_MIN * 10n - 1n))])
    expect(tiny.feeUsdc).toBe(YIELD_FEE_MIN - 1n)
    expect(tiny.owedUsdc).toBe(0n)
  })

  test('no ops, no fee; the start is exactly YIELD_FEE_FROM', () => {
    expect(yieldFee([]).owedUsdc).toBe(0n)
    expect(yieldFee([harvest(YIELD_FEE_FROM, '1000000')]).owedUsdc).toBe(100_000n)
  })
})

import { RELAYER, TO, ctx, quiet, sign, world } from './owner-world.ts'

/** The ERC-20 transfers (recipient, amount) inside the execTransaction the relayer sent (its MultiSend payload). */
function transfers(data: string): { to: string; amount: bigint }[] {
  const out: { to: string; amount: bigint }[] = []
  // a9059cbb + 32-byte recipient + 32-byte amount, wherever they sit in the packed MultiSend payload
  for (const m of data.matchAll(/a9059cbb([0-9a-f]{64})([0-9a-f]{64})/gi)) out.push({ to: `0x${m[1]!.slice(24)}`.toLowerCase(), amount: BigInt(`0x${m[2]}`) })
  return out
}

describe('a withdrawal pays the yield fee (otto/mamoru#371)', () => {
  const owedOps = (acc: { ops: unknown[] }) =>
    acc.ops.push({ opId: 'eng-h1', kind: 'reduce', state: 'confirmed', updatedAt: '2026-11-05T10:00:00Z', txHash: '0xaa', facts: { at: '2026-11-05T10:00:00.000Z', gasWei: '1', fees: [{ tokenId: '1', pool: 'pool:WETH/USDC/3000', fee0: '1', fee1: '1', usdc: '2000000' }], feeable: true } })

  async function prepared(inScope: boolean, usdc: bigint, amount: string) {
    const w = world(usdc, { opsFlags: () => ({ yield_fee: inScope }), opsScopedFlags: () => (inScope ? { yield_fee: null } : {}) })
    w.chain.deployed = true
    // The account's state, with 2 USDC of yield collected since the fee started.
    const { acc } = (w.op as unknown as { account: (c: typeof ctx) => { acc: { ops: unknown[] } } }).account(ctx)
    owedOps(acc)
    const plan = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: amount }))).out
    await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
    const sentData = String(w.sent.at(-1)?.data ?? '')
    const op = (acc as unknown as { ops: { kind: string; amountUsdc?: string; feeUsdc?: string }[] }).ops.find((o) => o.kind === 'transfer')
    return { w, plan, sentData, op }
  }

  test('in scope: 0.2 USDC to the relayer on top of the amount, on its own summary line, recorded on the op', async () => {
    const { plan, sentData, op } = await prepared(true, 5_000_000n, '1000000')
    const t = transfers(sentData)
    expect(t).toContainEqual({ to: TO.toLowerCase(), amount: 1_000_000n })
    expect(t).toContainEqual({ to: RELAYER.toLowerCase(), amount: 200_000n })
    expect(plan.ownerTx.summary.some((l: string) => l.startsWith("Pay Mamoru's fee: 0.20 USDC to Mamoru's relayer") && l.includes('10% of the 2.00 USDC'))).toBe(true)
    expect(plan.receive).toMatchObject({ quoted: '1000000' })
    expect(op).toMatchObject({ amountUsdc: '1000000', feeUsdc: '200000' })
    expect(plan.fee).toEqual({ feeUsdc: '200000', requestedUsdc: '1000000', sentUsdc: '1000000' })
  })

  test('out of scope: no fee, nothing to the relayer', async () => {
    const { plan, sentData, op } = await prepared(false, 5_000_000n, '1000000')
    expect(op?.feeUsdc).toBeUndefined()
    expect(transfers(sentData).some((x) => x.to === RELAYER.toLowerCase())).toBe(false)
    expect(plan.ownerTx.summary.some((l: string) => l.includes("Mamoru's fee"))).toBe(false)
    expect(plan.fee).toBeUndefined()
  })

  test('the Safe cannot free amount + fee: the fee comes out of the amount, and the owner is told', async () => {
    const { plan, sentData, op } = await prepared(true, 1_000_000n, '1000000')
    const t = transfers(sentData)
    expect(op).toMatchObject({ amountUsdc: '800000', feeUsdc: '200000' })
    expect(t).toContainEqual({ to: TO.toLowerCase(), amount: 800_000n })
    expect(t).toContainEqual({ to: RELAYER.toLowerCase(), amount: 200_000n })
    expect(plan.receive).toMatchObject({ quoted: '800000' })
    expect(plan.fee).toEqual({ feeUsdc: '200000', requestedUsdc: '1000000', sentUsdc: '800000' })
    expect(plan.ownerTx.summary.some((l: string) => l.includes('The fee comes out of this withdrawal'))).toBe(true)
  })
})

describe('a row that cannot be read stops no exit (otto/mamoru#646)', () => {
  const at = '2026-11-10T00:00:00.000Z'
  const BAD = 'eng-1798599372285-3-op-12-harvest'
  type Facts = Record<string, unknown>
  /** One that collected 2 USDC, with its facts changed by hand. */
  const row = (x: Facts, op: object = {}) => ({ ...harvest(at, '2000000'), opId: BAD, txHash: '0xbad', ...op, facts: { ...harvest(at, '2000000').facts!, ...x } }) as unknown as StoredOp
  const good = harvest('2026-11-11T00:00:00.000Z', '3000000')
  const flow = (x: object) => ({ vaultFlows: [{ vault: 'v', kind: 'deposit', assets: '1', shares: '1', logIndex: 1, ...x }] })
  const shapes: [string, StoredOp][] = [
    ['no list of fees', row({ fees: undefined })],
    ['fees that are no list', row({ fees: {} })],
    ['a fee that is nothing', row({ fees: [null] })],
    ...(['x', '', '1.5', '-1', null, 7] as unknown[]).map((usdc) => [`a value of ${JSON.stringify(usdc)}`, row({ fees: [{ ...fee(), usdc }] })] as [string, StoredOp]),
    ['no time', row({ at: undefined })],
    ['a vault flow whose shares are no number', row(flow({ shares: 'x' }))],
    ['a vault flow with no assets', row(flow({ assets: undefined }))],
  ]
  test('it is left out and named, the others count, and it counts again once repaired', () => {
    for (const [name, bad] of shapes) {
      const f = yieldFee([bad, good])
      expect([name, f.collectedUsdc, f.owedUsdc, f.unread]).toEqual([name, 3_000_000n, 300_000n, [BAD]])
      // The next withdrawal paid what was owed then: what is left is that of the row.
      expect(yieldFee([row({}), good, withdrawal('confirmed', '300000', '0x01')])).toMatchObject({ owedUsdc: 200_000n, unread: [] })
    }
  })
  test('with every copy of its transaction: one of them can say that it is not to be charged', () => {
    const copy = row({}, { opId: 'eng-copy', txHash: '0xBAD' })
    expect(yieldFee([row({ fees: undefined }, {}), copy, good])).toMatchObject({ collectedUsdc: 3_000_000n, unread: [BAD] })
    // Rows with no transaction are no copies of each other.
    expect(yieldFee([row({ fees: undefined }, { txHash: undefined }), row({}, { opId: 'eng-copy', txHash: undefined }), good]).collectedUsdc).toBe(5_000_000n)
  })
  test('what a withdrawal paid still counts when its own facts cannot be read; when it is what it paid, nothing is owed', () => {
    const paid = (x: object) => ({ ...withdrawal('confirmed', '100000', '0x01'), opId: 'own-w', ...x }) as unknown as StoredOp
    expect(yieldFee([good, paid({ facts: { at, gasWei: '1' } })])).toMatchObject({ chargedUsdc: 100_000n, owedUsdc: 200_000n, unread: ['own-w'] })
    for (const x of [{ feeUsdc: 'x' }, { feeUsdc: '' }, { feeUsdc: 'x', facts: { at, gasWei: '1' } }, { feeVaultUsdc: '1.5' }]) {
      expect(yieldFee([good, paid(x)])).toMatchObject({ owedUsdc: 0n, owedVaultUsdc: 0n, unread: ['own-w'] })
    }
    // One that failed paid nothing, whatever it says.
    expect(yieldFee([good, paid({ state: 'failed', feeUsdc: 'x' })])).toMatchObject({ owedUsdc: 300_000n, unread: [] })
  })
  const at2 = '2026-11-12T00:00:00.000Z'
  const deposit = (id: string, shares: string) => ({ opId: id, kind: 'enter', state: 'confirmed', updatedAt: at2, txHash: `0x${id}`, facts: { txHash: `0x${id}`, v: 2, block: '1', at: at2, gasWei: '1', fees: [], feeable: true, vaultFlows: [{ vault: 'v', kind: 'deposit', assets: '1000000', shares, logIndex: 1 }] } }) as unknown as StoredOp
  test('a vault whose shares only that row explains is not charged', () => {
    const skipped: string[] = []
    const vault = (shares: bigint) => ({ from: YIELD_FEE_FROM, now: [{ name: 'v', shares, assets: 9_000_000n }], onSkip: (v: string, why: string) => void skipped.push(`${v} ${why}`) })
    expect(yieldFee([deposit('eng-1', '10'), deposit('eng-2', '10')], undefined, undefined, 0n, vault(20n))).toMatchObject({ vaultGrowthUsdc: 7_000_000n, unread: [] })
    expect(skipped).toEqual([])
    expect(yieldFee([deposit('eng-1', '10'), deposit('eng-2', 'x')], undefined, undefined, 0n, vault(20n))).toMatchObject({ vaultGrowthUsdc: 0n, unread: ['eng-2'] })
    expect(skipped).toEqual(['v unexplained_shares'])
  })

  /** An account in the fee's scope with these ops, and what its owner signs. */
  const owner = (ops: StoredOp[], chainId?: number) => {
    const w = world(5_000_000n, { opsFlags: () => ({ yield_fee: true }), opsScopedFlags: () => ({ yield_fee: null }), ...(chainId ? { chainId } : {}) })
    w.chain.deployed = true
    const { acc } = (w.op as unknown as { account: (c: typeof ctx) => { acc: { ops: unknown[] } } }).account(ctx)
    acc.ops.push(...structuredClone(ops))
    return { w, acc }
  }
  const whole = row({}, { txHash: 7 })
  test('the withdrawal goes, with the fee of the others, and an alert names the account and the row', async () => {
    for (const [name, bad, feeUsdc, says] of [...shapes.map(([n, o]) => [n, o, '300000', `${BAD} cannot be read and is left out`] as const), ['a transaction that is no text', whole, undefined, 'it cannot be worked out'] as const]) {
      const { w, acc } = owner([bad, good])
      const { out: plan, logged } = await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' }))
      expect([name, plan.fee?.feeUsdc]).toEqual([name, feeUsdc])
      const alerts = logged.filter((l) => l.includes('[alert]') && l.includes('yield fee'))
      expect(alerts).toEqual([expect.stringContaining(says)])
      expect(alerts[0]).toContain(ctx.accountKey.slice(0, 8))
      await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
      expect(transfers(String(w.sent.at(-1)?.data ?? ''))[0]).toEqual({ to: TO.toLowerCase(), amount: 1_000_000n })
      expect((acc.ops as StoredOp[]).find((o) => o.kind === 'transfer')?.feeUsdc).toBe(feeUsdc)
      // Said once an hour, however often it is prepared.
      expect((await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' }))).logged.filter((l) => l.includes('yield fee'))).toEqual([])
    }
  })
  test('the others count with the remote Safes and the vaults, and each row left out is named', async () => {
    const read = { ...good, facts: { ...good.facts!, txHash: good.txHash!, v: 2 } } as StoredOp
    const { w } = owner([row({ fees: undefined }), row({ fees: {} }, { opId: 'eng-worse', txHash: '0x02' }), read, deposit('eng-1', '10'), deposit('eng-2', '10')])
    const op = w.op as unknown as { remoteFeeBase: () => Promise<bigint>; readOf: (...a: unknown[]) => Promise<object> }
    const readOf = op.readOf.bind(op)
    op.readOf = async (...a) => ({ ...(await readOf(...a)), vaults: [{ name: 'v', shares: 20n, assets: 9_000_000n, maxWithdraw: 0n, maxDeposit: 0n, maxRedeem: 0n }] })
    op.remoteFeeBase = async () => 10_000_000n
    Object.assign(w.state, { vaultFeeFrom: YIELD_FEE_FROM })
    const { out: plan, logged } = await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' }))
    // A tenth of 3 collected, 10 collected elsewhere and 7 of growth.
    expect(plan.fee?.feeUsdc).toBe('2000000')
    expect(logged.filter((l) => l.includes('yield fee')).map((l) => /fee: (\S+)/.exec(l)?.[1])).toEqual([BAD, 'eng-worse'])
  })
  test('the stop goes, the same as with good rows', async () => {
    const stop = async (bad: StoredOp) => {
      const { w } = owner([bad, good])
      w.knobs.idle = { cbBTC: 5_000_000n }
      return (await quiet(() => w.op.prepareStop(ctx))).out.summary
    }
    const expected = await stop(row({}))
    for (const [name, bad] of [...shapes, ['a transaction that is no text', whole] as const]) expect([name, await stop(bad)]).toEqual([name, expected])
  })
})

describe('the real wiring (otto/mamoru#371): Operator.yieldFeeScope and op stamping', () => {
  test('an owner op recorded in scope is stamped; yieldFeeScope answers by the state key; out of scope neither', async () => {
    for (const inScope of [true, false]) {
      const w = world(5_000_000n, { opsFlags: () => ({ yield_fee: inScope }), opsScopedFlags: () => (inScope ? { yield_fee: null } : {}) })
      w.chain.deployed = true
      const plan = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' }))).out
      await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
      const [key, acc] = Object.entries(w.state.accounts)[0]!
      expect(w.op.yieldFeeScope(key)).toBe(inScope)
      expect((acc.ops.find((o) => o.kind === 'transfer') as { feeScoped?: true }).feeScoped).toBe(inScope ? true : undefined)
    }
  })
})

describe('scoped lists cover remote account keys (otto/mamoru#426)', () => {
  test('a yield_fee list naming the home key matches <home>@143, <home>@143.v4 and not another account', () => {
    const w = world(5_000_000n, { opsFlags: () => ({ yield_fee: true }), opsScopedFlags: () => ({ yield_fee: ['0xaaaa'] }) })
    const inScope = (accountKey: string) => (w.op as unknown as { inScope: (a: unknown, f: string) => boolean }).inScope({ accountKey, ctx: { address: '0x0000000000000000000000000000000000000001' } }, 'yield_fee')
    expect(inScope('0xAAAA')).toBe(true)
    expect(inScope('0xaaaa@143')).toBe(true)
    expect(inScope('0xaaaa@143.v4')).toBe(true)
    expect(inScope('0xbbbb@143')).toBe(false)
    expect(inScope('0xbbbb')).toBe(false)
  })
})

describe('vault growth in the fee (otto/mamoru#433)', () => {
  const V = 'vault:gtUSDCp'
  const FROM = '2026-11-23T00:00:00.000Z'
  let n = 0
  const flow = (kind: 'deposit' | 'withdraw', assets: bigint, shares: bigint, at: string, opts: { feeable?: boolean; tx?: string } = {}): StoredOp => {
    const txHash = opts.tx ?? `0x${(++n).toString(16).padStart(4, '0')}`
    return { opId: `eng-v${n}`, kind: 'reduce', state: 'confirmed', updatedAt: at, txHash, facts: { txHash, v: 2, at, gasWei: '1', fees: [], ...(opts.feeable === false ? {} : { feeable: true as const }), vaultFlows: [{ vault: V, kind, assets: assets.toString(), shares: shares.toString(), logIndex: 1 }] } } as StoredOp
  }
  const input = (shares: bigint, assets: bigint, from = FROM) => ({ from, now: [{ name: V, shares, assets }] })
  const D1 = '2026-11-24T00:00:00.000Z'
  const D2 = '2026-11-25T00:00:00.000Z'

  test('deposit, growth, withdrawal: 10 % of the growth', () => {
    const ops = [flow('deposit', 100_000_000n, 100_000_000n, D1)]
    // Still held: 100 USDC in, worth 120 now: growth 20, fee 2.
    expect(yieldFee(ops, undefined, undefined, 0n, input(100_000_000n, 120_000_000n))).toMatchObject({ vaultGrowthUsdc: 20_000_000n, collectedUsdc: 0n, feeUsdc: 2_000_000n, owedUsdc: 2_000_000n })
    // Redeemed whole at 120: the growth is realized, the same fee; nothing held.
    const out = [...ops, flow('withdraw', 120_000_000n, 100_000_000n, D2)]
    expect(yieldFee(out, undefined, undefined, 0n, input(0n, 0n))).toMatchObject({ vaultGrowthUsdc: 20_000_000n, feeUsdc: 2_000_000n })
    // The fee that withdrawal paid (confirmed or in flight) is not charged again.
    expect(yieldFee([...out, { ...withdrawal('submitted', '2000000'), feeVaultUsdc: '2000000' } as StoredOp], undefined, undefined, 0n, input(0n, 0n))).toMatchObject({ chargedUsdc: 2_000_000n, owedUsdc: 0n })
  })

  test('a partial redemption keeps the basis of what is left', () => {
    // 100 in for 100 shares; 40 shares redeemed for 50 (realized 10); 60 left worth 72 (unrealized 12): growth 22.
    const ops = [flow('deposit', 100_000_000n, 100_000_000n, D1), flow('withdraw', 50_000_000n, 40_000_000n, D2)]
    expect(vaultGrowth(ops, input(60_000_000n, 72_000_000n))).toBe(22_000_000n)
    // The redemption not read: the flows explain more shares than held, the history does not reconcile, nothing is charged.
    expect(vaultGrowth([ops[0]!], input(60_000_000n, 72_000_000n))).toBe(0n)
  })

  test('no double charge with collected fees: a harvest swept into the vault has its entry value as basis', () => {
    // 10 USDC of fees collected (fee 1), swept in at 10 (basis 10), still 10 a day later: no vault growth.
    const h = harvest(D1, '10000000')
    h.facts!.txHash = h.txHash
    h.facts!.v = 2
    const ops = [h, flow('deposit', 10_000_000n, 10_000_000n, D1)]
    expect(yieldFee(ops, undefined, undefined, 0n, input(10_000_000n, 10_000_000n))).toMatchObject({ collectedUsdc: 10_000_000n, vaultGrowthUsdc: 0n, feeUsdc: 1_000_000n })
    // It then grows by 1: only the growth adds to the base.
    expect(yieldFee(ops, undefined, undefined, 0n, input(10_000_000n, 11_000_000n))).toMatchObject({ vaultGrowthUsdc: 1_000_000n, feeUsdc: 1_100_000n })
  })

  test('nothing before the start, out of scope, or without a basis; never below zero', () => {
    const early = flow('deposit', 100_000_000n, 100_000_000n, '2026-11-22T00:00:00.000Z')
    expect(vaultGrowth([early], input(100_000_000n, 150_000_000n))).toBe(0n)
    expect(vaultGrowth([flow('deposit', 100_000_000n, 100_000_000n, D1, { feeable: false })], input(100_000_000n, 150_000_000n))).toBe(0n)
    // Shares held before the first flow read: their redemption realizes nothing, and the growth is not counted.
    expect(vaultGrowth([flow('withdraw', 150_000_000n, 100_000_000n, D1)], input(0n, 0n))).toBe(0n)
    expect(vaultGrowth([flow('deposit', 100_000_000n, 100_000_000n, D1)], input(150_000_000n, 300_000_000n))).toBe(0n)
    // A deposit before YIELD_FEE_FROM stays out even with an earlier start.
    expect(vaultGrowth([flow('deposit', 1n, 1n, '2026-11-04T00:00:00.000Z')], input(1n, 100n, '2026-11-01T00:00:00.000Z'))).toBe(0n)
    // A loss refunds nothing and is not netted against another vault's growth.
    expect(vaultGrowth([flow('deposit', 100_000_000n, 100_000_000n, D1)], input(100_000_000n, 90_000_000n))).toBe(0n)
    // An unreadable vault counts nothing (its unknown loss could be hiding); an absent start counts none.
    expect(vaultGrowth([flow('deposit', 100n, 100n, D1)], { from: FROM, now: [] })).toBe(0n)
    expect(vaultGrowth([flow('deposit', 100n, 100n, D1)], { from: 'bad', now: [{ name: V, shares: 100n, assets: 200n }] })).toBe(0n)
    expect(yieldFee([flow('deposit', 100n, 100n, D1)]).vaultGrowthUsdc).toBe(0n)
  })

  test('a transaction read on two stored ops counts once, and only when every copy was feeable', () => {
    const a = flow('deposit', 100_000_000n, 100_000_000n, D1, { tx: '0xaa' })
    const b = { ...flow('deposit', 100_000_000n, 100_000_000n, D1, { tx: '0xAA' }), opId: 'own-dup' } as StoredOp
    expect(vaultGrowth([a, b], input(100_000_000n, 110_000_000n))).toBe(10_000_000n)
    const c = { ...b, facts: { ...b.facts!, feeable: undefined } } as StoredOp
    expect(vaultGrowth([a, c], input(100_000_000n, 110_000_000n))).toBe(0n)
  })

  test('a redemption below the fee minimum owes nothing', () => {
    expect(yieldFee([flow('deposit', 1_000_000n, 1_000_000n, D1)], undefined, undefined, 0n, input(1_000_000n, 1_050_000n)).owedUsdc).toBe(0n)
  })

  test('review of #383: an unread or out-of-scope redemption never turns principal into growth', () => {
    const dep1 = flow('deposit', 100_000_000n, 100_000_000n, D1)
    const dep2 = flow('deposit', 200_000_000n, 100_000_000n, D2 + '')
    // Redeemed whole at 100, then 100 shares bought for 200: held 100 shares worth 200, no yield at all.
    const full = flow('withdraw', 100_000_000n, 100_000_000n, '2026-11-24T12:00:00.000Z')
    expect(vaultGrowth([dep1, full, dep2], input(100_000_000n, 200_000_000n))).toBe(0n)
    // Receipt of the redemption missing: nothing charged until it is read.
    expect(vaultGrowth([dep1, dep2], input(100_000_000n, 200_000_000n))).toBe(0n)
    const unread = { ...full, facts: undefined } as StoredOp
    expect(vaultGrowth([dep1, unread, dep2], input(100_000_000n, 200_000_000n))).toBe(0n)
    // Redemption out of the fee's scope still retires the basis.
    const outScope = flow('withdraw', 100_000_000n, 100_000_000n, '2026-11-24T12:00:00.000Z', { feeable: false })
    expect(vaultGrowth([dep1, outScope, dep2], input(100_000_000n, 200_000_000n))).toBe(0n)
    // Only the in-scope part is charged: redeem half out of scope (gain forgone), the rest grows by 10.
    const half = flow('withdraw', 60_000_000n, 50_000_000n, D2, { feeable: false })
    expect(vaultGrowth([dep1, half], input(50_000_000n, 60_000_000n))).toBe(10_000_000n)
  })

  test('review of #383: an unreadable vault never adds a fee after a loss was counted', () => {
    const ops = [flow('deposit', 100_000_000n, 100_000_000n, D1), flow('withdraw', 100_000_000n, 50_000_000n, D2)]
    expect(vaultGrowth(ops, input(50_000_000n, 25_000_000n))).toBe(25_000_000n)
    expect(vaultGrowth(ops, { from: FROM, now: [] })).toBe(0n)
  })

  test('review of #383: copies of one transaction must all be in scope', () => {
    const a = flow('deposit', 100_000_000n, 100_000_000n, D1, { tx: '0xbb' })
    const other = { ...flow('deposit', 1n, 1n, D1, { tx: '0xbb', feeable: false }), opId: 'eng-other' } as StoredOp
    other.facts!.vaultFlows = []
    expect(vaultGrowth([a], input(100_000_000n, 120_000_000n))).toBe(20_000_000n)
    expect(vaultGrowth([a, other], input(100_000_000n, 120_000_000n))).toBe(0n)
  })

  test('review of #383 round 2: shares moved in without a flow, and an out-of-scope loss', () => {
    const dep = flow('deposit', 100_000_000n, 100_000_000n, D1)
    const full = flow('withdraw', 100_000_000n, 100_000_000n, D2)
    // 100 shares transferred in afterwards, worth 200: the history does not reconcile, nothing is charged.
    expect(vaultGrowth([dep, full], input(100_000_000n, 200_000_000n))).toBe(0n)
    // 100 in; 50 shares out for 100 (+50); the other 50 fall to 25 (-25): growth 25. Redeemed out of scope at 25: still 25, not 50.
    const half = flow('withdraw', 100_000_000n, 50_000_000n, D1 + '')
    const rest = flow('withdraw', 25_000_000n, 50_000_000n, '2026-11-26T00:00:00.000Z', { feeable: false })
    expect(vaultGrowth([dep, half], input(50_000_000n, 25_000_000n))).toBe(25_000_000n)
    expect(vaultGrowth([dep, half, rest], input(0n, 0n))).toBe(50_000_000n - 25_000_000n)
  })

  test('#433: vaultFeeFrom is stamped once, on a live boot only', () => {
    const store = new StateStore(mkdtempSync(join(tmpdir(), 'vff-')))
    expect(stampVaultFeeFrom(store, false)).toBe(false)
    expect(store.state.vaultFeeFrom).toBeUndefined()
    expect(stampVaultFeeFrom(store, true, new Date('2026-11-24T10:00:00Z'))).toBe(true)
    expect(stampVaultFeeFrom(store, true, new Date('2026-12-01T00:00:00Z'))).toBe(false)
    expect(new StateStore(store.dir).state.vaultFeeFrom).toBe('2026-11-24T10:00:00.000Z')
  })

  test('#433: every skip says which vault and why; high-water keeps what was charged', () => {
    const skips: string[] = []
    const onSkip = (v: string, why: string) => skips.push(`${v}:${why}`)
    const dep = flow('deposit', 100_000_000n, 100_000_000n, D1)
    vaultGrowth([dep], { from: FROM, now: [], onSkip })
    vaultGrowth([dep], { from: FROM, now: [{ name: V, shares: 150_000_000n, assets: 1n }], onSkip })
    vaultGrowth([flow('withdraw', 1n, 5n, D1)], { from: FROM, now: [{ name: V, shares: 0n, assets: 0n }], onSkip })
    vaultGrowth([dep], { from: 'bad', now: [], onSkip })
    vaultGrowth([{ ...dep, facts: undefined } as StoredOp], { from: FROM, now: [], onSkip })
    expect(skips).toEqual([`${V}:vault_unread`, `${V}:unexplained_shares`, `${V}:unexplained_shares`, ':bad_start', ':receipts_unread'])
    // Growth fell after a fee on 20 was charged: nothing refunded, nothing new until growth passes what was charged.
    const paid = { ...withdrawal('confirmed', '2000000'), feeVaultUsdc: '2000000' } as StoredOp
    const ops = [dep, paid]
    expect(yieldFee(ops, undefined, undefined, 0n, input(100_000_000n, 110_000_000n))).toMatchObject({ owedUsdc: 0n, owedVaultUsdc: 0n })
    expect(yieldFee(ops, undefined, undefined, 0n, input(100_000_000n, 130_000_000n))).toMatchObject({ owedUsdc: 1_000_000n, owedVaultUsdc: 1_000_000n })
  })

  test('#433: a vault that drops out of reconciliation does not stall the fee on collected LP yield', () => {
    const dep = flow('deposit', 100_000_000n, 100_000_000n, D1)
    // A fee of 2 USDC was charged for vault growth of 20.
    const paid = { ...withdrawal('confirmed', '2000000'), feeVaultUsdc: '2000000' } as StoredOp
    const h = harvest(D2, '30000000')
    h.facts!.txHash = h.txHash
    h.facts!.v = 2
    const ops = [dep, paid, h]
    // The vault drops out (unread): its growth reads 0, yet the 3 USDC fee on the collected 30 is owed in full.
    const dropped = { from: FROM, now: [] as { name: string; shares: bigint; assets: bigint }[] }
    expect(yieldFee(ops, undefined, undefined, 0n, dropped)).toMatchObject({ vaultGrowthUsdc: 0n, owedUsdc: 3_000_000n, owedVaultUsdc: 0n })
    // Back, with the same growth: only the collected fee is owed; the vault part was paid.
    expect(yieldFee(ops, undefined, undefined, 0n, input(100_000_000n, 120_000_000n))).toMatchObject({ owedUsdc: 3_000_000n, owedVaultUsdc: 0n })
    // A withdrawal without a split (before the vault fee) counts as charged for collected fees.
    expect(yieldFee([h, withdrawal('confirmed', '3000000')], undefined, undefined, 0n, dropped).owedUsdc).toBe(0n)
  })
})
