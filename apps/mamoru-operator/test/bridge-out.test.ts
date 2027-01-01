import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, TransactionNotFoundError, TransactionReceiptNotFoundError } from 'viem'
import { ACROSS_SPOKE_POOL, dropsExclusivity, MAX_FILL_DEADLINE_SEC, BASE_USDC, bridgeCalls, BridgeOut, bridgeOutRelayerNeed, depositIdFrom, L1_USDC, MAX_EXCLUSIVITY_SEC, spokePoolAbi, RELAYER_DEMAND_MS, checkQuote, DAILY_BUDGET_WEI, DEPLOY_GAS, EXEC_GAS, L1_HANDLE_OPS_GAS, MAX_FEE_BPS, MAX_GAS_PRICE_WEI, type AcrossQuote, type BaseMinter } from '../src/bridge-out.ts'
import { HttpError } from '../src/operator.ts'

const NOW = 1_800_000_000
const AMOUNT = 150_000_000n
const good = (over: Partial<AcrossQuote> = {}): AcrossQuote => ({
  outputAmount: '149980866',
  totalRelayFee: { total: '19134' },
  timestamp: String(NOW - 30),
  fillDeadline: String(NOW + 4 * 3600),
  exclusiveRelayer: '0x0000000000000000000000000000000000000000',
  exclusivityDeadline: 0,
  spokePoolAddress: ACROSS_SPOKE_POOL,
  estimatedFillTimeSec: 2,
  isAmountTooLow: false,
  ...over,
})
const refused = (q: AcrossQuote) => {
  try {
    checkQuote(q, AMOUNT, NOW)
    return 'accepted'
  } catch (e) {
    return e instanceof HttpError ? `${e.code}: ${e.message}` : 'unexpected'
  }
}

