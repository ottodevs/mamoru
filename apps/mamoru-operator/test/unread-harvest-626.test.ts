// otto/mamoru#626: the review right after a harvest took its fees for ordinary money, because the ledger reads the receipt
// minutes later. The operator reads it itself for the review; what it cannot read is unknown, never nothing.
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { address, baseRegistry, entryPointV07Abi } from '@mamoru/registry'
import { encodeAbiParameters, encodeEventTopics, parseAbi, TransactionReceiptNotFoundError, type Address, type Hex, type Log } from 'viem'
import { HARVEST_ALERT_MS, HARVEST_RETRY_MS, HARVEST_SETTLED_MS, HarvestReads } from '../src/harvest-reads.ts'
import { bookOps, harvestedOf, unreadHarvests } from '../src/harvested.ts'
import { collapseFailed, Operator } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore, StoredOp } from '../src/state.ts'
import { savingsOf } from '../src/savings.ts'
import { FACTS_PER_TICK, factsFromLogs, receiptRefusal, type OpFacts } from '../src/yield-receipts.ts'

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

type Landed = { transactionHash: Hex; blockNumber: bigint; logs: Log[] }
/** The operator with these ops, and a chain with these receipts. */
function setup(ops: StoredOp[], x: { carried?: { storedId: string; nonce: bigint }[] } = {}, limitMs?: number) {
  const receipts = new Map<string, Landed>()
  const chain = { reads: [] as string[], blocks: [] as bigint[], nonces: 0, down: false, broken: new Set<string>(), nonce: 0n as bigint | null | 'hangs', gate: null as Promise<void> | null }
  const client = {
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      chain.reads.push(hash)
      if (chain.gate) await chain.gate
      if (chain.down || chain.broken.has(hash)) throw new Error('rpc down')
      const r = receipts.get(hash)
      if (!r) throw new TransactionReceiptNotFoundError({ hash })
      return r
    },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => (chain.blocks.push(blockNumber), { number: blockNumber, timestamp: BigInt(T) + blockNumber }),
    readContract: async () => {
      chain.nonces++
      if (chain.nonce === null) throw new Error('rpc down')
      return chain.nonce === 'hangs' ? new Promise(() => {}) : chain.nonce
    },
  }
  const acc = { accountKey: '5a7e6260', policyId: 'conservador-live-v8', active: true, ctx: { address: SAFE, ownerSigner: 'own' }, ops, ...(x.carried ? { carried: x.carried } : {}) } as unknown as AccountState
  let saves = 0
  const store = { state: { accounts: { [acc.accountKey]: acc } }, save: () => void saves++ } as unknown as StateStore
  const op = new Operator({ chainId: 8453, registry: baseRegistry } as never, client as never, { address: OTHER } as unknown as Relayer, store) as unknown as {
    harvestReads: HarvestReads
    harvestUnreadFor(a: AccountState, block: bigint): Promise<boolean>
    savingsBooked(a: AccountState): boolean
    harvestedForReview(a: AccountState, b: object, block: bigint): object | null
    savingsForReview(a: AccountState, b: object, v: unknown[], block: bigint): { pending: bigint } | undefined
    savingsFigure(key: string, read: object, block: number): { pendingUsdc: string } | undefined
    savingsOutFor(a: AccountState, r: object, amount: bigint): { pending: string } | undefined
    runners: Map<string, object>
    stopLoop(key: string): void
  }
  op.savingsBooked = () => true
  if (limitMs !== undefined) op.harvestReads = new HarvestReads(client as never, baseRegistry, 0, store.save, limitMs)
  const lines: string[] = []
  return {
    acc, chain, op, lines, client, saves: () => saves,
    /** A receipt whose logs are those of this op, its own event last. */
    lands: (o: StoredOp, logs: Log[], y: { block?: number; sender?: Address; hash?: Hex; tx?: Hex } = {}) => receipts.set(o.txHash!, { transactionHash: y.tx ?? (o.txHash as Hex), blockNumber: BigInt(y.block ?? o.block!), logs: [...logs, userOp(y.hash ?? (o.userOpHash as Hex), y.sender)] }),
    /** What one review knows, in the engine's order: the receipts, then the two books made of them. */
    review: async (block = 100, bal: object = { WETH: 10n ** 18n, USDC: 10n ** 9n }) => {
      const said = spyOn(console, 'error').mockImplementation((l: string) => void lines.push(l))
      try {
        const unread = await op.harvestUnreadFor(acc, BigInt(block))
        return { unread, harvested: op.harvestedForReview(acc, bal, BigInt(block)), pending: op.savingsForReview(acc, bal, [], BigInt(block))?.pending ?? 0n }
      } finally {
        said.mockRestore()
      }
    },
    /** No receipt of this op any more. */
    drops: (o: StoredOp) => receipts.delete(o.txHash!),
  }
}
const known = (weth: bigint, pending: bigint, since = T + 50) => ({ unread: false, harvested: weth ? { WETH: { amount: weth, since } } : {}, pending })
/** The facts as the ledger stores them. */
const stored = (o: StoredOp, logs: Log[], x: Partial<OpFacts> = {}): OpFacts => ({ ...factsFromLogs([...logs, userOp(o.userOpHash as Hex)], SAFE, BigInt(T + o.block!), o.userOpHash as Hex), txHash: o.txHash!, block: `${o.block}`, ...x })

