import { describe, expect, test } from 'bun:test'
import type { PublicClient } from 'viem'
import { independentOf, recoveryWitnesses, rpcOperators, witnessProblem } from '../src/recovery-witnesses.ts'

// otto/mamoru#613 (spec 018 RC-31): which of the trusted providers may confirm that a recovery is final.

const client = {} as PublicClient
const urls = (...all: string[]) => all.map((url) => ({ url, client }))
const ALCHEMY = 'https://base-mainnet.g.alchemy.com/v2/synkey-a'
const ALCHEMY_2 = 'https://eth-mainnet.g.alchemy.com/v2/synkey-b'
const QUICK = 'https://synhost-1.base-mainnet.quiknode.pro/synkey-c'
const OTHER = 'https://rpc.example-node.test/synkey-d'

describe('who confirms a recovery (#613)', () => {
  test('counted by who runs the nodes, whatever the domain; the operator behind the upstream is not one of them', () => {
    const names = rpcOperators('example-node.test=quicknode, third-node.test=third')
    const { witnesses, unnamed } = independentOf(ALCHEMY, urls(ALCHEMY_2, QUICK, OTHER, 'https://a.third-node.test/k', 'https://b.nobody-node.test/k'), names)
    // A reseller of an operator's nodes is that operator.
    expect(witnesses.map((w) => w.operator)).toEqual(['quicknode', 'quicknode', 'third'])
    expect(unnamed).toEqual(['nobody-node.test'])
    // An upstream nobody named takes none away.
    expect(independentOf('https://rpc.nobody-node.test', urls(ALCHEMY, QUICK), names).witnesses).toHaveLength(2)
  })

  test('two are needed: the start says how many there are, and which domain has no name, within one log line and without a key', () => {
    const of = (trusted: string[], operators?: string) => recoveryWitnesses({ upstream: ALCHEMY, trusted: urls(...trusted), forked: false, ...(operators ? { operators } : {}) }).problem
    expect(of([])).toBe('recoveries cannot finish: 0 of 2 independent providers, see MAMORU_RPC_TRUSTED')
    // Base as docs/process/rpc-providers.md describes it: Alchemy is the upstream, QuickNode the only other one.
    expect(of([ALCHEMY_2, QUICK])).toBe('recoveries cannot finish: 1 of 2 independent providers (quicknode), see MAMORU_RPC_TRUSTED')
    const unnamed = of([ALCHEMY_2, QUICK, OTHER])!
    expect(unnamed).toEndWith('; not named in MAMORU_RPC_OPERATORS: example-node.test')
    expect([unnamed.length <= 160, unnamed.includes('syn')]).toEqual([true, false])
    expect(of([QUICK, OTHER], 'example-node.test=example')).toBeNull()
  })

  test('`none` is for a fork alone, and never what a missing list means', () => {
    const at = (setting: string | undefined, forked: boolean) => recoveryWitnesses({ upstream: 'http://127.0.0.1:8545', trusted: [], forked, ...(setting === undefined ? {} : { setting }) })
    expect(at('none', true)).toEqual({ witnesses: 'none', problem: null })
    expect(() => at('none', false)).toThrow('is for a fork')
    for (const forked of [true, false]) expect(() => at('off', forked)).toThrow('MAMORU_RECOVERY_WITNESSES')
    expect(at(undefined, true)).toMatchObject({ witnesses: [], problem: expect.stringContaining('0 of 2') })
    expect(witnessProblem([])).not.toBeNull()
  })

  test('a malformed entry stops the start, and is not repeated: a URL put there by mistake has a key', () => {
    for (const bad of [ALCHEMY, `${ALCHEMY}=alchemy`, 'alchemy.com', 'base.alchemy.com=alchemy', 'alchemy.com=']) {
      let said = ''
      try {
        rpcOperators(bad)
      } catch (e) {
        said = (e as Error).message
      }
      expect([bad, said]).toEqual([bad, 'MAMORU_RPC_OPERATORS: each entry is a provider domain and who runs it, domain=operator'])
    }
  })
})
