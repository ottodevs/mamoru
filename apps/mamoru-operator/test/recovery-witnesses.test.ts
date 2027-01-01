import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { independentOf, recoveryWitnesses, rpcOperators, WITNESS_MS, witnessClient, witnessLine, witnessProblem } from '../src/recovery-witnesses.ts'

// otto/mamoru#613 (spec 018 RC-31): which of the trusted providers may confirm that a recovery is final.

const urls = (...all: string[]) => all.map((url) => ({ url }))
const ALCHEMY = 'https://base-mainnet.g.alchemy.com/v2/synkey-a'
const ALCHEMY_2 = 'https://eth-mainnet.g.alchemy.com/v2/synkey-b'
const QUICK = 'https://synhost-1.base-mainnet.quiknode.pro/synkey-c'
const OTHER = 'https://rpc.example-node.test/synkey-d'

describe('who confirms a recovery (#613)', () => {
  test('counted by who runs the nodes, whatever the domain; the operator behind the upstream is not one of them', () => {
    const names = rpcOperators('example-node.test=quicknode, third-node.test=third')
    const { witnesses, unnamed } = independentOf([ALCHEMY], urls(ALCHEMY_2, QUICK, OTHER, 'https://a.third-node.test/k', 'https://b.nobody-node.test/k'), names)
    // A reseller of an operator's nodes is that operator.
    expect(witnesses.map((w) => w.operator)).toEqual(['quicknode', 'quicknode', 'third'])
    expect(unnamed).toEqual(['nobody-node.test'])
    // Each upstream takes its own away.
    expect(independentOf([ALCHEMY, OTHER], urls(QUICK, 'https://a.third-node.test/k'), names).witnesses.map((w) => w.operator)).toEqual(['third'])
  })

  test('with an upstream nobody named none counts: any of them could be the same company under another domain', () => {
    const names = rpcOperators('third-node.test=third')
    for (const upstreams of [[OTHER], [ALCHEMY, OTHER]]) expect(independentOf(upstreams, urls(ALCHEMY_2, QUICK, 'https://a.third-node.test/k'), names)).toEqual({ witnesses: [], unnamed: [], unknown: ['example-node.test'] })
    const start = recoveryWitnesses({ upstream: OTHER, trusted: [ALCHEMY, QUICK], forked: false })
    expect(start).toEqual({ witnesses: [], problem: 'recoveries cannot finish: nobody is named in MAMORU_RPC_OPERATORS for the upstream, example-node.test' })
    expect(start.problem!.length).toBeLessThanOrEqual(160)
    expect(recoveryWitnesses({ upstream: OTHER, trusted: [ALCHEMY, QUICK], forked: false, operators: 'example-node.test=example' })).toMatchObject({ witnesses: [{ operator: 'alchemy' }, { operator: 'quicknode' }], problem: null })
  })

  test('the upstream is the provider itself: read before the operator talks to its own proxy, whose address says nothing of a company', () => {
    const boot = readFileSync(new URL('../src/boot.ts', import.meta.url), 'utf8')
    const [read, proxied] = [boot.indexOf('recoveryWitnesses({ upstream: o.rpcUrl'), boot.indexOf('o = { ...o, rpcUrl: via(')]
    expect([read > 0, proxied > read]).toEqual([true, true])
    // The same for Ethereum, whose own are the ones its relayer's side is given.
    const [there, proxiedThere, given] = [boot.indexOf('recoveryWitnesses({ upstream: o.l1RpcUrl, trusted: l1Trusted'), boot.indexOf('startRpcProxy(o.l1RpcUrl'), boot.indexOf('bo.recoveryWitnesses = l1Confirm.witnesses')]
    expect([there > 0, proxiedThere > there, given > there]).toEqual([true, true, true])
    // Put after it, the start would say so: nobody runs a loopback address.
    expect(recoveryWitnesses({ upstream: 'http://127.0.0.1:9/p/engine', trusted: [ALCHEMY, QUICK], forked: false }).problem).toContain('for the upstream')
  })

  test('a witness is asked once and has its deadline: a pass that gave up on it leaves no request behind', async () => {
    let asked = 0
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => (asked++, new Response('busy', { status: 503 })) })
    try {
      const client = witnessClient(`http://127.0.0.1:${server.port}`)
      expect(await client.getBlockNumber().then(() => 'answered', () => 'failed')).toBe('failed')
      expect([asked, client.transport.timeout]).toEqual([1, WITNESS_MS])
    } finally {
      server.stop(true)
    }
  })

  test('each start says how many independent providers each chain has, and who they are, for a deploy to look at it', () => {
    const of = (trusted: string[]) => recoveryWitnesses({ upstream: 'https://rpc.third-node.test/synkey-e', trusted, forked: false, operators: 'third-node.test=third' }).witnesses
    expect(witnessLine([[8453, of([ALCHEMY, QUICK, ALCHEMY_2])], [1, of([QUICK])], [143, of([])], [10, null], [31337, 'none']])).toBe('independent providers that confirm recoveries (2 needed): chain 8453: 2 (alchemy, quicknode); chain 1: 1 (quicknode); chain 143: 0; chain 10: no provider; chain 31337: its one node, a fork')
    // The operator's own chain, and Ethereum too for the one of Base, once both are known.
    const boot = readFileSync(new URL('../src/boot.ts', import.meta.url), 'utf8')
    const said = boot.indexOf('console.log(`[operator] ${witnessLine([[chainId, confirm.witnesses], ...(chainId === BASE_CHAIN_ID ? [[ETHEREUM_CHAIN_ID, bridgeOut?.recoveryWitnesses ?? null]')
    expect(said).toBeGreaterThan(boot.indexOf('bo.recoveryWitnesses = l1Confirm.witnesses'))
  })

  test('two are needed: the start says how many there are, and which domain has no name, within one log line and without a key', () => {
    const of = (trusted: string[], operators?: string) => recoveryWitnesses({ upstream: ALCHEMY, trusted, forked: false, ...(operators ? { operators } : {}) }).problem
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
    expect(at(undefined, true)).toMatchObject({ witnesses: [], problem: expect.stringContaining('recoveries cannot finish') })
    expect(witnessProblem([])).toContain('0 of 2')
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
