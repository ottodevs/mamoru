import { describe, expect, spyOn, test } from 'bun:test'
import { createPublicClient, custom, getAddress, type Hex } from 'viem'
import { mainnet } from 'viem/chains'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import type { LeftOutWhy } from '@mamoru/account/guardian/recovery-every'
import { address, registryFor } from '@mamoru/registry'
import { factoryCode } from '../../../../packages/scenarios/monad/webauthn-factory.ts'
import { homeOwners } from '../../src/web/lib/home-owners.ts'
import { asNamed, nodesOf, SAY_MS, type Node, type SignedFor } from '../../src/web/lib/recovery-nodes.ts'
import { nodeSays, read } from './nodes.ts'

// otto/mamoru#642 (spec 018 RC-20): what the browser reads from a network itself before the recovery file signs for a Safe there.

const at = (end: string) => getAddress(`0x5a7e${'00'.repeat(17)}${end}`) as Address
const [SAFE, MONAD, FILE] = [at('01'), at('ad'), at('f1')] as [Address, Address, Address]
const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const list: SignedFor[] = [
  { chainId: 8453, safe: SAFE, module: LONG, recoveryNonce: '3' },
  { chainId: 143, safe: MONAD, module: RECOVERY_MODULE, recoveryNonce: '0' },
]