describe('bridge-out quote check (#133)', () => {
  test('a normal Across quote becomes the deposit as quoted', () => {
    const d = checkQuote(good(), AMOUNT, NOW)
    expect(d).toEqual({ amount: AMOUNT, outputAmount: 149_980_866n, exclusiveRelayer: '0x0000000000000000000000000000000000000000', quoteTimestamp: NOW - 30, fillDeadline: NOW + 4 * 3600, exclusivityDeadline: 0, fillSec: 2 })
  })

  test('refuses another contract, a fee that does not match, a fee above the bound, and an output above the input', () => {
    expect(refused(good({ spokePoolAddress: '0x000000000000000000000000000000000000dEaD' }))).toContain('unexpected contract')
    expect(refused(good({ totalRelayFee: { total: '1' } }))).toContain('fee does not match')
    const over = (AMOUNT * (MAX_FEE_BPS + 1n)) / 10_000n
    expect(refused(good({ outputAmount: String(AMOUNT - over), totalRelayFee: { total: String(over) } }))).toContain('fee too high')
    expect(refused(good({ outputAmount: String(AMOUNT + 1n), totalRelayFee: { total: '-1' } }))).toContain('out of range')
  })

  test('an exclusive relayer may hold the fill for minutes; anything else in the exclusivity is dropped, not refused (#684)', () => {
    const relayer = '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0' as const
    const none = { exclusiveRelayer: '0x0000000000000000000000000000000000000000', exclusivityDeadline: 0 } as const
    const built = (over: Partial<AcrossQuote>) => {
      const d = checkQuote(good(over), AMOUNT, NOW)
      return { exclusiveRelayer: d.exclusiveRelayer, exclusivityDeadline: d.exclusivityDeadline }
    }
    // kept: a timestamp a few minutes away, before the fill deadline
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 208 })).toEqual({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 208 })
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + MAX_EXCLUSIVITY_SEC })).toEqual({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + MAX_EXCLUSIVITY_SEC })
    // dropped, the deposit goes out with no relayer and no exclusivity: a long timestamp, a long offset, an offset at all (the event would not match it),
    // as long as the fill deadline, later than it, and a value with no relayer (depositV3 reverts on that)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 4 * 3600 })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + MAX_EXCLUSIVITY_SEC + 1 })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: 3600 })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: 120 })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: 31_536_000 })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 4 * 3600 - 1, fillDeadline: String(NOW + 4 * 3600) })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 4 * 3600 })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 1800 + 5, fillDeadline: String(NOW + 1800 + 5) })).toEqual(none) // as long as the fill deadline
    expect(built({ exclusivityDeadline: 60 })).toEqual(none)
    expect(built({ exclusivityDeadline: NOW + 100 })).toEqual(none)
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: 0 })).toEqual(none)
    // a timestamp that is already past (what the contract reads as one: above a year of seconds) binds nobody: dropped
    expect(built({ exclusiveRelayer: relayer, exclusivityDeadline: 500_000_000 })).toEqual(none)
    expect(refused(good({ fillDeadline: String(NOW + 3 * 86_400) }))).toContain('fill deadline too far')
  })

  test('a quote whose exclusivity is long still meets every other limit (#684)', () => {
    const relayer = '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0' as const
    const long = { exclusiveRelayer: relayer, exclusivityDeadline: NOW + 4 * 3600 }
    expect(refused(good({ ...long }))).toBe('accepted')
    expect(refused(good({ ...long, totalRelayFee: { total: '1' } }))).toContain('fee does not match')
    const over = (AMOUNT * (MAX_FEE_BPS + 1n)) / 10_000n
    expect(refused(good({ ...long, outputAmount: String(AMOUNT - over), totalRelayFee: { total: String(over) } }))).toContain('fee too high')
    expect(refused(good({ ...long, outputAmount: String(AMOUNT + 1n), totalRelayFee: { total: '-1' } }))).toContain('out of range')
    expect(refused(good({ ...long, timestamp: String(NOW - 3600) }))).toContain('stale')
    expect(refused(good({ ...long, fillDeadline: String(NOW + 60) }))).toContain('fill deadline too close')
    expect(refused(good({ ...long, fillDeadline: String(NOW + 3 * 86_400) }))).toContain('fill deadline too far')
    expect(refused(good({ ...long, spokePoolAddress: '0x000000000000000000000000000000000000dEaD' }))).toContain('unexpected contract')
    expect(refused(good({ ...long, isAmountTooLow: true }))).toStartWith('BRIDGE_AMOUNT_TOO_LOW')
    expect(refused(good({ ...long, exclusivityDeadline: Number.NaN }))).toContain('malformed')
  })

  test('the deposit with no relayer and no exclusivity is what the SpokePool gets, and its event comes back as signed (#684)', () => {
    const relayer = '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0' as const
    const d = checkQuote(good({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 4 * 3600 }), AMOUNT, NOW)
    const safe = '0x5a7e00000000000000000000000000000000003C' as const
    const call = bridgeCalls(safe, d)[1]!
    const { args } = decodeFunctionData({ abi: spokePoolAbi, data: call.data }) as unknown as { args: readonly unknown[] }
    expect(args[7]).toBe('0x0000000000000000000000000000000000000000') // exclusiveRelayer
    expect(args[10]).toBe(0) // exclusivityParameter
    const word = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}` as const
    const ev = spokePoolAbi.find((x) => x.type === 'event' && x.name === 'FundsDeposited') as unknown as { inputs: { name: string; type: string; indexed?: boolean }[] }
    const event = (relayerWord: string) => {
      const values: Record<string, unknown> = { inputToken: word(L1_USDC), outputToken: word(BASE_USDC), inputAmount: d.amount, outputAmount: d.outputAmount, quoteTimestamp: d.quoteTimestamp, fillDeadline: d.fillDeadline, exclusivityDeadline: 0, depositor: word(safe), recipient: word(safe), exclusiveRelayer: relayerWord, message: '0x' }
      const plain = ev.inputs.filter((i) => !i.indexed)
      return {
        address: ACROSS_SPOKE_POOL,
        topics: encodeEventTopics({ abi: spokePoolAbi, eventName: 'FundsDeposited', args: { destinationChainId: 8453n, depositId: 7n, depositor: word(safe) } }),
        data: encodeAbiParameters(plain as never, plain.map((i) => values[i.name]) as never),
      }
    }
    expect(depositIdFrom({ logs: [event(word('0x0000000000000000000000000000000000000000')) as never] }, safe, d)).toBe('7')
    // the same event with the relayer the quote named is not the deposit that was signed
    expect(depositIdFrom({ logs: [event(word(relayer)) as never] }, safe, d)).toBeNull()
  })

  test('a quote dated ahead of now is refused, even by a second; the age limit holds on the other side (#684)', () => {
    // depositV3 reverts when the block's time is before the quote's timestamp
    expect(refused(good({ timestamp: String(NOW) }))).toBe('accepted')
    expect(refused(good({ timestamp: String(NOW + 1) }))).toContain('future')
    expect(refused(good({ timestamp: String(NOW + 600) }))).toContain('future')
    expect(refused(good({ timestamp: String(NOW - 600) }))).toBe('accepted')
    expect(refused(good({ timestamp: String(NOW - 601) }))).toContain('stale')
  })

  test('the fill deadline is bounded by the SpokePool own limit, 21,600 s: one second more would revert on chain (#684)', () => {
    expect(MAX_FILL_DEADLINE_SEC).toBe(21_600)
    expect(refused(good({ fillDeadline: String(NOW + 21_600) }))).toBe('accepted')
    expect(refused(good({ fillDeadline: String(NOW + 21_601) }))).toContain('fill deadline too far')
  })

  test('a dropped exclusivity leaves no estimate of the fill time, a kept one keeps it (#684)', () => {
    const relayer = '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0'
    const keptQ = good({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 300, estimatedFillTimeSec: 9 })
    const droppedQ = good({ exclusiveRelayer: relayer, exclusivityDeadline: NOW + 4 * 3600, estimatedFillTimeSec: 9 })
    expect(dropsExclusivity(keptQ, NOW)).toBe(false)
    expect(checkQuote(keptQ, AMOUNT, NOW).fillSec).toBe(9)
    expect(dropsExclusivity(droppedQ, NOW)).toBe(true)
    expect(checkQuote(droppedQ, AMOUNT, NOW).fillSec).toBe(0)
    expect(dropsExclusivity(good({ estimatedFillTimeSec: 9 }), NOW)).toBe(false)
    expect(checkQuote(good({ estimatedFillTimeSec: 9 }), AMOUNT, NOW).fillSec).toBe(9)
  })

  test('refuses a stale quote, a close fill deadline, malformed fields, and an amount Across calls too low', () => {
    expect(refused(good({ timestamp: String(NOW - 3600) }))).toContain('stale')
    expect(refused(good({ fillDeadline: String(NOW + 60) }))).toContain('fill deadline too close')
    expect(refused(good({ exclusiveRelayer: 'nope' }))).toContain('malformed')
    expect(refused(good({ outputAmount: 'x' }))).toContain('malformed')
    expect(refused(good({ isAmountTooLow: true }))).toStartWith('BRIDGE_AMOUNT_TOO_LOW')
  })
})

describe('the operator bundler guard (#180)', () => {
  const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  type Hex = `0x${string}`
  const K1 = `0x${'01'.repeat(32)}` as Hex
  const K2 = `0x${'02'.repeat(32)}` as Hex
  const T1 = `0x${'a1'.repeat(32)}` as Hex
  const route = (id: string, userOpHash: Hex) => ({ id, safe: '0x0000000000000000000000000000000000000aaa', safeNonce: '0', fromBlock: '0', state: 'sending', amountUsdc: '1', outputUsdc: '1', userOpHash, at: new Date().toISOString() })
  const make = (o: { now?: () => number; dir?: string; chain?: Partial<Record<string, unknown>> } = {}) => {
    const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'mamoru-guard-'))
    if (!o.dir) writeFileSync(join(dir, 'bridge-out.json'), JSON.stringify({ routes: { a: route('r1', K1), b: route('r2', K2) }, spent: { day: '', wei: '0' }, moves: {} }))
    const notFound = async ({ hash }: { hash: Hex }) => {
      throw new TransactionReceiptNotFoundError({ hash })
    }
    const l1 = { getGasPrice: async () => 1_000_000_000n, getBalance: async () => 10n ** 18n, getTransactionReceipt: notFound, getTransaction: async ({ hash }: { hash: Hex }) => Promise.reject(new TransactionNotFoundError({ hash })), getTransactionCount: async () => 0, ...o.chain } as unknown as import('viem').PublicClient
    const relayer = { address: '0x0000000000000000000000000000000000000001' as const, send: async () => Promise.reject(new Error('unused')) }
    const bo = new BridgeOut(l1, relayer, dir, fetch, o.now ?? Date.now, undefined, () => true)
    const j = () => JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8'))
    return { bo, dir, spent: () => BigInt(j().spent.wei), reserved: () => j().reservations ?? {} }
  }

  test('fronts gas only for a userOp of a move under way, one bundle at a time', async () => {
    const { bo } = make()
    const g = bo.bundlerGuard()
    await expect(g.before(`0x${'09'.repeat(32)}`, 1_400_000n)).rejects.toThrow('no move under way')
    await g.before(K1, 1_400_000n)
    await expect(g.before(K2, 1_400_000n)).rejects.toThrow('another bundle is in flight')
  })

  test('reservations are per userOp: a failed signed send of one never clears another; unsigned ones go back', async () => {
    const { bo, reserved } = make()
    const g = bo.bundlerGuard()
    await g.before(K1, 1_400_000n)
    g.sending(K1, 3_000_000_000_000_000n, 1_400_000n)
    g.sent(K1, T1, 7)
    g.failed(K1, true)
    await g.before(K2, 1_000_000n)
    g.failed(K2, false)
    expect(Object.keys(reserved())).toEqual([K1])
    expect(reserved()[K1]).toMatchObject({ wei: '3000000000000000', tx: T1, nonce: 7 })
    // The held 0.003 ETH counts against the budget: a second bundle bound of 0.0028 ETH is refused before any send.
    await expect(g.before(K2, 1_400_000n)).rejects.toThrow('paused for today')
  })

  test('a held reservation is released only on proof: a node error changes nothing; a taken nonce with no receipt and no transaction, seen twice 30 min apart, settles 0', async () => {
    let receiptMode: 'error' | 'none' = 'error'
    let count = 5
    let clock = Date.parse('2026-10-20T10:00:00Z')
    const { bo, dir, reserved, spent } = make({
      now: () => clock,
      chain: {
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          if (receiptMode === 'error') throw new Error('node down')
          throw new TransactionReceiptNotFoundError({ hash })
        },
        getTransactionCount: async () => count,
      },
    })
    const g = bo.bundlerGuard()
    await g.before(K1, 1_000_000n)
    g.sending(K1, 2_000_000_000_000_000n, 1_000_000n)
    g.sent(K1, T1, 7)
    g.failed(K1, true)
    count = 8
    await bo.tick()
    expect(Object.keys(reserved())).toEqual([K1])
    receiptMode = 'none'
    await bo.tick()
    expect(reserved()[K1]?.goneAt).toBeDefined()
    clock += 10 * 60_000
    await bo.tick()
    expect(Object.keys(reserved())).toEqual([K1])
    clock += 25 * 60_000
    await bo.tick()
    expect(reserved()).toEqual({})
    expect(spent()).toBe(0n)
    // A restart keeps a signed reservation and drops one that was never signed.
    const { bo: b2, reserved: r2 } = make({ dir, now: () => clock })
    const g2 = b2.bundlerGuard()
    await g2.before(K2, 1_000_000n)
    expect(Object.keys(r2())).toEqual([K2])
    expect(Object.keys(make({ dir }).reserved())).toEqual([])
  })

  test('after(): cost minus refund, never below zero; across midnight the reservation still counts until settled', async () => {
    let clock = Date.parse('2026-10-18T23:59:50Z')
    const { bo, spent, reserved } = make({ now: () => clock })
    const g = bo.bundlerGuard()
    await g.before(K1, 1_000_000n)
    g.sending(K1, 4_000_000_000_000_000n, 1_000_000n)
    clock = Date.parse('2026-10-19T00:00:10Z')
    await expect(g.before(K2, 1_000_000n)).rejects.toThrow()
    g.after(K1, 1_000n, 900n)
    expect(spent()).toBe(100n)
    expect(reserved()).toEqual({})
    expect(() => g.sending(K2, DAILY_BUDGET_WEI + 1n, 1_000_000n)).toThrow('budget')
  })
})

describe('the CCTP mint on Base (#180): replayed attestations and the admission-day budget', async () => {
  const { mkdtempSync, readFileSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  const { concat, keccak256, pad, toHex } = await import('viem')
  const { generatePrivateKey, privateKeyToAccount } = await import('viem/accounts')
  const { cctpMessageKey, TOKEN_MESSENGER_V2 } = await import('../src/cctp.ts')
  const { L1_USDC, MINT_BUDGET_WEI } = await import('../src/bridge-out.ts')
  type Hex = `0x${string}`
  const SAFE = '0x0000000000000000000000000000000000000aaa' as const
  const AMT = 146_930_000n
  const attester = privateKeyToAccount(generatePrivateKey())
  const u = (v: bigint | number, n: number) => pad(toHex(v), { size: n })
  /** A MessageV2 + BurnMessageV2 of this Safe's burn, as Circle attests it (nonce and executed fields filled in). */
  const message = (nonce: bigint, maxFee: bigint): Hex =>
    concat([
      u(1, 4), u(0, 4), u(6, 4), u(nonce, 32), pad(TOKEN_MESSENGER_V2, { size: 32 }), pad(TOKEN_MESSENGER_V2, { size: 32 }), u(0, 32), u(2000, 4), u(2000, 4),
      u(1, 4), pad(L1_USDC, { size: 32 }), pad(SAFE, { size: 32 }), u(AMT, 32), pad(SAFE, { size: 32 }), u(maxFee, 32), u(0, 32), u(0, 32),
    ])
  const attest = async (m: Hex) => ({ message: m, attestation: await attester.sign({ hash: keccak256(m) }) })
  const day = (d: string) => Date.parse(`${d}Z`)

  const make = (o: { across?: (over: object) => object; acrossAt?: () => void; noCctp?: boolean; iris: Record<string, { message: Hex; attestation: Hex }[]>; used?: Set<string>; now: () => number; send?: (onSending: (w: bigint, p: bigint) => void) => Promise<void>; journal?: object; l1Fee?: unknown }) => {
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-mint-'))
    if (o.journal) writeFileSync(join(dir, 'bridge-out.json'), JSON.stringify({ routes: {}, spent: { day: '', wei: '0' }, moves: {}, ...o.journal }))
    const used = o.used ?? new Set<string>()
    const sent: Hex[] = []
    const client = {
      getGasPrice: async () => 100_000_000n,
      getTransactionReceipt: async () => null,
      readContract: async ({ functionName, args }: { functionName: string; args?: unknown[] }) => {
        if (functionName === 'signatureThreshold') return 1n
        if (functionName === 'isEnabledAttester') return (args![0] as string).toLowerCase() === attester.address.toLowerCase()
        if (functionName === 'usedNonces') return used.has((args![0] as string).toLowerCase()) ? 1n : 0n
        throw new Error(functionName)
      },
    } as unknown as import('viem').PublicClient
    let n = 0
    const relayer = {
      address: '0x0000000000000000000000000000000000000002' as const,
      send: async (tx: { data?: Hex }, _onSent?: unknown, onSending?: (w: bigint, signed: { hash: Hex; nonce: number; maxFeePerGas: bigint }) => void, onSigned?: (h: Hex, nonce: number) => void) => {
        const hash = u(++n, 32)
        // As the Relayer: the bound, then the signed transaction's hash, nonce and fee cap, before the broadcast.
        const bound = (w: bigint, p: bigint) => onSending!(w, { hash, nonce: n, maxFeePerGas: p })
        if (o.send) await o.send(bound)
        else bound(MINT_BUDGET_WEI / 100n, 1_000_000_000n)
        onSigned!(hash, n)
        sent.push(tx.data!)
        return { hash, receipt: { status: 'success', gasUsed: 150_000n, effectiveGasPrice: 100_000_000n, logs: [], ...(o.l1Fee !== undefined ? { l1Fee: o.l1Fee } : {}) } }
      },
    }
    const fetcher = async (url: string) => {
      const tx = new URL(url).searchParams.get('transactionHash')
      if (tx) return new Response(JSON.stringify({ messages: (o.iris[tx] ?? []).map((a) => ({ status: 'complete', ...a })) }))
      if (url.includes('/suggested-fees') && o.across) {
        o.acrossAt?.()
        return new Response(JSON.stringify(o.across({})))
      }
      if (url.includes('/v2/burn/USDC/fees/') && !o.noCctp) return new Response(JSON.stringify([{ finalityThreshold: 2000, minimumFee: 0 }]))
      return new Response('no', { status: 500 })
    }
    const bo = new BridgeOut({} as import('viem').PublicClient, { address: relayer.address, send: async () => Promise.reject(new Error('unused')) }, dir, fetcher as typeof fetch, o.now, undefined, () => true, null, { client, relayer: relayer as unknown as BaseMinter['relayer'] })
    const j = () => JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8'))
    const priv = bo as unknown as { cctpMint(k: string, r: object): Promise<void>; pickLeg(a: bigint, k: string): Promise<{ bridge: string; drop?: string; burn?: { maxFee: bigint } }> }
    return { bo, priv, sent, j }
  }
  const route = (id: string, l1Tx: Hex, maxFee: bigint) => ({ id, safe: SAFE, safeNonce: '0', fromBlock: '0', state: 'deposited', bridge: 'cctp', amountUsdc: AMT.toString(), outputUsdc: AMT.toString(), l1Tx, cctp: { maxFee: maxFee.toString(), minFinality: 2000, message: cctpMessageKey(message(0n, maxFee)) }, at: new Date(0).toISOString() })

  test('astra P1 (b0cd2d9): no later burn of the account reuses an earlier (amount, maxFee), so an old genuine attestation never matches it', async () => {
    const all = Array.from({ length: 999 }, (_, i) => `${AMT}:${i + 1}`)
    // 998 tags used: the picker takes the one left; all 999 used: CCTP is not offered for that amount.
    const left = make({ iris: {}, now: () => day('2026-10-20T10:00:00'), journal: { cctpBurns: { a: all.filter((t) => t !== `${AMT}:417`) } } })
    const leg = await left.priv.pickLeg(AMT, 'a')
    expect(leg.bridge).toBe('cctp')
    expect(leg.burn?.maxFee).toBe(417n)
    const none = make({ iris: {}, now: () => day('2026-10-20T10:00:00'), journal: { cctpBurns: { a: all } } })
    await expect(none.priv.pickLeg(AMT, 'a')).rejects.toThrow()
  })

  describe('the leg the operator picks when Across dropped the exclusivity (#684)', () => {
    const T = 1_800_000_000
    const RELAYER = '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0'
    // Across pays out the whole amount (no fee), better than CCTP's tagged output, so on price alone Across wins
    const quote = (over: object, ts = T) => () => ({
      outputAmount: AMT.toString(), totalRelayFee: { total: '0' }, timestamp: String(ts), fillDeadline: String(T + 4 * 3600),
      exclusiveRelayer: '0x0000000000000000000000000000000000000000', exclusivityDeadline: 0, spokePoolAddress: ACROSS_SPOKE_POOL, estimatedFillTimeSec: 3, isAmountTooLow: false, ...over,
    })
    const pick = (over: object, o: { noCctp?: boolean; ts?: number; now?: () => number; acrossAt?: () => void } = {}) =>
      make({ iris: {}, now: o.now ?? (() => T * 1000), noCctp: o.noCctp, acrossAt: o.acrossAt, across: quote(over, o.ts) }).priv.pickLeg(AMT, 'a')

    test('no exclusivity, or one kept: Across wins on price', async () => {
      expect((await pick({})).bridge).toBe('across')
      const kept = await pick({ exclusiveRelayer: RELAYER, exclusivityDeadline: T + 300 })
      expect(kept.bridge).toBe('across')
      expect(kept.drop).toBeUndefined()
    })

    test('a dropped exclusivity does not beat CCTP; Across is for when CCTP cannot carry the move', async () => {
      const far = { exclusiveRelayer: RELAYER, exclusivityDeadline: T + 4 * 3600 }
      // picking a leg writes nothing to the log: the line belongs to the send, with the move's id, so a quote nobody signs leaves none
      const logged: string[] = []
      const was = console.log
      console.log = (...a: unknown[]) => void logged.push(a.join(' '))
      try {
        expect((await pick(far)).bridge).toBe('cctp')
      } finally {
        console.log = was
      }
      expect(logged.filter((l) => l.includes('exclusivity dropped'))).toEqual([])
      const only = await pick(far, { noCctp: true })
      expect(only.bridge).toBe('across')
      expect(only.drop).toContain('exclusivity dropped')
      expect(only.drop).not.toMatch(/0x/i)
      // a dropped offset, as Across sends some
      expect((await pick({ exclusiveRelayer: RELAYER, exclusivityDeadline: 10 })).bridge).toBe('cctp')
    })

    test('the clock is read after the quote came: the same quote gives the same deposit here and in prepare', async () => {
      let t = T * 1000
      // dated 20 s after the clock at the start; the answer takes 20 s
      const leg = await pick({}, { ts: T + 20, now: () => t, acrossAt: () => void (t += 20_000) })
      expect(leg.bridge).toBe('across')
      // not waited for: a quote dated 20 s ahead of the clock at the time it is read is refused (CCTP carries the move)
      expect((await pick({}, { ts: T + 20 })).bridge).toBe('cctp')
    })
  })

  test('astra P1 (b0cd2d9): an old authentic attestation, its nonce used on Base, never completes a new burn of the same account and amount', async () => {
    const T1 = u(0xb1, 32)
    const T2 = u(0xb2, 32)
    const N1 = 0x1111n
    const first = await attest(message(N1, 7n))
    const used = new Set<string>()
    const iris: Record<string, { message: Hex; attestation: Hex }[]> = { [T1]: [first] }
    const { priv, sent, j } = make({ iris, used, now: () => day('2026-10-20T10:00:00') })
    // The first move mints and its nonce is recorded.
    const r1 = route('r1', T1, 7n)
    await priv.cctpMint('a', r1)
    expect((r1 as { state: string }).state).toBe('filled')
    expect(sent.length).toBe(1)
    used.add(u(N1, 32).toLowerCase())
    // A second burn: Iris answers for it with the first burn's genuine attestation (nonce used on Base).
    iris[T2] = [first]
    const r2 = route('r2', T2, 8n)
    await priv.cctpMint('a', r2)
    expect((r2 as { state: string }).state).toBe('deposited')
    expect(sent.length).toBe(1)
    // Even a route whose message key equals the first burn's (a journal from before the tags): the completed nonce
    // is the second lock, nothing is filled and nothing is sent.
    const r3 = route('r3', T2, 7n)
    await priv.cctpMint('a', r3)
    expect((r3 as { state: string }).state).toBe('deposited')
    expect(sent.length).toBe(1)
    expect(j().cctpNonces.a).toEqual([u(N1, 32).toLowerCase()])
    // ... and a raw message with nonce zero (Base marks it used at init) is never taken as minted.
    iris[T2] = [await attest(message(0n, 8n))]
    await priv.cctpMint('a', r2)
    expect((r2 as { state: string }).state).toBe('deposited')
    expect(sent.length).toBe(1)
  })

  test('astra P1 (b0cd2d9): a mint queued across midnight is held to the day it was admitted on, signed bound included', async () => {
    let clock = day('2026-10-20T23:59:59')
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let calls = 0
    const TA = u(0xa1, 32)
    const TB = u(0xa2, 32)
    const SAFE_B = SAFE
    const iris = { [TA]: [await attest(message(0x21n, 11n))], [TB]: [await attest(message(0x22n, 12n))] }
    const { priv, sent, j } = make({
      iris,
      now: () => clock,
      send: async (onSending) => {
        // The first mint waits behind the shared Base relayer; at signing its bound (0.003 ETH) is above the
        // 0.002 ETH day budget it was admitted on. The second, admitted after midnight, signs a small bound.
        if (++calls === 1) {
          await gate
          onSending(3_000_000_000_000_000n, 1_000_000_000n)
        } else onSending(6_000_000_000_000n, 1_000_000_000n)
      },
    })
    const a = priv.cctpMint('a', route('ra', TA, 11n))
    await new Promise((r) => setTimeout(r, 5))
    clock = day('2026-10-21T00:00:05')
    await priv.cctpMint('b', { ...route('rb', TB, 12n), safe: SAFE_B })
    release()
    await a
    // Only the second mint went out; the first was stopped before the broadcast and its day got everything back.
    expect(sent.length).toBe(1)
    const days = j().mintDays
    expect(days['2026-10-20']).toEqual({ n: 0, wei: '0' })
    expect(days['2026-10-21'].n).toBe(1)
    expect(BigInt(days['2026-10-21'].wei)).toBeLessThan(MINT_BUDGET_WEI)
  })
  test('opus P1 (55be0fb): the receipt charge parses l1Fee as the node sends it (hex string) and never zeroes the day', async () => {
    const TA = u(0xc1, 32)
    const TB = u(0xc2, 32)
    const iris = { [TA]: [await attest(message(0x31n, 21n))], [TB]: [await attest(message(0x32n, 22n))] }
    const { priv, sent, j } = make({ iris, now: () => day('2026-10-21T12:00:00'), l1Fee: '0x5af3107a4000' })
    await priv.cctpMint('a', route('ra', TA, 21n))
    await priv.cctpMint('b', route('rb', TB, 22n))
    expect(sent.length).toBe(2)
    // Two mints, each 150k gas at 0.1 gwei plus an L1 data fee of 0x5af3107a4000 wei: both stay on the day.
    const each = 150_000n * 100_000_000n + 0x5af3107a4000n
    expect(j().mintDays['2026-10-21']).toEqual({ n: 2, wei: (2n * each).toString() })
  })
  test('sol P2 (b29179d): a mint signed above the 2 gwei Base ceiling is stopped before the broadcast (signed.maxFeePerGas)', async () => {
    const TA = u(0xd1, 32)
    const iris = { [TA]: [await attest(message(0x41n, 31n))] }
    const { priv, sent, j } = make({ iris, now: () => day('2026-10-21T12:00:00'), send: async (onSending) => onSending(1_000_000_000_000n, 2_000_000_001n) })
    const r = route('ra', TA, 31n)
    await priv.cctpMint('a', r)
    expect(sent.length).toBe(0)
    expect((r as { state: string }).state).toBe('deposited')
    expect(j().mintDays['2026-10-21']).toEqual({ n: 0, wei: '0' })
  })
})

describe('convert reconciliation at a stale head (otto/mamoru#285)', () => {
  const { mkdtempSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  type Hex = `0x${string}`
  const T0 = 1_800_000_000n
  const convert = {
    id: 'c1',
    safe: '0x0000000000000000000000000000000000000aaa',
    safeNonce: '0',
    safeTxHash: `0x${'c1'.repeat(32)}`,
    fromBlock: '100',
    state: 'unconfirmed',
    execStarted: true,
    ethWei: '1',
    minUsdc: '1',
    at: '2026-10-20T09:00:00.000Z',
  }
  let blocksRead = 0
  const status = async (headTime: bigint, o: { signed?: string; nonce?: bigint; finalized?: bigint } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-convert-'))
    writeFileSync(join(dir, 'bridge-out.json'), JSON.stringify({ routes: {}, spent: { day: '', wei: '0' }, moves: {}, converts: { a: { ...convert, safeNonce: o.signed ?? '0' } } }))
    const l1 = {
      getBlockNumber: async () => 105n,
      // By default a node behind: the Safe looks undeployed and no log is there yet.
      getCode: async () => (o.nonce === undefined ? '0x' : '0x60'),
      readContract: async () => o.nonce,
      getLogs: async () => [],
      getBlock: async ({ blockNumber, blockTag }: { blockNumber?: bigint; blockTag?: string }) =>
        blockTag === 'finalized' ? { number: o.finalized ?? 105n, timestamp: headTime } : (blocksRead++, { number: blockNumber, timestamp: blockNumber === 100n ? T0 : headTime }),
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => Promise.reject(new TransactionReceiptNotFoundError({ hash })),
    } as unknown as import('viem').PublicClient
    const relayer = { address: '0x0000000000000000000000000000000000000001' as const, send: async () => Promise.reject(new Error('unused')) }
    const bo = new BridgeOut(l1, relayer, dir, fetch, () => Date.parse('2026-10-20T10:00:00Z'), undefined, () => true)
    return ((await (bo as unknown as { convertStatus: (k: string) => Promise<{ state: string } | null> }).convertStatus('a')) ?? { state: 'none' }).state
  }

  test('an unspent nonce and no execution before the swap deadline stays unconfirmed', async () => {
    blocksRead = 0
    expect(await status(T0 + 60n)).toBe('unconfirmed')
    // It reached the deadline check (not an early return or a swallowed error).
    expect(blocksRead).toBe(2)
  })

  test('the same past the swap deadline, at the finalized block, is failed', async () => {
    expect(await status(T0 + 3_600n)).toBe('failed')
  })

  test('a finalized nonce below the signed one proves nothing: unconfirmed, even past the deadline', async () => {
    expect(await status(T0 + 3_600n, { signed: '1', nonce: 0n })).toBe('unconfirmed')
  })

  test('a finalized block before the send proves nothing: unconfirmed', async () => {
    expect(await status(T0 + 3_600n, { finalized: 99n })).toBe('unconfirmed')
  })

  test('a finalized nonce above the signed one with no execution of it is failed (another transaction took it)', async () => {
    expect(await status(T0 + 60n, { signed: '1', nonce: 2n })).toBe('failed')
  })
})

describe('convert and move: started only once the owner transaction is signed (otto/mamoru#339)', () => {
  const { mkdtempSync, readFileSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  type Hex = `0x${string}`
  const SAFE = '0x0000000000000000000000000000000000000aaa' as const
  const run = async (o: { gasPrice: bigint; send: (onSigned?: (h: Hex, n: number) => void) => Promise<never> }) => {
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-convert-send-'))
    const l1 = {
      getBalance: async () => 10n ** 18n,
      getCode: async () => '0x60',
      readContract: async () => 0n,
      getBlockNumber: async () => 100n,
      getGasPrice: async () => o.gasPrice,
      call: async () => ({ data: `0x${'1'.padStart(64, '0')}` }),
    } as unknown as import('viem').PublicClient
    const sent: number[] = []
    const relayer = {
      address: '0x0000000000000000000000000000000000000001' as const,
      send: (_tx: unknown, _onSent?: unknown, _onSending?: unknown, onSigned?: (h: Hex, n: number) => void) => (sent.push(1), o.send(onSigned)),
    }
    const bo = new BridgeOut(l1, relayer, dir, fetch, () => Date.parse('2026-10-20T10:00:00Z'), undefined, () => true)
    const p = { prepareId: 'p1', accountKey: 'a', live: { safe: SAFE }, tx: { to: SAFE, value: 0n, data: '0x', operation: 0, nonce: 0n }, safeTxHash: `0x${'c1'.repeat(32)}`, amountIn: 10n ** 18n, minOut: 1n, deployed: true, expires: 0 }
    let error: unknown
    try {
      await (bo as unknown as { sendConvert: (c: unknown, p: unknown, s: Hex) => Promise<unknown> }).sendConvert({ accountKey: 'a' }, p, '0x')
    } catch (e) {
      error = e
    }
    const stored = JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8')).converts.a as { state: string; execStarted?: boolean }
    return { stored, sent: sent.length, error }
  }

  test('a refusal before the send (gas price) leaves the conversion failed, never unconfirmed', async () => {
    const r = await run({ gasPrice: 10n ** 12n, send: () => Promise.reject(new Error('unreachable')) })
    expect(r.sent).toBe(0)
    expect(r.stored.state).toBe('failed')
    expect(r.stored.execStarted).toBeUndefined()
    expect((r.error as HttpError).code).toBe('CONVERT_FAILED')
  })

  test('a send that fails after the transaction was signed stays unconfirmed', async () => {
    const r = await run({
      gasPrice: 1n,
      send: (onSigned) => {
        onSigned?.(`0x${'ab'.repeat(32)}`, 0)
        return Promise.reject(new Error('provider dropped the connection'))
      },
    })
    expect(r.sent).toBe(1)
    expect(r.stored.state).toBe('unconfirmed')
    expect(r.stored.execStarted).toBe(true)
    expect(r.error).toBeUndefined()
  })
})

describe('the line of a dropped exclusivity is written once the send was taken, with the move id (otto/mamoru#684)', () => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  type Hex = `0x${string}`
  const SAFE = '0x0000000000000000000000000000000000000aaa' as const
  const DROP = 'exclusivity dropped: the quote asked an exclusive window of 7119 s'
  const lines = async (f: () => Promise<unknown>) => {
    const logged: string[] = []
    const was = console.log
    console.log = (...a: unknown[]) => void logged.push(a.join(' '))
    try {
      await f().catch(() => undefined)
    } finally {
      console.log = was
    }
    return logged.filter((l) => l.includes('exclusivity dropped'))
  }
  const l1 = (gasPrice: bigint) =>
    ({
      getBalance: async () => 10n ** 18n,
      getCode: async () => '0x60',
      readContract: async () => 0n,
      getBlockNumber: async () => 100n,
      getGasPrice: async () => gasPrice,
      call: async () => ({ data: `0x${'1'.padStart(64, '0')}` }),
    }) as unknown as import('viem').PublicClient
  const deposit = { amount: 0n, outputAmount: 0n, exclusiveRelayer: '0x0000000000000000000000000000000000000000' as const, quoteTimestamp: 0, fillDeadline: 0, exclusivityDeadline: 0, fillSec: 0 }
  const prepared = (id: string) => ({ prepareId: id, accountKey: 'a', live: { safe: SAFE }, tx: { to: SAFE, value: 0n, data: '0x', operation: 0, nonce: 0n }, safeTxHash: `0x${'c1'.repeat(32)}`, deposit, deployed: true, expires: Date.now() + 60_000, drop: DROP })

  describe('Mamoru pays the gas', () => {
    const run = (id: string, gasPrice: bigint, send: (onSigned?: (h: Hex, n: number) => void) => Promise<never>) => {
      const relayer = { address: '0x0000000000000000000000000000000000000001' as const, send: (_t: unknown, _s: unknown, _g: unknown, onSigned?: (h: Hex, n: number) => void) => send(onSigned) }
      const bo = new BridgeOut(l1(gasPrice), relayer, mkdtempSync(join(tmpdir(), 'mamoru-drop-')), fetch, () => Date.parse('2026-10-20T10:00:00Z'), undefined, () => true)
      return lines(() => (bo as unknown as { send(c: unknown, p: unknown, s: Hex, k: null): Promise<unknown> }).send({ accountKey: 'a' }, prepared(id), `0x${'11'.repeat(65)}`, null))
    }
    test('signed: one line with the move id', async () => {
      const got = await run('m-relayer-1', 1n, (onSigned) => (onSigned?.(`0x${'ab'.repeat(32)}`, 0), Promise.reject(new Error('dropped'))))
      expect(got).toEqual([`[bridge-out] move m-relayer-1: ${DROP}`])
    })
    test('refused before signing (gas too high, or the send): none', async () => {
      expect(await run('m-relayer-2', 10n ** 12n, () => Promise.reject(new Error('unreachable')))).toEqual([])
      expect(await run('m-relayer-3', 1n, () => Promise.reject(new Error('refused before signing')))).toEqual([])
    })
  })

  describe('the account pays in USDC, by a userOp', () => {
    const run = (id: string, handOver: () => Promise<Hex>) => {
      const bo = new BridgeOut(l1(1n), { address: '0x0000000000000000000000000000000000000001', send: async () => Promise.reject(new Error('unused')) }, mkdtempSync(join(tmpdir(), 'mamoru-drop-')), fetch, () => Date.parse('2026-10-20T10:00:00Z'), undefined, () => true)
      const priv = bo as unknown as Record<string, unknown>
      const signer = { address: '0x0000000000000000000000000000000000000002' }
      priv.approver = async () => ({ signer, create: null })
      priv.assertHome = async () => undefined
      priv.handOver = handOver
      priv.resolveUserOp = async (r: { state: string }) => void (r.state = 'deposited')
      const op = { sender: SAFE, nonce: 0n, callData: '0x', callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 1n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, signature: '0x' }
      const u = { op, validUntil: 0, balance: 0n, gasCap: 0n, leg: { bridge: 'across', deposit, output: 0n, fillSec: 0 }, aa: {}, quote: {} }
      return lines(() => (bo as unknown as { sendUserOp(...a: unknown[]): Promise<unknown> }).sendUserOp({ accountKey: 'a' }, prepared(id), u, `0x${'11'.repeat(65)}`, {}, signer))
    }
    test('the bundler took it: one line with the move id', async () => {
      expect(await run('m-userop-1', async () => `0x${'00'.repeat(32)}`)).toEqual([`[bridge-out] move m-userop-1: ${DROP}`])
    })
    test('the bundler refused it: none', async () => {
      expect(await run('m-userop-2', () => Promise.reject(new Error('refused')))).toEqual([])
    })
  })
})

type Armable = { wantRelayer(): void; affordable(gas: bigint): Promise<bigint>; journal: { routes: Record<string, { state: string }> } }

describe('the Ethereum relayer balance is watched like the others (otto/mamoru#440)', () => {
  const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
  const { tmpdir } = require('node:os') as typeof import('node:os')
  const { join } = require('node:path') as typeof import('node:path')
  test('under two moves at twice the gas price it pages once and shows in relayers(); funded again, it says so once; a failed read keeps the last value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bo-relayer-'))
    let wei = 10n ** 15n
    let fail = false
    let t = Date.parse('2026-11-22T10:00:00Z')
    const l1 = { getBalance: async () => (fail ? Promise.reject(new Error('down')) : wei), getGasPrice: async () => 1_000_000_000n } as unknown as import('viem').PublicClient
    const relayer = { address: '0x7777777777777777777777777777777777777777' as const, send: async () => Promise.reject(new Error('unused')) }
    const bo = new BridgeOut(l1, relayer, dir, fetch, () => t, undefined, () => false)
    const errs: string[] = []
    const orig = console.error
    console.error = (...a: unknown[]) => void errs.push(a.map(String).join(' '))
    try {
      // Two moves: 2 x (DEPLOY_GAS + EXEC_GAS) x 2 gwei x 2 = 0.004 ETH; 0.001 ETH is under it. A move is open (#532).
      ;(bo as unknown as Armable).wantRelayer()
      await bo.tickRelayer()
      expect(bo.relayers()).toEqual([expect.objectContaining({ role: 'bridge_out', chainId: 1, wei: (10n ** 15n).toString(), lowBelowWei: (4n * 10n ** 15n).toString(), low: true })])
      t += 11 * 60_000
      await bo.tickRelayer() // still low: no second page
      wei = 10n ** 17n
      t += 11 * 60_000
      await bo.tickRelayer()
      fail = true
      t += 11 * 60_000
      await bo.tickRelayer()
    } finally {
      console.error = orig
    }
    expect(errs.filter((e) => e.includes('[alert] relayer bridge_out'))).toHaveLength(1)
    expect(errs.filter((e) => e.includes('[relayer] bridge_out') && e.includes('is back'))).toHaveLength(1)
    expect(bo.relayers()[0]).toMatchObject({ wei: (10n ** 17n).toString(), low: false })
  })

  test('otto/mamoru#513: the need is two moves at the price, capped at the send ceiling; a refunded userOp move is one handleOps', () => {
    const gwei = 1_000_000_000n
    // Under the ceiling: two moves at twice the price, as before.
    expect(bridgeOutRelayerNeed(gwei, false)).toBe(2n * (DEPLOY_GAS + EXEC_GAS) * gwei * 2n)
    // Above it nothing is sent, so the page never asks for more than two moves at the ceiling (3 Dec: 8.8 gwei asked 0.035 ETH).
    expect(bridgeOutRelayerNeed(9n * gwei, false)).toBe(2n * (DEPLOY_GAS + EXEC_GAS) * MAX_GAS_PRICE_WEI * 2n)
    expect(bridgeOutRelayerNeed(9n * gwei, false)).toBe(12_000_000_000_000_000n)
    expect(bridgeOutRelayerNeed(9n * gwei, true)).toBe(2n * L1_HANDLE_OPS_GAS * MAX_GAS_PRICE_WEI * 2n)
    expect(bridgeOutRelayerNeed(gwei, true)).toBe(2n * L1_HANDLE_OPS_GAS * gwei * 2n)
  })

  test('otto/mamoru#513: at a gas price over the ceiling the page is sized at the ceiling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bo-relayer-'))
    const l1 = { getBalance: async () => 11_377_611_303_026_125n, getGasPrice: async () => 8_811_547_140n } as unknown as import('viem').PublicClient
    const bo = new BridgeOut(l1, { address: '0x7777777777777777777777777777777777777777' as const, send: async () => Promise.reject(new Error('unused')) }, dir, fetch, Date.now, undefined, () => false)
    const orig = console.error
    console.error = () => {}
    try {
      await bo.tickRelayer()
    } finally {
      console.error = orig
    }
    expect(bo.relayers()[0]).toMatchObject({ role: 'bridge_out', lowBelowWei: (12n * 10n ** 15n).toString(), low: true })
  })

  test('otto/mamoru#532: with nothing to move on Ethereum a low relayer is held, not paged; an opened move pages it at the next tick', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bo-relayer-'))
    let t = Date.parse('2026-12-03T10:00:00Z')
    const l1 = { getBalance: async () => 10n ** 15n, getGasPrice: async () => 1_000_000_000n } as unknown as import('viem').PublicClient
    const bo = new BridgeOut(l1, { address: '0x7777777777777777777777777777777777777777' as const, send: async () => Promise.reject(new Error('unused')) }, dir, fetch, () => t, undefined, () => false)
    const errs: string[] = []
    const orig = console.error
    console.error = (...a: unknown[]) => void errs.push(a.map(String).join(' '))
    try {
      await bo.tickRelayer()
      expect(bo.relayers()[0]).toMatchObject({ low: true, held: true, needed: false, demandAt: null })
      t += 11 * 60_000
      await bo.tickRelayer()
      expect(errs.filter((e) => e.includes('[alert] relayer bridge_out'))).toHaveLength(0)
      ;(bo as unknown as Armable).wantRelayer()
      t += 1_000 // well inside RELAYER_READ_MS: the opened move forces the read
      await bo.tickRelayer()
      expect(errs.filter((e) => e.includes('[alert] relayer bridge_out'))).toHaveLength(1)
      expect(bo.relayers()[0]!.held).toBeUndefined()
      expect(bo.relayers()[0]).toMatchObject({ needed: true, demandAt: new Date(t - 1_000).toISOString() })
      // A day later nothing is open: held again, and no second page.
      t += RELAYER_DEMAND_MS + 11 * 60_000
      await bo.tickRelayer()
      expect(bo.relayers()[0]).toMatchObject({ low: true, held: true })
      expect(errs.filter((e) => e.includes('[alert] relayer bridge_out'))).toHaveLength(1)
    } finally {
      console.error = orig
    }
  })

  test('otto/mamoru#532: a send refused for want of relayer ETH, or a move still open, pages', async () => {
    const orig = console.error
    const errs: string[] = []
    console.error = (...a: unknown[]) => void errs.push(a.map(String).join(' '))
    try {
      const l1 = { getBalance: async () => 10n ** 12n, getGasPrice: async () => 1_000_000_000n } as unknown as import('viem').PublicClient
      const relayer = { address: '0x7777777777777777777777777777777777777777' as const, send: async () => Promise.reject(new Error('unused')) }
      const refused = new BridgeOut(l1, relayer, mkdtempSync(join(tmpdir(), 'bo-relayer-')), fetch, Date.now, undefined, () => false)
      await refused.tickRelayer()
      expect(errs.filter((e) => e.includes('[alert] relayer bridge_out'))).toHaveLength(0)
      await expect((refused as unknown as Armable).affordable(100_000n)).rejects.toMatchObject({ code: 'BRIDGE_RELAYER_EMPTY' })
      await refused.tickRelayer()
      expect(errs.filter((e) => e.includes('[alert] relayer bridge_out'))).toHaveLength(1)

      const open = new BridgeOut(l1, relayer, mkdtempSync(join(tmpdir(), 'bo-relayer-')), fetch, Date.now, undefined, () => false)
      ;(open as unknown as Armable).journal.routes['acct'] = { state: 'deposited' }
      await open.tickRelayer()
      expect(errs.filter((e) => e.includes('[alert] relayer bridge_out'))).toHaveLength(2)
      expect(open.relayers()[0]!.held).toBeUndefined()
    } finally {
      console.error = orig
    }
  })

  test('otto/mamoru#535: needed and demandAt show at any balance, so the gate is checkable whatever the gas price', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bo-relayer-'))
    const t = Date.parse('2026-12-03T22:00:00Z')
    const l1 = { getBalance: async () => 10n ** 18n, getGasPrice: async () => 1_000_000_000n } as unknown as import('viem').PublicClient
    const bo = new BridgeOut(l1, { address: '0x7777777777777777777777777777777777777777' as const, send: async () => Promise.reject(new Error('unused')) }, dir, fetch, () => t, undefined, () => false)
    await bo.tickRelayer()
    expect(bo.relayers()[0]).toMatchObject({ low: false, needed: false, demandAt: null })
    expect(bo.relayers()[0]!.held).toBeUndefined()
    ;(bo as unknown as Armable).journal.routes['acct'] = { state: 'sending' }
    expect(bo.relayers()[0]).toMatchObject({ low: false, needed: true, demandAt: null })
  })

  test('a provider that never answers costs the balance read, never the tick', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bo-relayer-'))
    const l1 = { getBalance: () => new Promise<bigint>(() => {}), getGasPrice: () => new Promise<bigint>(() => {}) } as unknown as import('viem').PublicClient
    const bo = new BridgeOut(l1, { address: '0x7777777777777777777777777777777777777777' as const, send: async () => Promise.reject(new Error('unused')) }, dir, fetch, Date.now, undefined, () => false)
    const t0 = Date.now()
    await bo.tick()
    expect(Date.now() - t0).toBeLessThan(2_000)
    expect(bo.relayers()).toEqual([])
  })
})