afterEach(() => void setSystemTime())
/** The clock, `ms` later. */
const pass = (ms: number) => void setSystemTime(new Date(Date.now() + ms))

describe('the review right after a harvest', () => {
  test('knows both sides of it before the ledger does, and stores nothing', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual(known(700n, 30n))
    expect(o.facts).toBeUndefined()
    expect(w.saves()).toBe(0)
    expect(w.lines).toEqual([])
  })
  test('one receipt per harvest, whatever the reviews; the facts the ledger stores later change nothing', async () => {
    const o = harvest(50)
    const w = setup([o])
    const logs = collect(700n, 30n)
    w.lands(o, logs)
    expect(await w.review()).toEqual(known(700n, 30n))
    expect(await w.review(101)).toEqual(known(700n, 30n))
    expect(w.chain.reads.length).toBe(1)
    o.facts = stored(o, logs)
    expect(await w.review(102)).toEqual(known(700n, 30n))
    expect(w.chain.reads.length).toBe(1)
    // Nothing is kept of an op the ledger has.
    delete o.facts
    w.chain.down = true
    expect((await w.review(103)).unread).toBe(true)
  })
  test('one that collected nothing is known to have, and holds nothing back', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, [])
    expect(await w.review()).toEqual(known(0n, 0n))
  })
  test('its sale: the USDC it paid is savings', async () => {
    const [o, s] = [harvest(50), sale(60, 700n)]
    const w = setup([o, s])
    w.lands(o, collect(700n, 30n))
    w.lands(s, [paid(200n)])
    expect(await w.review()).toEqual(known(0n, 230n))
  })
  test('one of a young block is read again at each review, until another block cannot take its place', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    setSystemTime(new Date((T + 50) * 1_000 + HARVEST_SETTLED_MS - 1))
    await w.review()
    // The same op in another block, with other fees.
    w.lands(o, collect(900n, 30n), { block: 52 })
    expect(await w.review()).toEqual(known(900n, 30n, T + 52))
    // Gone from the chain: what was read of it no longer counts.
    w.lands(o, [], { hash: h(9) })
    expect((await w.review()).unread).toBe(true)
    w.lands(o, collect(700n, 30n))
    setSystemTime(new Date((T + 50) * 1_000 + HARVEST_SETTLED_MS))
    await w.review()
    const reads = w.chain.reads.length
    await w.review()
    expect(w.chain.reads.length).toBe(reads)
  })
  test('a read that fails says nothing of what was read before', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    setSystemTime(new Date((T + 60) * 1_000))
    await w.review()
    w.chain.down = true
    expect(await w.review()).toEqual(known(700n, 30n))
    expect(w.chain.reads.length).toBe(2)
  })
})

