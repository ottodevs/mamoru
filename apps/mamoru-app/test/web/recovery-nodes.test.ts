import { describe, expect, test } from 'bun:test'
import { createPublicClient, custom, getAddress, type Hex } from 'viem'
import { mainnet } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { address, registryFor } from '@mamoru/registry'
import { asNamed, nodesOf, type Node, type SignedFor } from '../../src/web/lib/recovery-nodes.ts'
import { nodeSays, read } from './nodes.ts'

// otto/mamoru#642 (spec 018 RC-20): what the browser reads from a network itself before the recovery file signs for a Safe there.

const at = (end: string) => getAddress(`0x5a7e${'00'.repeat(17)}${end}`) as Address
const [SAFE, MONAD, FILE] = [at('01'), at('ad'), at('f1')] as [Address, Address, Address]
const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const list: SignedFor[] = [
  { chainId: 8453, safe: SAFE, module: LONG, recoveryNonce: '3' },
  { chainId: 143, safe: MONAD, module: RECOVERY_MODULE, recoveryNonce: '0' },
]

type Says = { on: boolean; holds: boolean; nonce: bigint }
const good = (chainId: number): Says => ({ on: true, holds: true, nonce: chainId === 8453 ? 3n : 0n })

describe('each network says itself what the file is about to sign for', () => {
  const asked: unknown[][] = []
  const node = (chainId: number, over: Partial<Says> | Error = {}): Node =>
    ({
      multicall: async ({ contracts }: { contracts: { address: Address; functionName: string; args: Address[] }[] }) => {
        if (over instanceof Error) throw over
        const s = { ...good(chainId), ...over }
        return contracts.map(({ address, functionName, args }) => {
          asked.push([chainId, address, functionName, ...args])
          return functionName === 'isModuleEnabled' ? s.on : functionName === 'isGuardian' ? s.holds : s.nonce
        })
      },
    }) as unknown as Node
  const said = (on: number, ...over: (Partial<Says> | Error)[]) => asNamed(list, FILE, (chainId) => (chainId === on ? over.map((o) => node(chainId, o)) : [node(chainId), node(chainId)])).catch((e: Error) => e.message)

  test('of two nodes of its network: that module is on, the file is a guardian there, and that is the next nonce', async () => {
    expect(await said(0)).toBe(true)
    const reads = (chainId: number, safe: Address, module: Address) => [[chainId, safe, 'isModuleEnabled', module], [chainId, module, 'isGuardian', safe, FILE], [chainId, module, 'nonce', safe]]
    const sort = (l: unknown[][]) => l.map((x) => x.join(' ')).sort()
    expect(sort(asked)).toEqual(sort([...reads(8453, SAFE, LONG), ...reads(8453, SAFE, LONG), ...reads(143, MONAD, RECOVERY_MODULE), ...reads(143, MONAD, RECOVERY_MODULE)]))
    // A later nonce is good once that one is over, and an earlier one is none. So is a module that is off, and a file that is no guardian yet.
    for (const on of [8453, 143]) for (const other of [{ nonce: 2n }, { nonce: 4n }, { on: false }, { holds: false }]) expect([on, other, await said(on, other, other)]).toEqual([on, other, false])
    // Nothing that was asked is no "yes".
    expect(await asNamed([], FILE, () => [node(1), node(1)])).toBe(false)
  })

  test('one node alone says nothing: the other one differs, or does not answer, or there is none', async () => {
    const differ = 'the nodes of a network do not say the same of a Safe'
    for (const on of [8453, 143]) {
      for (const other of [{ nonce: 7n }, { on: false }, { holds: false }]) for (const pair of [[{}, other], [other, {}]] as const) expect([on, await said(on, ...pair)]).toEqual([on, differ])
      for (const pair of [[{}, new Error('down')], [new Error('down'), {}]] as const) expect([on, await said(on, ...pair)]).toEqual([on, 'down'])
      for (const few of [[{}], []]) expect([on, await said(on, ...few)]).toEqual([on, differ])
    }
  })

  // A node that is asked three times can answer the first two of one block and the third of the next: the file is a guardian, and then a recovery
  // takes the nonce and the file is taken off. Nothing was ever so, and for that nonce the file would sign good for when it is a guardian again.
  test('what a node says is of one block: nothing that changes between two answers of it is put together', async () => {
    const [before, after] = [{ module: LONG, guardian: FILE, nonce: 3n }, { module: LONG, guardian: at('00'), nonce: 4n }]
    const target = (recoveryNonce: string): SignedFor[] => [{ chainId: 1, safe: SAFE, module: LONG, recoveryNonce }]
    for (const answers of [0, 1, 2]) {
      const calls: number[] = []
      const moving = () => {
        const i = calls.push(0) - 1
        const request = async ({ method, params }: { method: string; params: [{ to: Address; data: Hex }] }) => {
          // The next block comes after that many answers.
          const has = calls[i]!++ < answers ? before : after
          const whole = nodeSays({ method, params }, has)
          return whole ? ((await whole.json()) as { result: Hex }).result : read(params[0].to, params[0].data, has)
        }
        return createPublicClient({ chain: mainnet, transport: custom({ request } as never, { retryCount: 0 }) }) as unknown as Node
      }
      expect([answers, await asNamed(target('4'), FILE, () => [moving(), moving()])]).toEqual([answers, false])
      expect([answers, await asNamed(target('3'), FILE, () => [moving(), moving()])]).toEqual([answers, answers > 0])
      expect([answers, calls]).toEqual([answers, [1, 1, 1, 1]])
    }
  })

  test('the two nodes of a network are of that network, of two names, and read in one call through the contract that the registry pins', () => {
    for (const chainId of [8453, 1, 143] as const) {
      const nodes = nodesOf(chainId) as unknown as { chain: { id: number; contracts: { multicall3: { address: Address } } }; transport: { url: string } }[]
      const names = nodes.map((n) => new URL(n.transport.url).hostname.split('.').slice(-2).join('.'))
      expect([chainId, nodes.map((n) => n.chain.id), new Set(names).size]).toEqual([chainId, [chainId, chainId], 2])
      expect(nodes.map((n) => getAddress(n.chain.contracts.multicall3.address))).toEqual([0, 1].map(() => address('Multicall3', registryFor(chainId)!)))
    }
  })
})
