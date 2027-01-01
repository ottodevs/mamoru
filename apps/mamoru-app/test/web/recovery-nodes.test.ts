import { describe, expect, test } from 'bun:test'
import { createPublicClient, custom, getAddress, type Hex } from 'viem'
import { mainnet } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import type { LeftOutWhy } from '@mamoru/account/guardian/recovery-every'
import { address, registryFor } from '@mamoru/registry'
import { factoryCode } from '../../../../packages/scenarios/monad/webauthn-factory.ts'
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

type Says = { on: boolean | Address[]; holds: boolean | Address[]; nonce: bigint; /** What the passkey factory has. */ code?: Hex; /** What is at the address of the Safe. */ safe?: Hex }
const good = (chainId: number): Says => ({ on: true, holds: true, nonce: chainId === 8453 ? 3n : 0n })

describe('each network says itself what the file is about to sign for, and what stays behind', () => {
  const asked: unknown[][] = []
  /** How a node was asked for more than one thing. */
  const ways = new Set<string>()
  const has = (v: boolean | Address[], module: Address) => (typeof v === 'boolean' ? v : v.includes(module))
  type Call = { address: Address; functionName: string; args: Address[] }
  const one = (chainId: number, over: Partial<Says> | Error, { address, functionName, args }: Call) => {
    if (over instanceof Error) throw over
    const s = { ...good(chainId), ...over }
    asked.push([chainId, address, functionName, ...args])
    return functionName === 'isModuleEnabled' ? has(s.on, args[0]!) : functionName === 'isGuardian' ? has(s.holds, address) : s.nonce
  }
  const node = (chainId: number, over: Partial<Says> | Error = {}): Node =>
    ({
      getCode: async ({ address }: { address: Address }) => {
        if (over instanceof Error) throw over
        asked.push([chainId, address, 'code'])
        return address === MONAD || address === SAFE ? over.safe : over.code
      },
      multicall: async ({ contracts, ...how }: { contracts: Call[] }) => {
        ways.add(JSON.stringify([chainId, how]))
        return contracts.map((c) => one(chainId, over, c))
      },
      readContract: async (c: Call) => one(chainId, over, c),
    }) as unknown as Node
  const nodes = (on: number, over: readonly (Partial<Says> | Error)[]) => (chainId: number) => (chainId === on ? over.map((o) => node(chainId, o)) : [node(chainId), node(chainId)])
  const said = (on: number, ...over: (Partial<Says> | Error)[]) => asNamed({ targets: list }, FILE, nodes(on, over)).catch((e: Error) => e.message)
  const sort = (l: unknown[][]) => l.map((x) => x.join(' ')).sort()

  test('of two nodes of its network: that module is on, the file is a guardian there, and that is the next nonce', async () => {
    expect(await said(0)).toBe('same')
    const reads = (chainId: number, safe: Address, module: Address) => [[chainId, safe, 'isModuleEnabled', module], [chainId, module, 'isGuardian', safe, FILE], [chainId, module, 'nonce', safe]]
    expect(sort(asked)).toEqual(sort([...reads(8453, SAFE, LONG), ...reads(8453, SAFE, LONG), ...reads(143, MONAD, RECOVERY_MODULE), ...reads(143, MONAD, RECOVERY_MODULE)]))
    // A later nonce than theirs is good once that one is over. So is a module that is off, and a file that is no guardian yet.
    for (const on of [8453, 143]) for (const other of [{ nonce: 1n }, { nonce: 4n }, { on: false }, { holds: false }]) expect([on, other, await said(on, other, other)]).toEqual([on, other, 'other'])
    // Nothing that was asked is no "yes".
    expect(await asNamed({ targets: [] }, FILE, () => [node(1), node(1)])).toBe('other')
  })

  test('the nonce before the one that Mamoru named, and nothing else: they are behind, and nothing is wrong', async () => {
    expect(await said(8453, { nonce: 2n }, { nonce: 2n })).toBe('behind')
    for (const more of [{ on: false }, { holds: false }]) expect(await said(8453, { nonce: 2n, ...more }, { nonce: 2n, ...more })).toBe('other')
    // One that is behind excuses nothing of another one.
    const both = (chainId: number) => [1, 2].map(() => node(chainId, chainId === 8453 ? { nonce: 2n } : { nonce: 1n }))
    expect(await asNamed({ targets: list }, FILE, both)).toBe('other')
  })

  test('one node alone says nothing: the others differ, or do not answer, or there are none. Two that say the same are enough', async () => {
    const none = 'no two nodes of a network say the same'
    for (const on of [8453, 143]) {
      for (const other of [{ nonce: 7n }, { on: false }, { holds: false }, new Error('down')]) {
        for (const pair of [[{}, other], [other, {}]] as const) expect([on, await said(on, ...pair)]).toEqual([on, none])
        for (const three of [[other, {}, {}], [{}, other, {}], [{}, {}, other]] as const) expect([on, await said(on, ...three)]).toEqual([on, 'same'])
        if (!(other instanceof Error)) expect([on, await said(on, other, {}, other)]).toEqual([on, 'other'])
      }
      for (const few of [[{}], [], [{}, { nonce: 7n }, { nonce: 8n }], [{}, new Error('down'), new Error('down')]]) expect([on, await said(on, ...few)]).toEqual([on, none])
    }
    // One that never answers keeps nobody waiting.
    const never = { multicall: () => new Promise(() => {}) } as unknown as Node
    expect(await asNamed({ targets: list }, FILE, (chainId) => [never, node(chainId), node(chainId)])).toBe('same')
  })

  // A node that is asked three times can answer the first two of one block and the third of the next: the file is a guardian, and then a recovery
  // takes the nonce and the file is taken off. Nothing was ever so, and for that nonce the file would sign good for when it is a guardian again.
  test('what a node says is of one block: nothing that changes between two answers of it is put together', async () => {
    const [before, after] = [{ chainId: 1, module: LONG, guardian: FILE, nonce: 3n }, { chainId: 1, module: LONG, guardian: at('00'), nonce: 4n }] as const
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
      expect([answers, await asNamed({ targets: target('4') }, FILE, () => [moving(), moving()]).catch(String)]).toEqual([answers, answers ? 'behind' : 'other'])
      expect([answers, await asNamed({ targets: target('3') }, FILE, () => [moving(), moving()]).catch(String)]).toEqual([answers, answers ? 'same' : 'other'])
      expect([answers, calls]).toEqual([answers, [1, 1, 1, 1]])
    }
  })

  test('one that stays behind does so for the reason that was said: no recovery module there that is on has the file, no new passkey can sign there, or there is no Safe', async () => {
    const left = async (reason: LeftOutWhy, over: Partial<Says>, safe = { chainId: 143, safe: MONAD } as { chainId: 1 | 143; safe: Address }) => asNamed({ targets: list.slice(0, 1), leftOut: [{ ...safe, reason }] }, FILE, nodes(safe.chainId, [over, over])).catch((e: Error) => e.message)
    expect(await left('no-file', { on: true, holds: true })).toBe('other')
    for (const over of [{ on: true, holds: false }, { on: false, holds: true }]) expect([over, await left('no-file', over)]).toEqual([over, 'same'])
    // Of each module that there is, and not of the two together.
    for (const [on, holds, want] of [[LONG, LONG, 'other'], [RECOVERY_MODULE, RECOVERY_MODULE, 'other'], [LONG, RECOVERY_MODULE, 'same']] as const) expect([on, holds, await left('no-file', { on: [on], holds: [holds] }, { chainId: 1, safe: SAFE })]).toEqual([on, holds, want])
    // Where no module has the file, nothing is asked of the Safe: on Ethereum there may be none, and that would be no answer.
    asked.length = 0
    await left('no-file', { on: true, holds: false })
    // And no module that this network does not have.
    expect(asked.filter(([chainId]) => chainId === 143)).toEqual([0, 1].map(() => [143, RECOVERY_MODULE, 'isGuardian', MONAD, FILE]))
    // By what is at its address.
    for (const [safe, want] of [[undefined, 'same'], ['0x', 'same'], ['0x01', 'other']] as const) expect([safe, await left('not-deployed', { safe, holds: false })]).toEqual([safe, want])
    // By the code that the passkey factory has, whatever the file is there.
    for (const [code, want] of [[undefined, 'same'], ['0x', 'same'], ['0x01', 'same'], [factoryCode(), 'other']] as const) expect([code?.length, await left('no-passkey-signer', { code })]).toEqual([code?.length, want])
    // Of one that another guardian keeps behind the person is asked, and no node.
    asked.length = 0
    expect([await left('other-guardians', {}), asked.some(([chainId]) => chainId === 143)]).toEqual(['same', false])
    // Not known is not "it stays behind".
    expect(await asNamed({ targets: list.slice(0, 1), leftOut: [{ chainId: 143, safe: MONAD, reason: 'no-file' }] }, FILE, nodes(143, [{ holds: false }, new Error('down')])).catch((e: Error) => e.message)).toBe('no two nodes of a network say the same')
  })

  test('the three nodes of a network are of that network, of three names, and answer in one call through the contract that the registry pins', () => {
    for (const chainId of [8453, 1, 143] as const) {
      const nodes = nodesOf(chainId) as unknown as { chain: { id: number }; transport: { url: string } }[]
      const names = nodes.map((n) => new URL(n.transport.url).hostname.split('.').slice(-2).join('.'))
      expect([chainId, nodes.map((n) => n.chain.id), new Set(names).size]).toEqual([chainId, [chainId, chainId, chainId], 3])
    }
    expect([...ways].sort()).toEqual([1, 143, 8453].map((chainId) => JSON.stringify([chainId, { multicallAddress: address('Multicall3', registryFor(chainId)!), allowFailure: false, batchSize: 0 }])))
  })
})