describe('what cannot be read is unknown, never nothing', () => {
  const unknown = async (change: (w: ReturnType<typeof setup>, o: StoredOp) => void) => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    change(w, o)
    return { w, o, r: await w.review() }
  }
  const nothing = { unread: true, harvested: {}, pending: 0n }
  test('no answer, then an answer: it says so, and the next review knows', async () => {
    const { w, r } = await unknown((w) => void (w.chain.down = true))
    expect(r).toEqual(nothing)
    w.chain.down = false
    expect(await w.review()).toEqual(known(700n, 30n))
  })
  test('a receipt without this op, of another account, of another transaction, or past the balances of this review', async () => {
    const other = { transaction: { tx: h(9) }, op: { hash: h(9) }, account: { sender: OTHER }, later: { block: 101 } }
    for (const x of Object.values(other)) expect((await unknown((w, o) => w.lands(o, collect(700n, 30n), x))).r).toEqual(nothing)
  })
  test('a row with no transaction, or with no userOp of its own: neither is asked for, and the facts of the second one count for nothing', async () => {
    for (const [x, why] of [[{ txHash: undefined }, 'its row has no transaction'], [{ userOpHash: undefined }, 'its row has no userOp']] as const) {
      const { w, o, r } = await unknown((_, o) => void Object.assign(o, x))
      expect(r).toEqual(nothing)
      expect(w.chain.reads).toEqual([])
      expect(w.lines).toEqual([expect.stringContaining(why)])
      setSystemTime(new Date(o.harvestUnread!.since + HARVEST_ALERT_MS))
      await w.review()
      expect(w.lines[1]).toStartWith('[alert]')
      o.facts = stored(harvest(50), collect(700n, 30n))
      expect(await w.review()).toEqual(nothing)
      setSystemTime()
    }
    // A swap that brings nothing into a book, or an owner's op, has no need of one.
    const s = sale(60, 200n, { savingsIn: undefined, userOpHash: undefined })
    expect(bookOps([{ ...s, facts: stored(s, []) }], 100)[0]!.facts).toBeDefined()
  })
  test('what is known of the others goes beside it: the least there is', async () => {
    const [a, b, s] = [harvest(50), harvest(55), sale(60, 100n)]
    const w = setup([a, b, s])
    w.lands(a, collect(700n, 30n))
    expect(await w.review()).toEqual({ unread: true, harvested: { WETH: { amount: 600n, since: T + 50 } }, pending: 30n })
    pass(HARVEST_RETRY_MS)
    w.lands(b, collect(1n, 1n))
    w.lands(s, [paid(9n)])
    expect(await w.review()).toEqual(known(601n, 40n))
  })
  test('a row with no block takes the one of its receipt; without a receipt its sale is still taken off', async () => {
    const [o, s] = [harvest(50, { block: undefined }), sale(60, 700n, { block: undefined })]
    const w = setup([o, s])
    w.lands(o, collect(900n, 30n), { block: 50 })
    expect(await w.review()).toEqual({ unread: true, harvested: { WETH: { amount: 200n, since: T + 50 } }, pending: 30n })
    pass(HARVEST_RETRY_MS)
    w.lands(s, [paid(200n)], { block: 60 })
    expect(await w.review()).toEqual(known(200n, 230n))
  })
  test("an owner's op with no block, or an entry with none, holds nothing back: only the sales wait, as before", async () => {
    const o = harvest(50)
    for (const x of [{ opId: 'own-1-transfer', kind: 'transfer' }, { opId: 'eng-1-1-op-9-enter_mint', kind: 'enter', step: 'enter_mint', pool: 'pool:WETH/USDC/3000' }]) {
      const w = setup([o, { ...x, state: 'confirmed', updatedAt: '' } as StoredOp])
      w.lands(o, collect(700n, 30n))
      expect(await w.review()).toEqual({ unread: false, harvested: null, pending: 30n })
    }
  })
})

describe('the block of what is read is checked at every use', () => {
  test('a review at an earlier block than the one that read it', async () => {
    const o = harvest(50, { block: 40 })
    const w = setup([o])
    w.lands(o, collect(700n, 30n), { block: 50 })
    expect(await w.review(60)).toEqual(known(700n, 30n))
    expect(await w.review(49)).toEqual({ unread: true, harvested: {}, pending: 0n })
    expect(await w.review(50)).toEqual(known(700n, 30n))
  })
  test('facts the ledger stored, of a later block or of another transaction', async () => {
    const o = harvest(50, { block: 40 })
    const w = setup([o])
    const logs = collect(700n, 30n)
    o.facts = stored(o, logs, { block: '50' })
    w.lands(o, logs, { block: 50 })
    expect(await w.review(49)).toEqual({ unread: true, harvested: {}, pending: 0n })
    expect(await w.review(50)).toEqual(known(700n, 30n, T + 40))
    expect(w.chain.reads.length).toBe(1)
    o.facts = stored(o, logs, { txHash: h(9), block: '40' })
    expect(await w.review(60)).toEqual(known(700n, 30n))
  })
  test('facts with no block, or with one that is no number, are of no review', () => {
    for (const block of [undefined, '', 'x', '-1', '5e1', ' 50']) {
      const o = harvest(50)
      const f = stored(o, collect(700n, 30n), { block })
      expect(unreadHarvests(bookOps([{ ...o, facts: f }], 100), 100).length).toBe(1)
      expect(unreadHarvests(bookOps([o], 100, () => f), 100).length).toBe(1)
    }
  })
  test('one whose row says a later block than its receipt is in these balances', () => {
    const o = harvest(50, { block: 101 })
    expect(harvestedOf(bookOps([{ ...o, facts: stored(o, collect(7n, 0n), { block: '50' }) }], 100), baseRegistry, 100)).toMatchObject({ WETH: { amount: 7n } })
  })
})

