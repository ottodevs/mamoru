// otto/mamoru#626: the review right after a harvest took its fees for ordinary money, because the ledger reads the receipt
// minutes later. The operator reads it itself for the review; what it cannot read is unknown, never nothing.
import { describe, expect, spyOn, test } from 'bun:test'
import { address, baseRegistry, entryPointV07Abi } from '@mamoru/registry'
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Address, type Hex, type Log } from 'viem'
import { unreadHarvests } from '../src/harvested.ts'
import { Operator } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore, StoredOp } from '../src/state.ts'
import { FACTS_PER_TICK, factsFromLogs } from '../src/yield-receipts.ts'

const SAFE = `0x5a7e${'11'.repeat(18)}` as Address
const OTHER = `0x5a7e${'22'.repeat(18)}` as Address
const [NPM, EP, POOL, USDC_] = ['NonfungiblePositionManager', 'EntryPointV07', 'pool:WETH/USDC/3000', 'USDC'].map((n) => address(n, baseRegistry)) as [Address, Address, Address, Address]
const poolAbi = parseAbi(['event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)'])
const npmAbi = parseAbi(['event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)'])
const transferAbi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`
const T = 1_792_655_000

let idx = 0
const log = (addr: Address, topics: unknown, data: Hex) => ({ address: addr, topics, data, logIndex: idx++ }) as Log
const userOp = (hash: Hex, sender: Address = SAFE) => log(EP, encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: hash, sender, paymaster: `0x${'0'.repeat(40)}` } }), encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [0n, true, 1n, 1n]))
const collect = (weth: bigint, usdc: bigint) => [
  log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Collect', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }), encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint128' }], [NPM, weth, usdc])),
  log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'Collect', args: { tokenId: 7n } }), encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [SAFE, weth, usdc])),
]
const paid = (usdc: bigint) => log(USDC_, encodeEventTopics({ abi: transferAbi, eventName: 'Transfer', args: { from: OTHER, to: SAFE } }), encodeAbiParameters([{ type: 'uint256' }], [usdc]))

const harvest = (n: number, x: Partial<StoredOp> = {}) => ({ opId: `eng-1-1-op-${n}-harvest`, kind: 'reduce', step: 'harvest', state: 'confirmed', savingsIn: true, pool: 'pool:WETH/USDC/3000', block: n, txHash: h(n), userOpHash: h(1_000 + n), updatedAt: new Date(T * 1_000).toISOString(), ...x }) as StoredOp
const sale = (n: number, amountIn: bigint, x: Partial<StoredOp> = {}) => harvest(n, { opId: `eng-1-1-op-${n}-enter_swap`, kind: 'enter', step: 'enter_swap', tokenIn: 'WETH', tokenOut: 'USDC', amountIn: amountIn.toString(), ...x })

/** The operator with these ops, and a chain with these receipts. */
function setup(ops: StoredOp[]) {
  const receipts = new Map<string, { blockNumber: bigint; logs: Log[] }>()
  const chain = { reads: 0, down: false }
  const client = {
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      chain.reads++
      const r = chain.down ? undefined : receipts.get(hash)
      if (!r) throw new Error(chain.down ? 'rpc down' : 'not found')
      return r
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ number: blockNumber, timestamp: BigInt(T) + blockNumber }),
  }
  const acc = { accountKey: '5a7e6260', policyId: 'conservador-live-v8', active: true, ctx: { address: SAFE, ownerSigner: 'own' }, ops } as unknown as AccountState
  let saves = 0
  const store = { state: { accounts: { [acc.accountKey]: acc } }, save: () => void saves++ } as unknown as StateStore
  const op = new Operator({ chainId: 8453, registry: baseRegistry } as never, client as never, { address: OTHER } as unknown as Relayer, store) as unknown as {
    savingsBooked(a: AccountState): boolean
    harvestedForReview(a: AccountState, b: object, block: bigint): Promise<object | null>
    savingsForReview(a: AccountState, b: object, v: unknown[], block: bigint): { pending: bigint } | undefined
  }
  op.savingsBooked = () => true
  const bal = { WETH: 10n ** 18n, USDC: 10n ** 9n }
  return {
    acc, chain, op, saves: () => saves,
    /** A receipt whose logs are those of this op, its own event last. */
    lands: (o: StoredOp, logs: Log[], x: { block?: number; sender?: Address; hash?: Hex } = {}) => receipts.set(o.txHash!, { blockNumber: BigInt(x.block ?? o.block!), logs: [...logs, userOp(x.hash ?? (o.userOpHash as Hex), x.sender)] }),
    /** What one review knows, in the engine's order: the harvested volatile first, then the savings. */
    review: async (block = 100) => {
      const said = spyOn(console, 'error').mockImplementation(() => {})
      try {
        const harvested = await op.harvestedForReview(acc, bal, BigInt(block))
        return { harvested, pending: op.savingsForReview(acc, bal, [], BigInt(block))?.pending ?? 0n }
      } finally {
        said.mockRestore()
      }
    },
  }
}

describe('the review right after a harvest', () => {
  test('knows both sides of it before the ledger does, and stores nothing', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual({ harvested: { WETH: { amount: 700n, since: T + 50 } }, pending: 30n })
    expect(o.facts).toBeUndefined()
    expect(w.saves()).toBe(0)
  })
  test('one receipt per harvest, whatever the reviews; the facts the ledger stores later change nothing', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    const first = await w.review()
    expect(await w.review(101)).toEqual(first)
    expect(w.chain.reads).toBe(1)
    const logs = [...collect(700n, 30n), userOp(o.userOpHash as Hex)]
    o.facts = { ...factsFromLogs(logs, SAFE, BigInt(T + 50), o.userOpHash as Hex), txHash: o.txHash! }
    expect(await w.review(102)).toEqual(first)
    expect(w.chain.reads).toBe(1)
    expect((w.op as unknown as { earlyFacts: Map<string, unknown> }).earlyFacts.size).toBe(0)
  })
  test('one that collected nothing is known to have, and holds nothing back', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, [])
    expect(await w.review()).toEqual({ harvested: {}, pending: 0n })
  })
  test('its sale: the USDC it paid is savings', async () => {
    const [o, s] = [harvest(50), sale(60, 700n)]
    const w = setup([o, s])
    w.lands(o, collect(700n, 30n))
    w.lands(s, [paid(200n)])
    expect(await w.review()).toEqual({ harvested: {}, pending: 230n })
  })
})

describe('what cannot be read is unknown, never nothing', () => {
  const unknown = async (change: (w: ReturnType<typeof setup>, o: StoredOp) => void) => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    change(w, o)
    return { w, o, ...(await w.review()) }
  }
  test('no answer, then an answer: it says so, and the next review knows', async () => {
    const { w, harvested } = await unknown((w) => void (w.chain.down = true))
    expect(harvested).toBeNull()
    w.chain.down = false
    expect((await w.review()).harvested).toEqual({ WETH: { amount: 700n, since: T + 50 } })
  })
  test('a receipt without this op, of another account, or past the balances of this review', async () => {
    expect((await unknown((w, o) => w.lands(o, collect(700n, 30n), { hash: h(9) }))).harvested).toBeNull()
    expect((await unknown((w, o) => w.lands(o, collect(700n, 30n), { sender: OTHER }))).harvested).toBeNull()
    expect((await unknown((w, o) => w.lands(o, collect(700n, 30n), { block: 101 }))).harvested).toBeNull()
  })
  test('a row with no transaction or no hash', async () => {
    expect((await unknown((_, o) => void delete o.txHash)).harvested).toBeNull()
    expect((await unknown((_, o) => void delete o.userOpHash)).harvested).toBeNull()
  })
  test('a sale of it not read, with the harvest itself read', async () => {
    const [o, s] = [harvest(50), sale(60, 700n)]
    const w = setup([o, s])
    w.lands(o, collect(700n, 30n))
    expect((await w.review()).harvested).toBeNull()
  })
  test('many at once are read over a few reviews, and nothing is known until the last', async () => {
    const ops = Array.from({ length: FACTS_PER_TICK + 1 }, (_, i) => harvest(10 + i))
    const w = setup(ops)
    for (const o of ops) w.lands(o, collect(1n, 1n))
    expect((await w.review()).harvested).toBeNull()
    expect(w.chain.reads).toBe(FACTS_PER_TICK)
    expect(await w.review()).toMatchObject({ harvested: { WETH: { amount: BigInt(ops.length) } }, pending: BigInt(ops.length) })
  })
})

test('which ops count as unread', () => {
  const ids = (ops: StoredOp[]) => unreadHarvests(ops, 100).map((o) => o.block)
  expect(ids([harvest(50), harvest(100), harvest(101), harvest(60, { block: undefined })])).toEqual([50, 100, undefined])
  expect(ids([harvest(50, { state: 'submitted' }), harvest(51, { state: 'failed' }), harvest(52, { facts: { at: '', gasWei: '0', fees: [] } }), harvest(53, { opId: 'own-1-stop' })])).toEqual([])
  // A swap that is no harvest's sale brings nothing into a book; an account without a savings book still harvests.
  expect(ids([sale(50, 1n, { savingsIn: undefined }), harvest(51, { savingsIn: undefined }), sale(52, 1n)])).toEqual([51, 52])
})
