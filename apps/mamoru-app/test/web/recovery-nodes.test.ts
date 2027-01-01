import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { asNamed, nodesOf, type Node, type SignedFor } from '../../src/web/lib/recovery-nodes.ts'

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
      readContract: async ({ address, functionName, args }: { address: Address; functionName: string; args: Address[] }) => {
        if (over instanceof Error) throw over
        const s = { ...good(chainId), ...over }
        asked.push([chainId, address, functionName, ...args])
        return functionName === 'isModuleEnabled' ? s.on : functionName === 'isGuardian' ? s.holds : s.nonce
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

  test('the two nodes of a network are of that network, and of two names', () => {
    for (const chainId of [8453, 1, 143] as const) {
      const nodes = nodesOf(chainId) as unknown as { chain: { id: number }; transport: { url: string } }[]
      const names = nodes.map((n) => new URL(n.transport.url).hostname.split('.').slice(-2).join('.'))
      expect([chainId, nodes.map((n) => n.chain.id), new Set(names).size]).toEqual([chainId, [chainId, chainId], 2])
    }
  })
})