describe('rows that are the same operation count once', () => {
  const twins = () => [harvest(50), harvest(50, { opId: 'eng-1-2-op-3-harvest' })] as [StoredOp, StoredOp]
  test('two read here, one read here and one stored, and two stored', async () => {
    const [a, b] = twins()
    const w = setup([a, b])
    const logs = collect(700n, 30n)
    w.lands(a, logs)
    expect(await w.review()).toEqual(known(700n, 30n))
    expect(w.chain.reads.length).toBe(1)
    b.facts = stored(b, logs)
    expect(await w.review()).toEqual(known(700n, 30n))
    a.facts = stored(a, logs)
    expect(await w.review()).toEqual(known(700n, 30n))
  })
  test('a sale on two rows is taken off once and paid once', async () => {
    const [o, s] = [harvest(50), sale(60, 300n)]
    const t = { ...s, opId: 'eng-1-2-op-4-enter_swap', block: undefined } as StoredOp
    for (const [x, y] of [[s, t], [t, s]] as const) {
      const w = setup([o, { ...x }, { ...y }])
      w.lands(o, collect(700n, 30n))
      expect(await w.review()).toEqual({ unread: true, harvested: { WETH: { amount: 400n, since: T + 50 } }, pending: 30n })
      pass(HARVEST_RETRY_MS)
      w.lands(s, [paid(200n)])
      expect(await w.review()).toEqual(known(400n, 230n))
    }
  })
  test('of two rows, the one that says more: its facts, then its block', () => {
    const [a, b] = twins()
    const read = { ...b, facts: stored(b, collect(700n, 30n)) }
    for (const rows of [[a, read], [read, a]]) expect(harvestedOf(bookOps(rows, 100), baseRegistry, 100)).toMatchObject({ WETH: { amount: 700n } })
    // In a block past this review by one of its rows: not in these balances, whatever the other does not say.
    const [none, later] = [{ ...a, block: undefined }, { ...b, block: 101 }]
    for (const rows of [[none, later], [later, none]]) expect(unreadHarvests(bookOps(rows, 100), 100)).toEqual([])
    // The ledger's own reading goes before the one of a review.
    expect(harvestedOf(bookOps([read], 100, () => stored(b, collect(1n, 1n))), baseRegistry, 100)).toMatchObject({ WETH: { amount: 700n } })
  })
  test('in the savings figure and in the split of a withdrawal too, which read the stored facts alone', async () => {
    const [a, b] = twins()
    const w = setup([a, b])
    const logs = collect(700n, 30n)
    w.lands(a, logs)
    await w.review()
    const said = () => [w.op.savingsFigure(w.acc.accountKey, { usdc: 10n ** 9n, vaults: [] }, 100)?.pendingUsdc, w.op.savingsOutFor(w.acc, { block: 100n, vaults: [], usdc: 10n ** 9n }, 50n)?.pending]
    expect(said()).toEqual(['0', undefined])
    a.facts = stored(a, logs)
    b.facts = stored(b, logs)
    expect(said()).toEqual(['30', '30'])
  })
  test('two rows of one userOp that are not the same step both count: the mint still ends what is left to sell', () => {
    const [o, m] = [harvest(50), harvest(50, { opId: 'eng-1-1-op-51-enter_mint', kind: 'enter', step: 'enter_mint', savingsIn: undefined })]
    o.facts = stored(o, collect(700n, 30n))
    expect(harvestedOf(bookOps([o], 100), baseRegistry, 100)).toMatchObject({ WETH: { amount: 700n } })
    expect(harvestedOf(bookOps([o, m], 100), baseRegistry, 100)).toEqual({})
  })
  test('one collect on the rows of two ops of one transaction', () => {
    const logs = collect(700n, 30n)
    const [a, b] = [harvest(50), harvest(50, { opId: 'eng-1-2-op-3-harvest', userOpHash: h(77) })]
    for (const o of [a, b]) o.facts = { ...stored(a, logs), fees: stored(a, logs).fees }
    const books = bookOps([a, b], 100)
    expect(harvestedOf(books, baseRegistry, 100)).toMatchObject({ WETH: { amount: 700n } })
    expect(savingsOf(books, baseRegistry, { atBlock: 100 }).pending).toBe(30n)
  })
})

