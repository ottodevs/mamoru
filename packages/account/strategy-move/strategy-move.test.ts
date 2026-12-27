// otto/mamoru#618 (spec 020 HB-03): the builder of the signature that puts an account on `70 / 30`.
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData } from 'viem'
import { address, baseRegistry, smartSessionAbi } from '@mamoru/registry'
import { conservadorLiveV9 } from '@mamoru/policy'
import { buildStrategyMove, PAUSE_ENDS_LINE, strategyMoveKeys, strategyMoveLines, strategyMovePolicy, type StrategyMoveInput } from './index.ts'

const SAFE = '0x00000000000000000000000000000000000000aA' as const
const KEY = '0x00000000000000000000000000000000000000bB' as const
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as const
const KEYS = strategyMoveKeys(conservadorLiveV9)
const INPUT: StrategyMoveInput = {
  chainId: 8453, safe: SAFE, safeNonce: '7', policyId: 'conservador-live-v9', capUsdc: '15000000000', sessionKey: KEY,
  validAfter: 1_798_000_000, validUntil: 1_798_000_000 + conservadorLiveV9.session.validitySeconds, salts: KEYS.map((_, i) => id(i + 1)),
  prices: [{ asset: 'cbBTC', num: '1', den: '1000' }, { asset: 'WETH', num: '300000000', den: '1' }, { asset: 'USDT', num: '1', den: '1' }],
  generation: '4', admit: [{ pool: 'pool:WETH/USDC/3000', tokenIds: ['11', '12'] }], trust: false, attest: [], reattest: [], attestData: '0x', revokes: [id(100), id(101)],
}
const build = (x: Partial<StrategyMoveInput> = {}) => buildStrategyMove({ ...INPUT, ...x }, baseRegistry)

describe('buildStrategyMove', () => {
  test('revokes what it replaces, then enables every session of the policy: nothing else', () => {
    const m = build()
    const smart = address('SmartSession', baseRegistry).toLowerCase()
    expect(m.calls.map((c) => c.to.toLowerCase())).toEqual([smart, smart, smart])
    expect(m.calls.every((c) => c.value === 0n)).toBe(true)
    expect(m.calls.map((c) => decodeFunctionData({ abi: smartSessionAbi, data: c.data }).functionName as string)).toEqual(['removeSession', 'removeSession', 'enableSessions'])
    expect(m.grants.map((g) => g.name)).toEqual(KEYS)
    expect(m.grants.every((g) => g.grant.policyId === 'conservador-live-v9')).toBe(true)
    // The positions go with the first session of their pool, once.
    expect(m.grants.filter((g) => g.admit).map((g) => [g.grant.pool as string, g.admit])).toEqual([['pool:WETH/USDC/3000', ['11', '12']]])
  })
  test('the same input gives the same hash; any other gives another one', () => {
    const h = build().safeTxHash
    expect(build().safeTxHash).toBe(h)
    const others: Partial<StrategyMoveInput>[] = [
      { safe: KEY }, { safeNonce: '8' }, { capUsdc: '15000000001' }, { sessionKey: SAFE }, { validUntil: INPUT.validUntil + 1 }, { generation: '5' },
      { admit: [] }, { revokes: [id(100)] }, { trust: true }, { salts: [...INPUT.salts].reverse() }, { prices: INPUT.prices.map((p) => (p.asset === 'WETH' ? { ...p, num: '300000001' } : p)) },
      { attest: [address('MamoruGasPolicy', baseRegistry)] },
    ]
    for (const o of others) expect(build(o).safeTxHash, JSON.stringify(o)).not.toBe(h)
  })
  test('what the operator would not prepare is refused', () => {
    const bad: Partial<StrategyMoveInput>[] = [
      { policyId: 'conservador-live-v8' }, { chainId: 143 }, { salts: INPUT.salts.slice(1) }, { salts: INPUT.salts.map(() => id(1)) }, { capUsdc: '0' }, { capUsdc: '-1' }, { generation: '0' },
      { validUntil: INPUT.validAfter }, { validAfter: 0 }, { sessionKey: '0x0000000000000000000000000000000000000000' }, { revokes: [id(100), id(100)] }, { revokes: ['0x01'] },
      { attest: [address('SmartSession', baseRegistry)] }, { reattest: [KEY] }, { attestData: '0x1' as never }, { prices: [] }, { prices: INPUT.prices.map((p) => ({ ...p, den: '0' })) },
      { admit: [{ pool: 'pool:WETH/USDC/500', tokenIds: ['1'] }] }, { admit: [...INPUT.admit, ...INPUT.admit] }, { salts: undefined as never },
    ]
    for (const b of bad) expect(() => build(b), JSON.stringify(b)).toThrow()
  })
  test('no session can open a position or add to one', () => {
    const signatures = build().grants.flatMap((g) => g.grant.actions.map((a) => a.signature))
    expect(signatures.filter((s) => /^(mint|increaseLiquidity)\(/.test(s))).toEqual([])
    expect(strategyMovePolicy('conservador-live-v9', baseRegistry).hold).toEqual(conservadorLiveV9.hold)
  })
  test('the lines say the shares, the limits, the positions and a pause it ends', () => {
    const lines = strategyMoveLines(INPUT, baseRegistry)
    expect(lines[0]).toContain('70 / 30: 70% USDC lent in the vaults, 30% bitcoin, held as cbBTC')
    expect(lines.join('\n')).toContain('at most 9000.00 USDC a day and 45000.00 USDC in total')
    expect(lines).toContain('It closes your 2 open positions')
    expect(strategyMoveLines({ ...INPUT, admit: [] }, baseRegistry).join()).not.toContain('open position')
    expect(strategyMoveLines({ ...INPUT, pauseEnds: true }, baseRegistry)[0]).toBe(PAUSE_ENDS_LINE)
  })
})