type Says = { on: boolean | Address[]; holds: boolean | Address[]; nonce: bigint; /** Its guardians on each module, and how many of them have to ask, when it is not the file alone. */ guardians?: Address[]; threshold?: bigint; /** What does not answer. */ fails?: string; /** What the passkey factory has. */ code?: Hex; /** What is at the address of the Safe. */ safe?: Hex }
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
    if (functionName === 'getGuardians') return s.guardians ?? (has(s.holds, address) ? [FILE] : [])
    if (functionName === 'threshold') return s.threshold ?? 1n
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
        if (!(how as { allowFailure?: boolean }).allowFailure) return contracts.map((c) => one(chainId, over, c))
        return contracts.map((c) => (!(over instanceof Error) && over.fails?.split(' ').includes(c.functionName) ? { status: 'failure', error: new Error('reverted') } : { status: 'success', result: one(chainId, over, c) }))
      },
      readContract: async (c: Call) => one(chainId, over, c),
    }) as unknown as Node
  const nodes = (on: number, over: readonly (Partial<Says> | Error)[]) => (chainId: number) => (chainId === on ? over.map((o) => node(chainId, o)) : [node(chainId), node(chainId)])
  const said = (on: number, ...over: (Partial<Says> | Error)[]) => asNamed({ targets: list }, FILE, nodes(on, over)).then(word, (e: Error) => e.message)
  const word = ({ same, unread }: { same: boolean; unread: number[] }) => [same ? 'same' : 'other', ...unread].join(' ')
  const sort = (l: unknown[][]) => l.map((x) => x.join(' ')).sort()

  test('of two nodes of its network: that module is on, the file is a guardian there, and that is the next nonce', async () => {
    expect(await said(0)).toBe('same')
    const reads = (chainId: number, safe: Address, module: Address) => [[chainId, safe, 'isModuleEnabled', module], [chainId, module, 'isGuardian', safe, FILE], [chainId, module, 'nonce', safe]]
    expect(sort(asked)).toEqual(sort([...reads(8453, SAFE, LONG), ...reads(8453, SAFE, LONG), ...reads(143, MONAD, RECOVERY_MODULE), ...reads(143, MONAD, RECOVERY_MODULE)]))
    // A later nonce than theirs is good once that one is over. So is a module that is off, and a file that is no guardian yet.
    for (const on of [8453, 143]) for (const other of [{ nonce: 1n }, { nonce: 4n }, { on: false }, { holds: false }]) expect([on, other, await said(on, other, other)]).toEqual([on, other, 'other'])
    // Nothing that was asked is no "yes".
    expect(await asNamed({ targets: [] }, FILE, () => [node(1), node(1)])).toEqual({ same: false, unread: [] })
    // The one before theirs too: a node is behind, or the operator is, and nobody knows which.
    expect(await said(8453, { nonce: 2n }, { nonce: 2n })).toBe('other')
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
    expect(word(await asNamed({ targets: list }, FILE, (chainId) => [never, node(chainId), node(chainId)]))).toBe('same')
  })

  test('two that never answer end it all the same, and nothing is left running', async () => {
    const never = { multicall: () => new Promise(() => {}), getBlock: () => new Promise(() => {}) } as unknown as Node
    const limits: unknown[] = []
    const real = globalThis.setTimeout
    const [set, clear] = [spyOn(globalThis, 'setTimeout').mockImplementation(((f: () => void, ms: number) => (limits.push(ms), real(f, 0))) as never), spyOn(globalThis, 'clearTimeout')]
    try {
      const none = 'no two nodes of a network say the same'
      const ends = (p: Promise<unknown>) => Promise.race([p.catch((e: Error) => e.message), new Promise((r) => real(() => r('still waits'), 200))])
      expect(await ends(asNamed({ targets: list.slice(0, 1) }, FILE, () => [never, never, node(8453)]))).toBe(none)
      expect(await ends(homeOwners(SAFE, [never, never, never]))).toBe(none)
      expect([limits, clear.mock.calls.length]).toEqual([[SAY_MS, SAY_MS], 2])
    } finally {
      set.mockRestore()
      clear.mockRestore()
    }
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
      expect([answers, await asNamed({ targets: target('4') }, FILE, () => [moving(), moving()]).then(word, String)]).toEqual([answers, 'other'])
      expect([answers, await asNamed({ targets: target('3') }, FILE, () => [moving(), moving()]).then(word, String)]).toEqual([answers, answers ? 'same' : 'other'])
      expect([answers, calls]).toEqual([answers, [1, 1, 1, 1]])
    }
  })

  type Left = { chainId: 1 | 143; safe: Address }
  const left = async (reason: LeftOutWhy, over: Partial<Says>, safe: Left = { chainId: 143, safe: MONAD }) => asNamed({ targets: list.slice(0, 1), leftOut: [{ ...safe, reason }] }, FILE, nodes(safe.chainId, [over, over]), [{ address: TEAM.toLowerCase(), keys: 2 }]).then(word, (e: Error) => e.message)
  const [TEAM, OTHER] = [at('ea'), at('0e')] as [Address, Address]
  const SIBLING: Left = { chainId: 1, safe: SAFE }

  test('one that stays behind does so for the reason that was said: no recovery module there that is on has the file, no new passkey can sign there, or there is no Safe', async () => {
    expect(await left('no-file', { on: true, holds: true })).toBe('other')
    for (const over of [{ on: true, holds: false }, { on: false, holds: true }]) expect([over, await left('no-file', over)]).toEqual([over, 'same'])
    // Of each module that there is, and not of the two together.
    for (const [on, holds, want] of [[LONG, LONG, 'other'], [RECOVERY_MODULE, RECOVERY_MODULE, 'other'], [LONG, RECOVERY_MODULE, 'same']] as const) expect([on, holds, await left('no-file', { on: [on], holds: [holds] }, SIBLING)]).toEqual([on, holds, want])
    // By what is at its address.
    for (const [safe, want] of [[undefined, 'same'], ['0x', 'same'], ['0x01', 'other']] as const) expect([safe, await left('not-deployed', { safe, holds: false })]).toEqual([safe, want])
    // By the code that the passkey factory has, whatever the file is there.
    for (const [code, want] of [[undefined, 'same'], ['0x', 'same'], ['0x01', 'same'], [factoryCode(), 'other']] as const) expect([code?.length, await left('no-passkey-signer', { code })]).toEqual([code?.length, want])
  })

  test('one that another guardian keeps behind: the file is on a module that is on, and does not recover that Safe alone', async () => {
    const files = (over: Partial<Says>) => left('other-guardians', over, SIBLING)
    const one = { on: [LONG], holds: [LONG] }
    for (const [over, want] of [
      // It does not have the file, or not on a module that is on.
      [{ on: true, holds: false }, 'other'],
      [{ on: [RECOVERY_MODULE], holds: [LONG] }, 'other'],
      [{ ...one, guardians: [OTHER] }, 'other'],
      // The file alone recovers it, or any one of the two that Mamoru knows.
      [one, 'other'],
      [{ ...one, guardians: [FILE, TEAM] }, 'other'],
      // Somebody that Mamoru does not know, two who have to ask together, or two modules.
      [{ ...one, guardians: [FILE, OTHER] }, 'same'],
      [{ ...one, guardians: [TEAM, FILE, OTHER] }, 'same'],
      [{ ...one, guardians: [FILE, TEAM], threshold: 2n }, 'same'],
      [{ on: true, holds: true }, 'same'],
      [{ on: true, holds: [LONG] }, 'same'],
    ] as const) expect([over, await files(over as Partial<Says>)]).toEqual([over, want])
  })

  test('one that Mamoru could not read stays behind, unless the file recovers it by itself after all', async () => {
    const one = { on: [LONG], holds: [LONG] }
    for (const [over, want] of [[one, 'other'], [{ ...one, guardians: [FILE, TEAM] }, 'other'], [{ on: true, holds: true }, 'same'], [{ on: true, holds: false }, 'same'], [{ ...one, guardians: [FILE, OTHER] }, 'same'], [{ ...one, guardians: [FILE, TEAM], threshold: 2n }, 'same']] as const)
      expect([over, await left('unread', over as Partial<Says>, SIBLING)]).toEqual([over, want])
  })

  test('the modules and the guardians of one that stays behind are of one call; on Ethereum there may be no Safe, and that is an answer', async () => {
    const all = (chainId: number, safe: Address, modules: Address[]) => modules.flatMap((m) => [[chainId, safe, 'isModuleEnabled', m], [chainId, m, 'getGuardians', safe], [chainId, m, 'threshold', safe]])
    for (const [safe, modules] of [[{ chainId: 143, safe: MONAD }, [RECOVERY_MODULE]], [SIBLING, [RECOVERY_MODULE, LONG]]] as [Left, Address[]][]) {
      asked.length = 0
      let calls = 0
      const counted = (chainId: number) => {
        const n = node(chainId, { holds: false })
        return { ...n, multicall: (...a: Parameters<Node['multicall']>) => (calls++, n.multicall(...a)), readContract: () => Promise.reject(new Error('a second read')) } as Node
      }
      const is = await asNamed({ targets: [], leftOut: [{ ...safe, reason: 'no-file' }] }, FILE, (c) => [counted(c), counted(c)])
      expect([is.unread, calls, sort(asked)]).toEqual([[], 2, sort([0, 1].flatMap(() => all(safe.chainId, safe.safe, modules)))])
    }
    for (const [fails, holds, want] of [['isModuleEnabled', false, 'same'], ['isModuleEnabled', true, 'same 1'], ['getGuardians', false, 'same 1'], ['threshold', false, 'same 1'], ['isModuleEnabled getGuardians threshold', false, 'same 1']] as const)
      expect([fails, holds, await left('no-file', { fails, holds, on: false }, SIBLING)]).toEqual([fails, holds, want])
  })

  test('whose a Safe is no node can say: of one said to be of another home none is asked, and the person reads that reason and not that it could not be checked', async () => {
    asked.length = 0
    for (const over of [{ on: true, holds: true }, { on: false, holds: false }, { safe: '0x' as const }]) expect([over, await left('another-home', over), asked.filter(([chainId]) => chainId === 143)]).toEqual([over, 'same', []])
  })

  test('one that stays behind and is not known holds back no other: its network is named. One that is signed for does', async () => {
    for (const reason of ['no-file', 'other-guardians', 'not-deployed', 'no-passkey-signer'] as const) {
      const leftOut = [{ ...SIBLING, reason }, { chainId: 143, safe: MONAD, reason }] as const
      const over = (chainId: number): Partial<Says> => ({ on: [chainId === 143 ? RECOVERY_MODULE : LONG], holds: true, guardians: reason === 'other-guardians' ? [FILE, OTHER] : [], safe: '0x', code: '0x' })
      const down = (...off: number[]) =>
        asNamed({ targets: list.slice(0, 1), leftOut }, FILE, (chainId) => {
          const ok = chainId === 8453 ? {} : over(chainId)
          return (off.includes(chainId) ? [new Error('down'), ok, new Error('down')] : [ok, ok]).map((o) => node(chainId, o))
        }).then(word, (e: Error) => e.message)
      expect([reason, await down(), await down(1), await down(143), await down(1, 143)]).toEqual([reason, 'same', 'same 1', 'same 143', 'same 1 143'])
      expect([reason, await down(8453)]).toEqual([reason, 'no two nodes of a network say the same'])
    }
    // And what is known of one is told whatever another one says.
    const mixed = (chainId: number) => [0, 1].map(() => node(chainId, chainId === 143 ? new Error('down') : {}))
    expect(await asNamed({ targets: list.slice(0, 1), leftOut: [{ ...SIBLING, reason: 'no-file' }, { chainId: 143, safe: MONAD, reason: 'no-file' }] }, FILE, mixed)).toEqual({ same: false, unread: [143] })
  })

  test('the three nodes of a network are of that network, of three names, and answer in one call through the contract that the registry pins', async () => {
    for (const chainId of [8453, 1, 143] as const) {
      const nodes = nodesOf(chainId) as unknown as { chain: { id: number }; transport: { url: string; fetchOptions?: RequestInit } }[]
      const names = nodes.map((n) => new URL(n.transport.url).hostname.split('.').slice(-2).join('.'))
      expect([chainId, nodes.map((n) => n.chain.id), new Set(names).size]).toEqual([chainId, [chainId, chainId, chainId], 3])
      // One that sends us to somebody else did not answer.
      expect(nodes.map((n) => n.transport.fetchOptions?.redirect)).toEqual(['error', 'error', 'error'])
    }
    await asNamed({ targets: [{ ...SIBLING, module: LONG, recoveryNonce: '0' }] }, FILE, (chainId) => [node(chainId), node(chainId)])
    const how = (chainId: number, allowFailure: boolean) => JSON.stringify([chainId, { multicallAddress: address('Multicall3', registryFor(chainId)!), batchSize: 0, allowFailure }])
    // A Safe that the file signs for answers all three. Of one that stays behind, whether it is there is part of the question.
    expect([...ways].sort()).toEqual([how(1, false), how(1, true), how(143, false), how(143, true), how(8453, false)].sort())
  })
})