describe('a dip lowers what the ledger has for good, and nothing else', () => {
  const holds = (WETH: bigint, USDC = 10n ** 9n) => ({ WETH, USDC })
  test('while another harvest is not read: principal that comes back later is not harvested money', async () => {
    const [a, b] = [harvest(50), harvest(55)]
    a.facts = stored(a, collect(700n, 30n))
    const w = setup([a, b])
    expect(await w.review(100, holds(200n, 10n))).toEqual({ unread: true, harvested: { WETH: { amount: 200n, since: T + 50 } }, pending: 10n })
    expect(w.acc).toMatchObject({ harvestedCut: { WETH: { since: T + 50, cut: '500' } }, savingsCuts: { cuts: [{ block: 100, usdc: '10' }] } })
    expect(await w.review(101)).toEqual({ unread: true, harvested: { WETH: { amount: 200n, since: T + 50 } }, pending: 10n })
    // What the other one brought, once read, goes on top of what is left.
    pass(HARVEST_RETRY_MS)
    w.lands(b, collect(40n, 4n))
    expect(await w.review(102)).toEqual(known(240n, 10n))
  })
  test('of what only a review has read no cut is stored, and a receipt that changes leaves nothing behind', async () => {
    const o = harvest(50)
    const w = setup([o])
    setSystemTime(new Date((T + 60) * 1_000))
    w.lands(o, collect(700n, 30n))
    expect(await w.review(100, holds(200n, 10n))).toEqual(known(200n, 10n))
    expect(w.acc.harvestedCut).toBeUndefined()
    expect(w.acc.savingsCuts).toBeUndefined()
    expect(w.saves()).toBe(0)
    // The same op in another block, with less in it.
    w.lands(o, collect(300n, 20n), { block: 52 })
    expect(await w.review(101)).toEqual(known(300n, 20n, T + 52))
    // The ledger has it: from here on a dip is one of its own.
    o.facts = stored(o, collect(300n, 20n))
    await w.review(102, holds(100n, 5n))
    expect(await w.review(103)).toEqual(known(100n, 5n))
  })
  test('a harvest from before the cut that is read after it does not undo it', async () => {
    const [a, b] = [harvest(50), harvest(55)]
    b.facts = stored(b, collect(700n, 30n))
    const w = setup([a, b])
    await w.review(100, holds(200n, 10n))
    expect(w.acc.harvestedCut).toEqual({ WETH: { since: T + 55, cut: '500' } })
    pass(HARVEST_RETRY_MS)
    const logs = collect(40n, 4n)
    w.lands(a, logs)
    // Read by the review first, stored by the ledger later. The savings cut is what the Safe held at its block, after both.
    expect(await w.review(101)).toEqual(known(240n, 10n))
    a.facts = stored(a, logs)
    expect(await w.review(102)).toEqual(known(240n, 10n))
    expect(w.acc.harvestedCut).toEqual({ WETH: { since: T + 50, cut: '500' } })
  })
  test('a sale that may have landed is no dip', async () => {
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const s = sale(60, 500n, { state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: '3' })
    const w = setup([o, s])
    w.chain.nonce = (3n << 64n) | 8n
    expect(await w.review(100, holds(200n))).toEqual({ unread: true, harvested: { WETH: { amount: 200n, since: T + 50 } }, pending: 30n })
    expect(w.acc.harvestedCut).toBeUndefined()
  })
})

test('a reader that throws does not end the review: it says so, and nothing is known', async () => {
  const o = harvest(50, { state: 'submitted', block: undefined, nonce: 'not a number' })
  const w = setup([o])
  expect(await w.review()).toEqual({ unread: true, harvested: {}, pending: 0n })
  expect(w.lines).toEqual([expect.stringContaining('what its harvests brought was not read, nothing is placed in this review: ')])
})

describe('what one review reads', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => harvest(10 + i))
  test('so many at most, and those left the first of the next one', async () => {
    const ops = many(FACTS_PER_TICK + 1)
    const w = setup(ops)
    for (const o of ops) w.lands(o, collect(1n, 1n))
    expect((await w.review()).unread).toBe(true)
    expect(w.chain.reads.length).toBe(FACTS_PER_TICK)
    expect(w.lines.filter((l) => l.includes('others are read first')).length).toBe(1)
    expect(await w.review()).toMatchObject({ unread: false, harvested: { WETH: { amount: BigInt(ops.length) } }, pending: BigInt(ops.length) })
  })
  test('as many as it takes that always fail do not keep the next one from being read', async () => {
    const ops = many(FACTS_PER_TICK + 1)
    const w = setup(ops)
    for (const o of ops.slice(0, -1)) w.chain.broken.add(o.txHash!)
    w.lands(ops.at(-1)!, collect(1n, 1n))
    expect((await w.review()).pending).toBe(0n)
    expect(await w.review()).toMatchObject({ unread: true, pending: 1n })
  })
  test('one read of each block, however many harvests it has', async () => {
    const ops = Array.from({ length: 5 }, (_, i) => harvest(20 + i, { block: 50 }))
    const w = setup(ops)
    for (const o of ops) w.lands(o, collect(1n, 0n))
    expect((await w.review()).unread).toBe(false)
    expect(w.chain.blocks).toEqual([50n])
  })
  test('side by side, and no longer than the limit: an answer that comes late is there for the next review', async () => {
    const ops = many(3)
    const w = setup(ops, {}, 20)
    for (const o of ops) w.lands(o, collect(1n, 1n))
    let open = () => {}
    w.chain.gate = new Promise((done) => (open = done))
    const at = performance.now()
    expect((await w.review()).unread).toBe(true)
    expect(performance.now() - at).toBeLessThan(1_000)
    expect(w.chain.reads.length).toBe(3)
    expect(w.lines.every((l) => l.includes('no answer in the 20 ms of a review'))).toBe(true)
    open()
    await Bun.sleep(1)
    w.chain.down = true
    expect(await w.review()).toMatchObject({ unread: false, pending: 3n })
  })
  test('nonces and receipts end together: with both hanging, a review takes the limit once', async () => {
    const w = setup([harvest(50), harvest(60, { state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: '3' })], {}, 100)
    w.chain.nonce = 'hangs'
    w.chain.gate = new Promise(() => {})
    const at = performance.now()
    expect((await w.review()).unread).toBe(true)
    expect(performance.now() - at).toBeLessThan(190)
    expect(w.lines.length).toBe(2)
  })
  test('a nonce that hangs keeps no receipt from being read', async () => {
    const o = harvest(50)
    const w = setup([o, ...[3, 4, 5].map((lane) => harvest(60 + lane, { state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: `${lane}` }))], {}, 100)
    w.lands(o, collect(700n, 30n))
    w.chain.nonce = 'hangs'
    expect((await w.review()).unread).toBe(true)
    expect(w.chain.nonces).toBe(3)
    // The receipt was asked for all the same.
    expect((await w.review()).pending).toBe(30n)
  })
  test('one request of an op at a time: an answer from before never takes the place of a later one', async () => {
    const o = harvest(50)
    const w = setup([o], {}, 20)
    w.lands(o, collect(700n, 30n))
    let open = () => {}
    w.chain.gate = new Promise((done) => (open = done))
    for (const block of [100, 101, 102]) expect((await w.review(block)).unread).toBe(true)
    expect(w.chain.reads.length).toBe(1)
    w.chain.gate = null
    open()
    expect(await w.review(103)).toEqual(known(700n, 30n))
    expect(w.chain.reads.length).toBe(1)
  })
  test('a receipt that is not found is asked for less and less often; one that is not of the op, of a settled block, once', async () => {
    const o = harvest(50)
    const w = setup([o])
    const start = (T + 60) * 1_000
    const asked: number[] = []
    for (let s = 0; s <= 3_000; s++) {
      setSystemTime(new Date(start + s * 1_000))
      const n = w.chain.reads.length
      expect((await w.review()).unread).toBe(true)
      if (w.chain.reads.length > n) asked.push(s)
    }
    expect(asked).toEqual([0, 5, 15, 35, 75, 155, 315, 635, 1_235, 1_835, 2_435])
    // An answer of another transaction says nothing of this one: as if not found.
    w.lands(o, collect(700n, 30n), { tx: h(9) })
    pass(HARVEST_SETTLED_MS)
    const n = w.chain.reads.length
    for (let i = 0; i < 3; i++) await w.review()
    expect(w.chain.reads.length).toBe(n + 1)
    w.lands(o, [], { hash: h(9) })
    pass(HARVEST_SETTLED_MS)
    await w.review()
    pass(100 * HARVEST_SETTLED_MS)
    expect((await w.review()).unread).toBe(true)
    expect(w.chain.reads.length).toBe(n + 2)
    expect(w.lines.at(-1)).toContain('its receipt does not have the op')
  })
  test('one that was found and is no more: unknown again, and asked for soon', async () => {
    const o = harvest(50)
    const w = setup([o])
    setSystemTime(new Date((T + 60) * 1_000))
    for (const wait of [HARVEST_RETRY_MS, 2 * HARVEST_RETRY_MS]) {
      expect((await w.review()).unread).toBe(true)
      pass(wait)
    }
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual(known(700n, 30n))
    w.drops(o)
    expect((await w.review()).unread).toBe(true)
    w.lands(o, collect(700n, 30n))
    pass(HARVEST_RETRY_MS)
    expect(await w.review()).toEqual(known(700n, 30n))
  })
  test('one that is not of the op, of a young block, is asked for at each review', async () => {
    const o = harvest(50)
    const w = setup([o])
    setSystemTime(new Date((T + 60) * 1_000))
    w.lands(o, [], { hash: h(9) })
    for (let i = 0; i < 3; i++) expect((await w.review()).unread).toBe(true)
    expect(w.chain.reads.length).toBe(3)
    // Gone from there, it waits as any other that is not found.
    w.drops(o)
    for (let i = 0; i < 3; i++) await w.review()
    expect(w.chain.reads.length).toBe(4)
    pass(HARVEST_RETRY_MS)
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual(known(700n, 30n))
  })
  test('an op that leaves the account while it is waited for says why again when it is back', async () => {
    const o = harvest(50, { txHash: undefined })
    const w = setup([o])
    for (const ops of [[o], [], [o]]) {
      w.acc.ops = ops
      await w.review()
    }
    expect(w.lines.length).toBe(2)
  })
  test('nothing is kept of an op that is no longer on the account, nor of a stopped engine', async () => {
    const o = harvest(50)
    const w = setup([o])
    w.lands(o, collect(700n, 30n))
    await w.review()
    w.acc.ops = []
    await w.review()
    w.acc.ops = [o]
    await w.review()
    expect(w.chain.reads.length).toBe(2)
    w.op.runners.set(w.acc.accountKey, { timer: null })
    w.op.stopLoop(w.acc.accountKey)
    await w.review()
    expect(w.chain.reads.length).toBe(3)
  })
})

describe('no silent hold', () => {
  test('each op says why, once per reason, and again when the reason is another', async () => {
    const [a, b] = [harvest(50), harvest(51, { txHash: undefined })]
    const w = setup([a, b])
    for (const block of [100, 101, 102]) await w.review(block)
    expect(w.lines.length).toBe(2)
    expect(w.lines[0]).toContain(`${a.opId}: what this harvest brought is not known, nothing is placed until it is: its receipt is not found`)
    expect(w.lines[1]).toContain(`${b.opId}: what this harvest brought is not known, nothing is placed until it is: its row has no transaction`)
    w.chain.down = true
    pass(HARVEST_RETRY_MS)
    await w.review()
    expect(w.lines.slice(2)).toEqual([expect.stringContaining('its receipt was not read: rpc down')])
    w.chain.down = false
    w.lands(a, collect(1n, 1n), { block: 104 })
    await w.review()
    expect(w.lines.slice(3)).toEqual([expect.stringContaining('its receipt is of a block past this review')])
  })
  test('one alert after an hour, also over a restart; the wait goes on, and ends when it is read', async () => {
    const o = harvest(50)
    const w = setup([o])
    const alerts = () => w.lines.filter((l) => l.startsWith('[alert]'))
    const start = (T + 5_000) * 1_000
    setSystemTime(new Date(start))
    await w.review()
    expect(o.harvestUnread).toEqual({ since: start })
    expect(collapseFailed([o])[0]).not.toHaveProperty('harvestUnread')
    expect(w.saves()).toBe(1)
    setSystemTime(new Date(start + HARVEST_ALERT_MS - 1))
    w.op.harvestReads.forget(w.acc.accountKey)
    await w.review()
    expect(alerts()).toEqual([])
    setSystemTime(new Date(start + HARVEST_ALERT_MS))
    await w.review()
    expect(alerts()).toEqual([`[alert] 5a7e6260 places nothing: what a harvest brought is not known after 60 min: ${o.opId} (its receipt is not found)`])
    setSystemTime(new Date(start + 48 * HARVEST_ALERT_MS))
    w.op.harvestReads.forget(w.acc.accountKey)
    expect((await w.review()).unread).toBe(true)
    expect(alerts().length).toBe(1)
    expect(w.saves()).toBe(2)
    pass(HARVEST_RETRY_MS)
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual(known(700n, 30n))
    expect(o.harvestUnread).toBeUndefined()
    expect(w.saves()).toBe(3)
  })
})

describe('a harvest signed by an engine that stopped before it knew how it ended', () => {
  const out = (x: Partial<StoredOp> = {}) => harvest(50, { state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: '3', ...x })
  const at = (nonce: number) => (3n << 64n) | BigInt(nonce)
  test('its nonce says whether it may be in these balances', async () => {
    const w = setup([out()])
    w.chain.nonce = at(7)
    expect((await w.review()).unread).toBe(false)
    w.chain.nonce = at(8)
    expect((await w.review()).unread).toBe(true)
    expect(w.lines).toEqual([expect.stringContaining('its nonce is spent and its row does not say yet by what')])
    w.chain.nonce = null
    expect((await w.review()).unread).toBe(true)
    expect(w.lines[1]).toContain('whether it landed was not read: rpc down')
  })
  test('any of its signed copies may be the one: those of its row, those of before, and those still watched', async () => {
    // Signed at 7 and again at 8: 7 landed, so the account's next nonce is 8.
    const copies = { nonces: ['7', '8'], nonce: '8' }
    for (const [x, carried] of [[copies, undefined], [{ nonce: '8' }, [at(7)]], [copies, [at(8)]], [{ nonce: '7' }, [at(8)]]] as const) {
      const o = out(x as Partial<StoredOp>)
      const w = setup([o], carried ? { carried: carried.map((nonce) => ({ storedId: o.opId, nonce })) } : {})
      w.chain.nonce = at(7)
      expect((await w.review()).unread).toBe(false)
      w.chain.nonce = at(8)
      expect((await w.review()).unread).toBe(true)
      expect(w.chain.nonces).toBe(2)
    }
  })
  test('another op has its nonce: it did not land; no nonce at all: not known', async () => {
    const w = setup([out(), sale(60, 1n, { savingsIn: undefined, nonce: '7', nonceKey: '3' })])
    w.chain.nonce = at(8)
    expect((await w.review()).unread).toBe(false)
    expect((await setup([out({ nonce: undefined })]).review()).unread).toBe(true)
  })
  test('its row settles: known, whichever way', async () => {
    const o = out()
    const w = setup([o])
    w.chain.nonce = at(8)
    expect((await w.review()).unread).toBe(true)
    Object.assign(o, { state: 'confirmed', block: 50, txHash: h(50) })
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual(known(700n, 30n))
    Object.assign(o, { state: 'failed', block: undefined })
    expect(await w.review()).toEqual(known(0n, 0n))
  })
  test('one it saw land is read by its receipt; one of a later block is not in these balances', async () => {
    const o = out({ block: 50, txHash: h(50) })
    const w = setup([o])
    expect((await w.review()).unread).toBe(true)
    pass(HARVEST_RETRY_MS)
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual(known(700n, 30n))
    expect((await w.review(49)).unread).toBe(false)
    expect(w.chain.nonces).toBe(0)
  })
  test('a sale of a harvest that may have landed is taken off what is left to sell', async () => {
    const [o, s] = [harvest(50), out({ ...sale(60, 500n), state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: '3' })]
    const w = setup([o, s])
    w.lands(o, collect(700n, 30n))
    w.chain.nonce = at(8)
    expect(await w.review()).toEqual({ unread: true, harvested: { WETH: { amount: 200n, since: T + 50 } }, pending: 30n })
    w.chain.nonce = at(7)
    expect(await w.review()).toEqual(known(700n, 30n))
  })
  test('a closed row whose signed copy is still watched; the copies of one lane cost one read', async () => {
    const [a, b] = [out({ state: 'failed' }), out({ opId: 'eng-1-1-op-51-harvest', state: 'failed', userOpHash: h(77), nonce: '9' })]
    const w = setup([a, b], { carried: [{ storedId: a.opId, nonce: at(7) }, { storedId: b.opId, nonce: at(9) }] })
    w.chain.nonce = at(8)
    expect((await w.review()).unread).toBe(true)
    expect(w.chain.nonces).toBe(1)
    expect(w.lines).toEqual([expect.stringContaining(a.opId)])
    w.acc.carried = undefined
    expect((await w.review()).unread).toBe(false)
  })
})

test('which ops count as unread', () => {
  const ids = (ops: StoredOp[]) => unreadHarvests(bookOps(ops, 100), 100).map((o) => o.block)
  expect(ids([harvest(50), harvest(100), harvest(101), harvest(60, { block: undefined })])).toEqual([50, 100, undefined])
  const read = harvest(52)
  expect(ids([harvest(50, { state: 'submitted' }), harvest(51, { state: 'failed' }), { ...read, facts: stored(read, []) }, harvest(53, { opId: 'own-1-stop' })])).toEqual([])
  // A swap that is no harvest's sale brings nothing into a book; an account without a savings book still harvests.
  expect(ids([sale(50, 1n, { savingsIn: undefined }), harvest(51, { savingsIn: undefined }), sale(52, 1n)])).toEqual([51, 52])
})

test('the one rule of a receipt', () => {
  const o = harvest(50)
  const r = (x: Partial<Landed> = {}): Landed => ({ transactionHash: o.txHash as Hex, blockNumber: 50n, logs: [userOp(o.userOpHash as Hex)], ...x })
  const says = (y: Landed, op: StoredOp = o) => receiptRefusal(op, y, SAFE, 50n, baseRegistry)
  expect(says(r())).toBeUndefined()
  expect(says(r({ transactionHash: o.txHash!.toUpperCase().replace('0X', '0x') as Hex }))).toBeUndefined()
  expect(says(r({ transactionHash: h(9) }))).toBe('other transaction')
  expect(says(r({ blockNumber: 51n }))).toBe('later')
  expect(says(r({ logs: [] }))).toBe('no event')
  expect(says(r({ logs: [userOp(o.userOpHash as Hex, OTHER)] }))).toBe('no event')
  expect(says(r({ logs: [{ ...userOp(o.userOpHash as Hex), address: OTHER }] }))).toBe('no event')
  // An owner's transaction has no userOp of its own.
  expect(says(r({ logs: [] }), { ...o, opId: 'own-1-transfer' })).toBeUndefined()
})
