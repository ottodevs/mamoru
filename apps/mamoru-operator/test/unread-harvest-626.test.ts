// otto/mamoru#626: the review right after a harvest took its fees for ordinary money, because the ledger reads the receipt
// minutes later. The operator reads it itself for the review; what it cannot read is unknown, never nothing.
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionNonceKey } from '@mamoru/account/sessions'
import { decide, type Observation } from '@mamoru/decide'
import { conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, grantKey, v7EnginePolicy, withEngineSettings } from '@mamoru/policy'
import { address, baseRegistry, entryPointV07Abi, registryFor } from '@mamoru/registry'
import { encodeAbiParameters, encodeEventTopics, parseAbi, TransactionReceiptNotFoundError, type Address, type Hex, type Log } from 'viem'
import { BOOKS_ALERT_AGAIN_MS, BOOKS_KEPT, HARVEST_ALERT_MS, HARVEST_RETRY_MS, HARVEST_SETTLED_MS, HarvestReads } from '../src/harvest-reads.ts'
import { bookOps, harvestedOf, unreadHarvests } from '../src/harvested.ts'
import { collapseFailed, Operator } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import { parseState, StateStore, type AccountState, type StoredOp } from '../src/state.ts'
import { savingsOf } from '../src/savings.ts'
import { FACTS_PER_TICK, factsFromLogs, receiptRefusal, type OpFacts } from '../src/yield-receipts.ts'
import { POOLS, WETH } from './hold-world-618.ts'
import { ctx, quiet, sign, TO, world } from './owner-world.ts'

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
/** The operator with these ops, and a chain with these receipts. `dir`: its state file, and the account that is in it already. */
function setup(ops: StoredOp[], x: { carried?: { storedId: string; nonce: bigint }[]; cfg?: object; dir?: string } = {}, limitMs?: number) {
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
  const KEY = '5a7e6260'
  const file = x.dir === undefined ? undefined : new StateStore(x.dir)
  const acc = file?.state.accounts[KEY] ?? ({ accountKey: KEY, policyId: 'conservador-live-v8', active: true, ctx: { address: SAFE, ownerSigner: 'own' }, ops, ...(x.carried ? { carried: x.carried } : {}) } as unknown as AccountState)
  let saves = 0
  if (file) file.state.accounts[KEY] = acc
  const store = { state: file?.state ?? { accounts: { [KEY]: acc } }, save: () => (saves++, file?.save()) } as unknown as StateStore
  const op = new Operator({ chainId: 8453, registry: baseRegistry, ...x.cfg } as never, client as never, { address: OTHER } as unknown as Relayer, store) as unknown as {
    harvestReads: HarvestReads
    savingsBooked(a: AccountState): boolean
    booksForReview(a: AccountState, b: object, v: unknown[], block: bigint): Promise<{ unread: boolean; harvested: object | null; savings?: { pending: bigint; shares: object } | null }>
    savingsFigure(key: string, read: object, block: number): { pendingUsdc: string } | undefined
    savingsOutFor(a: AccountState, r: object, amount: bigint): Pick<StoredOp, 'savingsOut' | 'savingsUnsplit'>
    runners: Map<string, object>
    stopLoop(key: string): void
  }
  op.savingsBooked = () => true
  if (limitMs !== undefined) op.harvestReads = new HarvestReads(client as never, baseRegistry, 0, store.save, () => 9_000, limitMs)
  const lines: string[] = []
  return {
    acc, chain, op, lines, client, store, saves: () => saves,
    /** A receipt whose logs are those of this op, its own event last. */
    lands: (o: StoredOp, logs: Log[], y: { block?: number; sender?: Address; hash?: Hex; tx?: Hex } = {}) => receipts.set(o.txHash!, { transactionHash: y.tx ?? (o.txHash as Hex), blockNumber: BigInt(y.block ?? o.block!), logs: [...logs, userOp(y.hash ?? (o.userOpHash as Hex), y.sender)] }),
    /** What one review knows. */
    review: async (block = 100, bal: object = { WETH: 10n ** 18n, USDC: 10n ** 9n }, vaults: unknown[] = []) => {
      // Only its own lines: what another test left running can say something meanwhile.
      const said = spyOn(console, 'error').mockImplementation((l: unknown) => void (`${l}`.includes(KEY) && lines.push(`${l}`)))
      try {
        const { unread, harvested, savings } = await op.booksForReview(acc, bal, vaults, BigInt(block))
        return { unread, harvested, pending: savings === null ? 'unknown' : (savings?.pending ?? 0n) }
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
    for (let i = 0; i < 3; i++) expect(await w.review()).toEqual(known(700n, 30n))
    expect(w.chain.reads.length).toBe(2)
    // It is still asked for later, and what it says then counts.
    pass(HARVEST_RETRY_MS)
    w.chain.down = false
    w.lands(o, collect(900n, 30n), { block: 52 })
    expect(await w.review()).toEqual(known(900n, 30n, T + 52))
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
    pass(HARVEST_RETRY_MS)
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
    const said = () => [w.op.savingsFigure(w.acc.accountKey, { usdc: 10n ** 9n, vaults: [] }, 100)?.pendingUsdc, w.op.savingsOutFor(w.acc, { block: 100n, vaults: [], usdc: 10n ** 9n }, 50n).savingsOut?.pending]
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

describe('a dip lowers for good all that was harvested up to it: what the Safe held is not a receipt', () => {
  const holds = (WETH: bigint, USDC = 10n ** 9n) => ({ WETH, USDC })
  const has = (weth: bigint, pending: bigint, unread = false, since = T + 50) => ({ unread, harvested: { WETH: { amount: weth, since } }, pending })
  const cut = (block: number, held: bigint) => ({ token: 'WETH', block, held: `${held}` })
  test('while another harvest is not read: principal that comes back later is not harvested money', async () => {
    const [a, b] = [harvest(50), harvest(55)]
    a.facts = stored(a, collect(700n, 30n))
    const w = setup([a, b])
    expect(await w.review(100, holds(200n, 10n))).toEqual(has(200n, 10n, true))
    expect(w.acc).toMatchObject({ harvestedCuts: [cut(100, 200n)], savingsCuts: { cuts: [{ block: 100, usdc: '10' }] } })
    expect(await w.review(101)).toEqual(has(200n, 10n, true))
    // What the other one brought was in what was left.
    pass(HARVEST_RETRY_MS)
    const logs = collect(40n, 4n)
    w.lands(b, logs)
    expect(await w.review(102)).toEqual(known(200n, 10n))
    b.facts = stored(b, logs)
    expect(await w.review(103)).toEqual(known(200n, 10n))
    // One of a later block was not.
    const c = harvest(103)
    w.acc.ops.push(c)
    w.lands(c, collect(5n, 1n))
    expect(await w.review(104)).toEqual(known(205n, 11n))
  })
  test('of what only a review has read, too, whatever its receipt becomes', async () => {
    const o = harvest(50)
    const w = setup([o])
    setSystemTime(new Date((T + 60) * 1_000))
    w.lands(o, collect(700n, 30n))
    expect(await w.review(100, holds(200n, 10n))).toEqual(known(200n, 10n))
    // 500 of principal come.
    expect(await w.review(101, holds(700n, 500n))).toEqual(known(200n, 10n))
    // The same op in another block, with less in it; then the ledger has it.
    w.lands(o, collect(300n, 20n), { block: 52 })
    expect(await w.review(102)).toEqual(known(200n, 10n, T + 52))
    w.lands(o, collect(150n, 5n), { block: 53 })
    expect(await w.review(103)).toEqual(known(150n, 5n, T + 53))
    o.facts = stored(o, collect(700n, 30n))
    expect(await w.review(104)).toEqual(known(200n, 10n))
    expect([w.acc.harvestedCuts, w.acc.savingsCuts?.cuts]).toEqual([[cut(100, 200n)], [{ block: 100, usdc: '10' }]])
  })
  test('of one that nobody had read at all, in both books', async () => {
    const o = harvest(50)
    const w = setup([o])
    expect(await w.review(100, holds(200n, 10n))).toEqual({ unread: true, harvested: {}, pending: 0n })
    pass(HARVEST_RETRY_MS)
    w.lands(o, collect(700n, 30n))
    expect(await w.review(101, holds(700n, 510n))).toEqual(known(200n, 10n))
    // The figure and the split of a withdrawal say the same once the ledger has it.
    o.facts = stored(o, collect(700n, 30n))
    expect(w.op.savingsFigure(w.acc.accountKey, { usdc: 10n ** 9n, vaults: [] }, 101)?.pendingUsdc).toBe('10')
    expect(w.op.savingsOutFor(w.acc, { block: 101n, vaults: [], usdc: 10n ** 9n }, 50n).savingsOut?.pending).toBe('10')
  })
  test('while one waits, the same balance is stored once; with all of them read nothing is stored', async () => {
    const [a, b] = [harvest(50), harvest(55, { txHash: undefined })]
    a.facts = stored(a, collect(700n, 30n))
    const w = setup([a, b])
    const writes = []
    for (const block of [100, 101, 102]) writes.push((await w.review(block, holds(900n, 90n)), w.saves()))
    expect([w.acc.harvestedCuts, w.acc.savingsCuts?.cuts]).toEqual([[cut(100, 900n)], [{ block: 100, usdc: '90' }]])
    expect([writes[1]! > 0, writes[1]! - writes[0]!, writes[2]! - writes[1]!]).toEqual([true, 0, 0])
    w.acc.ops = [a]
    const saves = w.saves()
    for (const block of [103, 104]) expect(await w.review(block)).toEqual(known(700n, 30n))
    expect(w.saves()).toBe(saves)
  })
  test('of one block the lowest is stored, however many times it is read', async () => {
    const [VAULT, other] = ['vault:gtUSDCp', 'vault:waBasUSDC']
    // One with no block can lie between a block and itself, as far as its row says.
    const w = setup([harvest(55, { txHash: undefined, block: undefined })])
    const read = ([WETH, USDC, shares]: readonly [bigint, bigint, bigint]) => w.review(100, holds(WETH, USDC), [{ name: VAULT, shares, assets: shares }, { name: other, shares: 7n, assets: 7n }])
    const now = () => [w.acc.harvestedCuts, w.acc.savingsCuts?.cuts]
    const is = ([WETH, USDC, shares]: readonly [bigint, bigint, bigint]) => [[cut(100, WETH)], [{ block: 100, usdc: `${USDC}`, shares: { [VAULT]: `${shares}`, [other]: '7' } }]]
    const five = [5n, 5n, 5n] as const
    await read(five)
    const saves = w.saves()
    for (let i = 0; i < 10_000; i++) await read(five)
    expect([now(), w.saves()]).toEqual([is(five), saves])
    for (const [seen, kept] of [[[4n, 6n, 6n], [4n, 5n, 5n]], [[6n, 4n, 6n], [4n, 4n, 5n]], [[6n, 6n, 4n], [4n, 4n, 4n]], [[9n, 9n, 9n], [4n, 4n, 4n]]] as const) {
      await read(seen)
      expect(now()).toEqual(is(kept))
    }
  })
  test('what one review takes off both books is one write', async () => {
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const w = setup([o])
    expect(await w.review(100, holds(200n, 10n))).toEqual(known(200n, 10n))
    expect([w.acc.harvestedCuts?.length, w.acc.savingsCuts?.cuts.length, w.saves()]).toEqual([1, 1, 1])
    // Of one book alone too, and nothing when there is nothing new.
    for (const [bal, saves] of [[holds(200n, 9n), 2], [holds(100n, 9n), 3], [holds(100n, 9n), 3]] as const) {
      await w.review(101, bal)
      expect(w.saves()).toBe(saves)
    }
  })
  test('the last Stop is on the stored balances as soon as its block is known, with nothing else to write', async () => {
    const stop = (n: number) => ({ opId: `own-${n}-exit`, kind: 'exit', state: 'confirmed', block: n, txHash: h(n), updatedAt: '' }) as StoredOp
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const w = setup([o])
    await w.review(100, holds(700n, 10n))
    expect([w.acc.savingsCuts, w.saves()]).toEqual([{ epoch: '', cuts: [{ block: 100, usdc: '10' }] }, 1])
    w.acc.ops.push(stop(40))
    for (const _ of [1, 2]) await w.review(100, holds(700n, 10n))
    expect([w.acc.savingsCuts, w.saves()]).toEqual([{ epoch: 'own-40-exit', cuts: [{ block: 100, usdc: '10' }] }, 2])
    // With no balance stored there is nothing to put it on.
    const none = setup([stop(40), o])
    await none.review(100, holds(700n, 30n))
    expect([none.acc.savingsCuts, none.saves()]).toEqual([undefined, 0])
  })
  test('a sale that may have landed is no dip', async () => {
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const s = sale(60, 500n, { state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: '3' })
    const w = setup([o, s])
    w.chain.nonce = (3n << 64n) | 8n
    expect(await w.review(100, holds(200n))).toEqual(has(200n, 30n, true))
    // The same balance again: it may have landed between the two, with as much of principal after it.
    expect(await w.review(101, holds(200n))).toEqual({ unread: true, harvested: {}, pending: 30n })
    // It did, before those two.
    Object.assign(s, { state: 'confirmed', block: 60, txHash: h(60) })
    w.lands(s, [paid(9n)])
    expect(await w.review(102)).toEqual(known(200n, 39n))
  })
  test('a cut of the form before this one has no block: what was harvested up to now is not sold, and what comes next is', async () => {
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const w = setup([o])
    w.acc.harvestedCut = { WETH: { since: T + 50, cut: '500' } }
    expect(await w.review()).toEqual(known(0n, 30n))
    expect(w.acc).not.toHaveProperty('harvestedCut')
    const c = harvest(101)
    w.acc.ops.push(c)
    w.lands(c, collect(5n, 1n))
    expect(await w.review(102)).toEqual(known(5n, 31n, T + 101))
  })
})

describe('a row that says something that is no number is one row\'s problem', () => {
  const lost = (x: Partial<StoredOp>) => ({ state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: '3', ...x }) as const
  const bad = [{ nonce: 'x' }, { nonceKey: 'x' }, { nonces: ['7', 'x'] }] as Partial<StoredOp>[]
  test('it is unread, and a sale that may have landed is still taken off: 700 harvested, 500 sold, 200 left', async () => {
    for (const x of bad) {
      const o = harvest(50)
      o.facts = stored(o, collect(700n, 30n))
      const [s, m] = [sale(60, 500n, lost({})), harvest(61, lost(x))]
      const w = setup([o, m, s])
      w.chain.nonce = (3n << 64n) | 8n
      // 500 of principal on the Safe beside them.
      expect(await w.review()).toEqual({ unread: true, harvested: { WETH: { amount: 200n, since: T + 50 } }, pending: 30n })
      expect(w.lines).toEqual([expect.stringContaining(`${m.opId}: what this harvest brought is not known, nothing is placed until it is: whether it landed was not read: `), expect.stringContaining(s.opId)])
      // A sale that says it is taken off as well.
      const alone = setup([o, sale(60, 500n, lost(x))])
      expect(await alone.review()).toEqual({ unread: true, harvested: { WETH: { amount: 200n, since: T + 50 } }, pending: 30n })
    }
  })
  test('one that landed takes no nonce from any other, nor does an op of the owner', async () => {
    const own = { opId: 'own-1-renew', kind: 'renew', state: 'confirmed', block: 61, nonce: '7', nonceKey: '3', updatedAt: '' } as unknown as StoredOp
    const w = setup([harvest(50, lost({})), sale(60, 1n, { savingsIn: undefined, nonce: 'x', nonceKey: '3' }), own])
    w.chain.nonce = (3n << 64n) | 8n
    expect((await w.review()).unread).toBe(true)
    w.chain.nonce = (3n << 64n) | 7n
    expect((await w.review()).unread).toBe(false)
  })
})

describe('books that cannot be made', () => {
  const broken = () => {
    const [o, d] = [harvest(50), harvest(55)]
    o.facts = stored(o, collect(700n, 30n))
    d.facts = { ...stored(d, collect(1n, 1n)) }
    d.facts.fees = [{ ...d.facts.fees[0]!, fee0: 'x' }]
    return { d, w: setup([o, d]) }
  }
  test('nothing is known of the harvests nor of the savings, nothing is placed, and no cut is stored; the review goes on', async () => {
    const { d, w } = broken()
    for (const block of [100, 101]) expect(await w.review(block, { WETH: 200n, USDC: 10n })).toEqual({ unread: true, harvested: null, pending: 'unknown' })
    expect([w.acc.harvestedCuts, w.acc.savingsCuts]).toEqual([undefined, undefined])
    expect(w.lines).toEqual([expect.stringContaining('the books of its harvests cannot be made, nothing is placed and nothing of them is sold until they can: ')])
    d.facts = stored(d, collect(1n, 1n))
    expect(await w.review(102)).toEqual(known(701n, 31n))
  })
  test('the savings book alone is enough', async () => {
    const { d, w } = broken()
    Object.assign(d.facts!.fees[0]!, { fee0: '1', fee1: 'x' })
    delete w.acc.ops[0]!.facts
    w.lands(w.acc.ops[0]!, collect(700n, 30n))
    w.acc.savingsCuts = { epoch: '', cuts: [{ block: 60, usdc: 'x' }] }
    d.facts = stored(d, collect(1n, 1n))
    expect(await w.review()).toEqual({ unread: true, harvested: null, pending: 'unknown' })
    // One whose policy keeps no savings has none, and nothing of them holds it.
    w.op.savingsBooked = () => false
    expect(await w.review()).toEqual(known(701n, 0n))
    d.facts = null as never
    w.acc.harvestedCuts = [{ token: 'WETH', block: 60, held: 'x' }]
    expect(await w.review()).toEqual({ unread: true, harvested: null, pending: 0n })
  })
  test('since when is stored on the account, so a restart neither puts its alert off nor repeats it; three writes from the first to the last', async () => {
    const { d, w } = broken()
    const good = d.facts!.fees[0]!.fee1
    const start = (T + 5_000) * 1_000
    const alerts = () => w.lines.filter((l) => l.startsWith('[alert]')).length
    const [first, day] = [HARVEST_ALERT_MS, BOOKS_ALERT_AGAIN_MS]
    const told = { since: start, told: start + first }
    for (const [ms, unmade, sent, saves] of [[0, { since: start }, 0, 1], [1, { since: start }, 0, 1], [first - 1, { since: start }, 0, 1], [first, told, 1, 2], [first + day - 1, told, 1, 2]] as const) {
      setSystemTime(new Date(start + ms))
      w.op.harvestReads.forget(w.acc.accountKey)
      await w.review()
      expect([w.acc.booksUnmade, alerts(), w.saves()]).toEqual([unmade, sent, saves])
    }
    d.facts!.fees = [{ ...d.facts!.fees[0]!, fee0: '1', fee1: good }]
    expect((await w.review()).unread).toBe(false)
    expect([w.acc.booksUnmade, w.saves()]).toEqual([undefined, 3])
  })
  test('it is an alert again once a day', async () => {
    const { w } = broken()
    const start = (T + 5_000) * 1_000
    const sent = []
    for (const ms of [0, HARVEST_ALERT_MS, HARVEST_ALERT_MS + BOOKS_ALERT_AGAIN_MS - 1, HARVEST_ALERT_MS + BOOKS_ALERT_AGAIN_MS + 5, HARVEST_ALERT_MS + 2 * BOOKS_ALERT_AGAIN_MS + 4, HARVEST_ALERT_MS + 2 * BOOKS_ALERT_AGAIN_MS + 5]) {
      setSystemTime(new Date(start + ms))
      await w.review()
      sent.push(w.lines.flatMap((l) => / after (\d+) min: /.exec(l)?.[1] ?? []).join())
    }
    expect(sent).toEqual(['', '60', '60', '60,1500', '60,1500', '60,1500,2940'])
  })
  const stop = (block: number | undefined) => ({ opId: `own-${block}-exit`, kind: 'exit', state: 'confirmed', block, txHash: h(block ?? 1), updatedAt: '' }) as StoredOp
  test('what was held is kept for as long as a review can read behind what emptied its book; it goes in one write with the first block that has books', async () => {
    for (const [chainId, back] of [[8453, 9_000], [143, 6_000]] as const) {
      const o = harvest(50)
      o.facts = stored(o, collect(700n, 30n))
      const late = stop(undefined)
      const w = setup([o, stop(70)], { cfg: { chainId, registry: registryFor(chainId) } })
      w.acc.harvestedCuts = [60, 72].map((block) => ({ token: 'WETH', block, held: '5' }))
      w.acc.savingsCuts = { epoch: 'own-70-exit', cuts: [60, 72].map((block) => ({ block, usdc: '5' })) }
      const now = () => [w.acc.harvestedCuts!.map((c) => c.block), w.acc.savingsCuts!.cuts.map((c) => c.block), w.acc.booksFloor, w.saves()]
      // However far behind the one before it, while nothing has gone.
      for (const block of [70 + back - 1, 65, 70 + back - 1]) {
        expect((await w.review(block)).unread).toBe(false)
        expect(now()).toEqual([[60, 72], [60, 72], undefined, 0])
      }
      // One that emptied the book again, whose block is known later than that of the next one to go.
      w.acc.ops.push(late)
      expect((await w.review(80 + back)).unread).toBe(false)
      expect(now()).toEqual([[72], [72], 80, 1])
      expect(await w.review(79)).toEqual({ unread: true, harvested: null, pending: 'unknown' })
      expect(w.lines).toEqual([expect.stringContaining('this review is of block 79, and what was held before 80 is not kept any more')])
      expect((await w.review(80)).unread).toBe(false)
      Object.assign(late, { block: 75, opId: 'own-75-exit' })
      const saves = w.saves()
      expect((await w.review(75 + back)).unread).toBe(false)
      expect(now()).toEqual([[], [], 80, saves + 1])
    }
  })
  test('that block is in the state file: one block time later on another, nothing that is gone is asked for', async () => {
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const mint = { ...sale(400, 0n), opId: 'eng-1-1-op-400-enter_mint', step: 'enter_mint', savingsIn: undefined, tokenIn: undefined, amountIn: undefined } as StoredOp
    const dir = mkdtempSync(join(tmpdir(), 'books-626-'))
    const boot = (blockTimeMs: number) => setup([o, mint], { dir, cfg: { blockTimeMs } })
    const holds = (WETH: bigint, USDC: bigint) => ({ WETH, USDC })
    const nothing = { unread: true, harvested: null, pending: 'unknown' }
    // 6,000 blocks: 200 held of 700, principal back in, and a mint that used the token.
    const a = boot(300)
    expect(await a.review(100, holds(200n, 10n))).toEqual(known(200n, 10n))
    expect(await a.review(300, holds(700n, 700n))).toEqual(known(200n, 10n))
    expect(await a.review(6_399, holds(700n, 700n))).toEqual(known(0n, 10n))
    expect([a.acc.harvestedCuts?.length, a.acc.booksFloor]).toEqual([1, undefined])
    expect(await a.review(6_400, holds(700n, 700n))).toEqual(known(0n, 10n))
    expect(await a.review(399, holds(700n, 700n))).toEqual(nothing)
    const since = a.acc.booksUnmade!.since
    // 9,000 from the next start on.
    const b = boot(200)
    expect(b.acc).not.toBe(a.acc)
    expect(b.acc).toMatchObject({ booksFloor: 400, booksUnmade: { since }, harvestedCuts: [], savingsCuts: { cuts: [{ block: 100, usdc: '10' }] } })
    setSystemTime(new Date(since + HARVEST_ALERT_MS))
    expect(await b.review(300, holds(700n, 700n))).toEqual(nothing)
    expect(b.lines.filter((l) => l.startsWith('[alert]')).length).toBe(1)
    expect(boot(200).acc.booksUnmade).toEqual({ since, told: since + HARVEST_ALERT_MS })
    expect(await b.review(400, holds(700n, 700n))).toEqual(known(0n, 10n))
    const c = boot(200)
    expect(c.acc).not.toHaveProperty('booksUnmade')
    expect([c.acc.booksFloor, (await c.review(399)).unread]).toEqual([400, true])
  })
  test('nor does one with the balances of too many reviews, until enough of them have gone', async () => {
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const kept = (n: number) => Array.from({ length: n }, (_, i) => 60 + i)
    const full = (ops: StoredOp[], n: number) => {
      const [w, v] = [setup(ops), setup(ops)]
      w.acc.harvestedCuts = kept(n).flatMap((block) => ['WETH', 'cbBTC'].map((token) => ({ token, block, held: '5' })))
      v.acc.savingsCuts = { epoch: '', cuts: kept(n).map((block) => ({ block, usdc: '5' })) }
      return [w, v]
    }
    const left = (x: ReturnType<typeof setup>) => new Set([...(x.acc.harvestedCuts ?? []), ...(x.acc.savingsCuts?.cuts ?? [])].map((c) => c.block)).size
    for (const [n, unread] of [[BOOKS_KEPT, false], [BOOKS_KEPT + 1, true]] as const) for (const x of full([o], n)) {
      expect([(await x.review(100_000, { WETH: 1n, USDC: 1n })).unread, x.lines.length, left(x)]).toEqual([unread, unread ? 1 : 0, unread ? n : n + 1])
    }
    // A Stop of after the 11th leaves one too many, and one of after them all none.
    for (const [n, at, unread, after] of [[BOOKS_KEPT + 12, 71, true, BOOKS_KEPT + 1], [BOOKS_KEPT + 12, 72, false, BOOKS_KEPT], [BOOKS_KEPT + 12, 50_000, false, 0]] as const) for (const x of full([o, stop(at)], n)) {
      expect([(await x.review(100_000)).unread, left(x), x.acc.booksFloor]).toEqual([unread, after, 91_000])
    }
  })
  test('one that says something that is no number is one of them, whatever else is not known', async () => {
    const VAULT = 'vault:gtUSDCp'
    const lost = { opId: 'eng-1-1-op-60-reduce', kind: 'reduce', step: 'reduce', state: 'confirmed', txHash: h(60), userOpHash: h(1_060), updatedAt: '' } as StoredOp
    for (const [ops, x] of [[[lost], { harvestedCuts: [{ token: 'WETH', block: 100, held: 'x' }] }], [[harvest(50)], { savingsCuts: { epoch: '', cuts: [{ block: 100, shares: { [VAULT]: 'x' } }] } }]] as const) {
      const w = setup([...ops])
      Object.assign(w.acc, structuredClone(x))
      const start = (T + 5_000) * 1_000
      for (const [ms, alerts] of [[0, 0], [HARVEST_ALERT_MS, 1]] as const) {
        setSystemTime(new Date(start + ms))
        expect(await w.review(110, { WETH: 5n, USDC: 5n }, [{ name: VAULT, shares: 3n, assets: 3n }])).toEqual({ unread: true, harvested: null, pending: 'unknown' })
        expect(w.lines.filter((l) => l.startsWith('[alert]') && l.includes('the books of its harvests cannot be made')).length).toBe(alerts)
      }
      expect(w.acc).toMatchObject(x)
    }
  })
  test('one line for each reason, one alert after an hour, and again from the start once they could be made', async () => {
    const { d, w } = broken()
    const good = d.facts!.fees
    const start = (T + 5_000) * 1_000
    const later = async (ms: number) => (setSystemTime(new Date(start + ms)), (await w.review()).unread)
    const alert = expect.stringMatching(/^\[alert\] 5a7e6260 places nothing: the books of its harvests cannot be made after 60 min: /)
    for (const ms of [0, 1, HARVEST_ALERT_MS - 1]) expect(await later(ms)).toBe(true)
    expect(w.lines.length).toBe(1)
    w.acc.savingsCuts = { epoch: '', cuts: [{ block: 60, usdc: 'x' }] }
    d.facts!.fees = [{ ...good[0]!, fee0: '1.5' }]
    await later(HARVEST_ALERT_MS - 1)
    // The same kind of reason with other numbers in it is the same one.
    expect(w.lines.length).toBe(1)
    d.facts!.fees = null as never
    await later(HARVEST_ALERT_MS - 1)
    expect(w.lines.length).toBe(2)
    await later(HARVEST_ALERT_MS)
    await later(20 * HARVEST_ALERT_MS)
    expect(w.lines.slice(2)).toEqual([alert])
    d.facts!.fees = []
    delete w.acc.savingsCuts
    expect(await later(31 * HARVEST_ALERT_MS)).toBe(false)
    d.facts!.fees = null as never
    await later(31 * HARVEST_ALERT_MS)
    expect(w.lines.length).toBe(4)
    await later(32 * HARVEST_ALERT_MS)
    expect(w.lines.slice(4)).toEqual([alert])
  })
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
  test('the one tried longest ago goes first: those of young blocks, read again each time, leave a turn to the rest', async () => {
    const ops = many(FACTS_PER_TICK + 1)
    const w = setup(ops)
    for (const o of ops) w.lands(o, collect(1n, 1n))
    setSystemTime(new Date((T + 60) * 1_000))
    expect((await w.review()).unread).toBe(true)
    expect(await w.review()).toMatchObject({ unread: false, pending: BigInt(ops.length) })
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
  test('one request of an op at a time, and one review that waits for it: the next ones look at whether it ended', async () => {
    const [o, s] = [harvest(50), harvest(60, { state: 'submitted', block: undefined, txHash: undefined, nonce: '7', nonceKey: '3' })]
    const w = setup([o, s], {}, 100)
    w.lands(o, collect(700n, 30n))
    let open = () => {}
    w.chain.gate = new Promise((done) => (open = done))
    w.chain.nonce = 'hangs'
    await w.review(100)
    const at = performance.now()
    for (let block = 101; block < 130; block++) expect((await w.review(block)).unread).toBe(true)
    expect(performance.now() - at).toBeLessThan(100)
    expect([w.chain.reads.length, w.chain.nonces]).toEqual([1, 1])
    expect(w.lines.filter((l) => l.includes(o.opId))).toEqual([expect.stringContaining('no answer in the 100 ms of a review')])
    expect(w.lines.at(-1)).toContain('whether it landed was not read: an earlier read of its nonce has not ended')
    w.chain.gate = null
    open()
    await Bun.sleep(1)
    w.chain.down = true
    expect((await w.review(130)).pending).toBe(30n)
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
  test('so is one whose read fails, or the read of its block', async () => {
    for (const fail of ['receipt', 'block'] as const) {
      const o = harvest(50)
      const w = setup([o])
      w.lands(o, collect(700n, 30n))
      if (fail === 'receipt') w.chain.down = true
      else w.client.getBlock = async () => Promise.reject(new Error('rpc down'))
      const start = (T + 60) * 1_000
      const asked: number[] = []
      for (let s = 0; s <= 700; s++) {
        setSystemTime(new Date(start + s * 1_000))
        const n = w.chain.reads.length
        expect((await w.review()).unread).toBe(true)
        if (w.chain.reads.length > n) asked.push(s)
      }
      expect(asked).toEqual([0, 5, 15, 35, 75, 155, 315, 635])
      expect(w.lines).toEqual([expect.stringContaining('its receipt was not read: rpc down')])
    }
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
    pass(2 * HARVEST_RETRY_MS)
    await w.review()
    expect(w.lines.slice(3)).toEqual([expect.stringContaining('its receipt is of a block past this review')])
  })
  test('since when it waits is stored when it begins, and that it is over when it ends', async () => {
    const o = harvest(50)
    const w = setup([o])
    const read = async () => {
      const quiet = spyOn(console, 'error').mockImplementation(() => {})
      const before = w.saves()
      const { unread } = await w.op.harvestReads.read(w.acc, 100, () => {}).finally(() => quiet.mockRestore())
      return [unread, w.saves() - before]
    }
    expect(await read()).toEqual([true, 1])
    expect(await read()).toEqual([true, 0])
    pass(HARVEST_RETRY_MS)
    w.lands(o, collect(700n, 30n))
    expect(await read()).toEqual([false, 1])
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
    setSystemTime(new Date(start + HARVEST_ALERT_MS - 1))
    w.op.harvestReads.forget(w.acc.accountKey)
    await w.review()
    expect(alerts()).toEqual([])
    setSystemTime(new Date(start + HARVEST_ALERT_MS))
    await w.review()
    expect(alerts()).toEqual([`[alert] 5a7e6260 places nothing: what ${o.opId} brought is not known after 60 min: its receipt is not found`])
    setSystemTime(new Date(start + 48 * HARVEST_ALERT_MS))
    w.op.harvestReads.forget(w.acc.accountKey)
    expect((await w.review()).unread).toBe(true)
    expect(alerts().length).toBe(1)
    pass(HARVEST_RETRY_MS)
    w.lands(o, collect(700n, 30n))
    expect(await w.review()).toEqual(known(700n, 30n))
    expect(o.harvestUnread).toBeUndefined()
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
  test('of an op that was signed several times, only the nonce it landed on is taken', async () => {
    // It was signed at 7 and 8 and landed at 8; the harvest was sent at 7, and the account is at 9.
    const w = setup([out(), sale(60, 1n, { savingsIn: undefined, nonce: '8', nonces: ['7', '8'], nonceKey: '3' })])
    w.chain.nonce = at(9)
    expect((await w.review()).unread).toBe(true)
    w.acc.ops[0]!.nonce = '8'
    expect((await w.review()).unread).toBe(false)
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

test('what is stored while a harvest is unread is the same after a restart: its nonces, its wait and the cuts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'unread-626-'))
  const lane = sessionNonceKey(5, address('SmartSession', baseRegistry))
  const o = harvest(50, { state: 'submitted', block: undefined, txHash: undefined, nonce: '6', nonces: ['7'], nonceKey: '3' })
  const w = setup([o], { carried: [{ storedId: o.opId, nonce: (lane << 64n) | 9n }] })
  const store = new StateStore(dir)
  store.state.accounts[w.acc.accountKey] = w.acc
  w.op.harvestReads = new HarvestReads(w.client as never, baseRegistry, 0, () => store.save(), () => 9_000)
  // Of its three copies only the one that is still watched may have landed: it is on a lane of its own.
  Object.assign(w.client, { readContract: async ({ args }: { args: [Address, bigint] }) => (args[1] === lane ? (lane << 64n) | 10n : 0n) })
  expect((await w.review(100, { WETH: 200n, USDC: 10n })).unread).toBe(true)
  store.save()
  const acc = new StateStore(dir).state.accounts[w.acc.accountKey]!
  expect(acc).toEqual(w.acc)
  expect(acc.carried![0]!.nonce).toBe((lane << 64n) | 9n)
  expect(acc).toMatchObject({ harvestedCuts: [{ token: 'WETH', block: 100, held: '200' }], savingsCuts: { cuts: [{ block: 100, usdc: '10' }] }, ops: [{ harvestUnread: { since: expect.any(Number) } }] })
  const next = setup(acc.ops)
  Object.assign(next.acc, acc)
  Object.assign(next.client, { readContract: w.client.readContract })
  expect((await next.review()).unread).toBe(true)
  delete next.acc.carried
  expect((await next.review()).unread).toBe(false)
})

describe('an owner leaves as if every harvest had been read', () => {
  /** An account with a position, idle cbBTC and a harvest nobody has read; with `waits`, a review has said so. */
  const account = async (waits: boolean, cfg: object = {}) => {
    const w = world(5_000_000n, { v8Policy: conservadorLiveV8, ...cfg })
    w.chain.deployed = true
    w.chain.positions = [{ tokenId: 7n, liquidity: 1_000_000_000n }]
    w.knobs.idle = { cbBTC: 5_000_000n }
    const { acc } = w.op.account(ctx)
    Object.assign(acc, { policyId: conservadorLiveV8.policyId, grants: [{ name: 'enter-swap', permissionId: h(1), grant: {} }], admittedTokenIds: ['7'] })
    const known = harvest(40)
    acc.ops.push({ ...known, facts: stored(known, collect(1n, 2_000_000n)) }, harvest(50))
    const reads = (w.op as unknown as { harvestReads: HarvestReads }).harvestReads
    if (waits) {
      expect((await quiet(() => reads.read(acc, 1_000, () => {}))).out.unread).toBe(true)
      expect(acc.ops[1]!.harvestUnread).toBeDefined()
    }
    return { w, acc }
  }
  test('a stop', async () => {
    const [tx, plain] = await Promise.all([true, false].map(async (waits) => (await account(waits)).w.op.prepareStop(ctx)))
    expect(tx!.stop).toMatchObject({ positions: [{ tokenId: '7' }] })
    expect(tx!.stop!.swaps.length).toBeGreaterThan(0)
    expect([tx!.safeTxHash, tx!.summary]).toEqual([plain!.safeTxHash, plain!.summary])
  })
  test('with books that cannot be made, both go; once they can, the withdrawal has taken from the savings what it would have', async () => {
    const VAULT = 'vault:gtUSDCp'
    const E18 = 10n ** 18n
    /** 2 USDC of savings in the Safe and, with `shares`, 4 of the 9 USDC in the vault. */
    const out = async (broken: boolean, shares: boolean, amountUsdc: string, pays = false) => {
      const { w, acc } = await account(true, pays ? { opsFlags: () => ({ yield_fee: true }), opsScopedFlags: () => ({ yield_fee: null }) } : {})
      // 10 % of the 2 USDC it collected.
      if (pays) acc.ops[0]!.facts = { ...acc.ops[0]!.facts!, at: '2026-11-05T10:00:00.000Z', feeable: true, fees: [{ ...acc.ops[0]!.facts!.fees[0]!, usdc: '2000000' }] }
      const read = { usdc: 5_000_000n, vaults: shares ? [{ name: VAULT, shares: 9n * E18, assets: 9_000_000n }] : [] }
      if (shares) {
        const d = { opId: 'eng-1-1-op-45-vault_deposit', kind: 'enter', step: 'vault_deposit', state: 'confirmed', savings: true, block: 45, txHash: h(45), userOpHash: h(1_045), tokenIn: 'USDC', tokenOut: VAULT, amountIn: '4000000', updatedAt: '' } as unknown as StoredOp
        acc.ops.push({ ...d, facts: { ...stored(d, []), vaultFlows: [{ vault: VAULT, kind: 'deposit', assets: '4000000', shares: `${4n * E18}`, logIndex: 1 }] } as OpFacts })
        acc.ops[0]!.facts!.fees[0]!.fee1 = '6000000'
        const readOf = w.op as unknown as { readOf(...a: unknown[]): Promise<object> }
        const real = readOf.readOf.bind(w.op)
        readOf.readOf = async (...a) => ({ ...(await real(...a)), usdc: read.usdc, vaults: [{ ...read.vaults[0]!, maxWithdraw: 0n }] })
      }
      const fee = acc.ops[0]!.facts!.fees[0]!.fee1
      if (broken) acc.ops[0]!.facts!.fees[0]!.fee1 = 'x'
      const plan = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc }))).out
      await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
      const stop = shares ? undefined : (await quiet(() => w.op.prepareStop(ctx))).out.stop
      const row = acc.ops.find((o) => o.kind === 'transfer')!
      expect([row.savingsOut !== undefined, row.savingsUnsplit !== undefined]).toEqual([!broken, broken])
      expect(collapseFailed([row])[0]).not.toHaveProperty('savingsUnsplit')
      // It lands, and somebody repairs the row.
      Object.assign(row, { state: 'confirmed', block: 2_000 })
      acc.ops[0]!.facts!.fees[0]!.fee1 = fee
      const kept = parseState(JSON.stringify(acc, (_, v) => (typeof v === 'bigint' ? { $big: `${v}` } : v))) as unknown as AccountState
      const books = savingsOf(bookOps(kept.ops, 3_000), baseRegistry, { atBlock: 3_000 })
      return { hash: plan.ownerTx.safeTxHash, summary: plan.ownerTx.summary, reduce: plan.reduce, stop, pending: books.pending, shares: books.vaults[VAULT]?.shares ?? 0n }
    }
    for (const [shares, amount, left] of [[false, '1500000', [500_000n, 0n]], [false, '5500000', [0n, 0n]], [true, '1500000', [500_000n, 4n * E18]], [true, '3000000', [0n, 3n * E18]]] as const) {
      const plain = await out(false, shares, amount)
      expect([plain.pending, plain.shares]).toEqual([...left])
      expect(await out(true, shares, amount)).toEqual(plain)
    }
    // What pays Mamoru's fee leaves the savings too.
    const paid = await out(false, false, '1500000', true)
    expect(paid.pending).toBe(300_000n)
    expect(await out(true, false, '1500000', true)).toEqual(paid)
  })
  /** 400 of savings in a vault that holds 900, and `harvest` 300 more in the Safe that nobody has read; 1,000 idle, of which the owner took 300 with the books unmade. */
  const VAULT = 'vault:gtUSDCp'
  const [U, E12] = [1_000_000n, 10n ** 12n]
  const vault = { name: VAULT, shares: 900n * U * E12, assets: 900n * U, maxWithdraw: 900n * U, maxDeposit: 10n ** 30n, maxRedeem: 900n * U * E12 }
  const unsplit = (at = { first: 40, put: 45, late: 50, out: 61 }) => {
    const [first, put, late] = [harvest(at.first), harvest(at.put), harvest(at.late)]
    first.facts = stored(first, collect(0n, 400n * U))
    Object.assign(put, { opId: `eng-1-1-op-${at.put}-vault_deposit`, kind: 'enter', step: 'vault_deposit', savings: true, savingsIn: undefined, tokenIn: 'USDC', tokenOut: VAULT, amountIn: `${400n * U}` })
    put.facts = { ...stored(put, []), vaultFlows: [{ vault: VAULT, kind: 'deposit', assets: `${400n * U}`, shares: `${400n * U * E12}`, logIndex: 1 }] } as OpFacts
    const w = setup([first, put, late])
    w.acc.booksUnmade = { since: Date.now() }
    const split = w.op.savingsOutFor(w.acc, { block: BigInt(at.out - 1), usdc: 1_000n * U, vaults: [vault] }, 300n * U)
    const out = { opId: `own-${at.out}-transfer`, kind: 'transfer', state: 'confirmed', block: at.out, txHash: h(at.out), updatedAt: '', ...split } as StoredOp
    w.acc.ops.push(out)
    return { w, first, put, late, out }
  }
  // v8 with nothing for the vault: what it holds of the bucket goes.
  const v8 = withEngineSettings(v7EnginePolicy(conservadorLiveV8), DEFAULT_ENGINE_SETTINGS)
  const policy = { ...v8, buckets: v8.buckets.map((b) => ({ ...b, preference: b.id === 'stables' || b.id === 'stables-lp' ? 0 : 5_000 })) }
  const obs = {
    chainId: 8453, block: { number: 100n, hash: h(100), timestamp: BigInt(T) }, safeBlock: { number: 98n, hash: h(98) },
    account: { address: SAFE, deployed: true, nonceKey: 0n, nonce: 0n }, native: 10n ** 17n,
    sessions: policy.session.grants.map((g, i) => ({ grant: grantKey(g), permissionId: h(i + 1), validUntil: T + 1_000_000, active: true })),
    balances: { USDC: 700n * U, USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: [], pools: POOLS, vaults: [vault, { ...vault, name: 'vault:waBasUSDC', shares: 0n, assets: 0n, maxWithdraw: 0n, maxRedeem: 0n }],
    ethPrice: { pool: WETH.name, sqrtPriceX96: WETH.sqrtPriceX96, token0: 'WETH' }, gas: { maxFeePerGas: 2_000_000n, opGasUnits: 5_100_000n },
    deposits: [], intents: { paused: false, exitRequested: false }, slot: null,
  } as unknown as Observation
  /** What the review at `block` redeems, with its books as the engine passes them on. */
  const redeemed = async (w: ReturnType<typeof setup>, block: number) => {
    const { unread, harvested, savings } = (await quiet(() => w.op.booksForReview(w.acc, obs.balances, obs.vaults!, BigInt(block)))).out
    const p = decide({ ...obs, ...(unread ? { harvestUnread: true } : {}), ...(harvested ? { harvested } : {}), ...(savings === null ? { savingsUnknown: true } : { savings }) } as Observation, policy).proposal
    return { unread, savings, takes: p?.kind === 'vault_redeem' ? p.assets : p }
  }
  test('while a harvest of before it is unread its split can change, so no savings of a vault are redeemed as if they were its own', async () => {
    const { w, late } = (await quiet(async () => unsplit())).out
    expect(await redeemed(w, 100)).toEqual({ unread: true, savings: null, takes: null })
    // With the split as it is without that receipt, 300 of savings would go with the bucket's 500.
    expect(decide({ ...obs, harvestUnread: true, savings: { pending: 0n, shares: { [VAULT]: 100n * U * E12 } } }, policy).proposal).toMatchObject({ kind: 'vault_redeem', assets: 800n * U })
    // A Stop after it leaves nothing to split; the receipt settles it: the 300 were those of the Safe.
    w.acc.ops.push({ opId: 'own-70-exit', kind: 'exit', state: 'confirmed', block: 70, txHash: h(70), updatedAt: '' } as StoredOp)
    expect(await redeemed(w, 100)).toMatchObject({ unread: true, savings: undefined })
    w.acc.ops.pop()
    pass(HARVEST_RETRY_MS)
    w.lands(late, collect(0n, 300n * U))
    expect(await redeemed(w, 101)).toEqual({ unread: false, savings: { pending: 0n, shares: { [VAULT]: 400n * U * E12 } }, takes: 500n * U })
  })
  test('that is so of a harvest or a sale that can be before it, and of no other', async () => {
    for (const [x, unknown] of [[{}, true], [{ block: undefined, txHash: undefined }, true], [{ block: 61 }, true], [{ block: 62 }, false], [{ savingsIn: undefined }, false], [{ step: 'enter_swap', tokenIn: 'WETH', amountIn: '1' }, true]] as const) {
      const { w, late, out } = (await quiet(async () => unsplit())).out
      Object.assign(late, x)
      const savings = async () => (await quiet(() => w.op.booksForReview(w.acc, { USDC: 700n * U }, [vault], 100n))).out.savings
      expect([x, (await savings()) === null]).toEqual([x, unknown])
      // Split when it was prepared, it is what it is.
      out.savingsOut = { pending: '0', shares: {} }
      expect(await savings()).not.toBeNull()
    }
  })
  test('one of before a Stop has no part in it: the bucket goes, with that harvest still unread', async () => {
    const left = { pending: 0n, shares: { [VAULT]: 100n * U * E12 } }
    for (const [block, savings, takes] of [[50, left, 800n * U], [60, left, 800n * U], [61, null, null], [undefined, null, null]] as const) {
      const { w, late } = (await quiet(async () => unsplit({ first: 70, put: 75, late: 50, out: 90 }))).out
      w.acc.ops.push({ opId: 'own-60-exit', kind: 'exit', state: 'confirmed', block: 60, txHash: h(60), updatedAt: '' } as StoredOp)
      Object.assign(late, { block })
      expect([block, await redeemed(w, 100)]).toEqual([block, { unread: true, savings, takes }])
    }
  })
  /** The state file of these accounts, and the rollback script run on it. */
  const rollback = (...accs: AccountState[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'split-626-'))
    const store = new StateStore(dir)
    for (const a of accs) store.state.accounts[a.accountKey] = a
    store.save()
    return {
      file: () => readFileSync(store.file, 'utf8'),
      ops: (a: AccountState) => new StateStore(dir).state.accounts[a.accountKey]!.ops,
      /** Its exit code, what it says, and the first line of why not. */
      run: (...args: string[]) => {
        const r = Bun.spawnSync(['bun', join(import.meta.dir, '../scripts/split-withdrawals.ts'), dir, ...args])
        return [r.exitCode, r.stdout.toString().trim(), r.stderr.toString().split('\n')[0]]
      },
      /** The file with this done to it, as the operator would leave it. */
      edit: (f: () => void) => (f(), store.save()),
    }
  }
  const books = (ops: StoredOp[], cuts?: AccountState['savingsCuts']) => savingsOf(bookOps(ops, 100), baseRegistry, { atBlock: 100, cuts })
  test('for a rollback a script writes the split of each as the books give it', async () => {
    const { w, late, out } = (await quiet(async () => unsplit())).out
    late.facts = stored(late, collect(0n, 300n * U))
    // One more of 380, signed and not landed, and one that failed; 350 of shares held at a review before both; and a copy of an op that is no savings, still watched.
    w.acc.carried = [{ storedId: 'eng-1-1-op-30-enter_mint' }] as never
    const open = { ...out, opId: 'own-62-transfer', state: 'submitted', block: undefined, savingsUnsplit: { ...out.savingsUnsplit!, amount: `${380n * U}`, usdc: `${700n * U}` } } as StoredOp
    w.acc.ops.push(open, { ...open, opId: 'own-63-transfer', state: 'failed' })
    w.acc.savingsCuts = { epoch: '', cuts: [{ block: 55, shares: { [VAULT]: `${350n * U * E12}` } }] }
    const [r, before] = [rollback(w.acc), structuredClone(w.acc.ops)]
    const file = r.file()
    expect([r.run(), r.file()]).toEqual([[0, '2 withdrawals split (nothing written)', ''], file])
    expect(r.run('--write')).toEqual([0, '2 withdrawals split', ''])
    const as = ({ savingsUnsplit: _, ...o }: StoredOp, pending: bigint, shares: Record<string, string>) => ({ ...o, savingsOut: { pending: `${pending}`, shares } })
    expect(r.ops(w.acc)).toEqual([...before.slice(0, 3), as(out, 300n * U, {}), as(open, 0n, { [VAULT]: `${350n * U * E12}` }), before[5]!])
    expect(books(r.ops(w.acc), w.acc.savingsCuts)).toEqual(books(before, w.acc.savingsCuts))
    expect(r.run('--write')).toEqual([0, '0 withdrawals split', ''])
    expect(r.run('--writ')[0]).toBe(1)
    expect(Bun.spawnSync(['bun', join(import.meta.dir, '../scripts/split-withdrawals.ts'), join(tmpdir(), 'none-626')]).exitCode).toBe(1)
  })
  test('it writes nothing for any account while the split of one can still change, and says which; once that is read it is the right one', async () => {
    const good = (await quiet(async () => unsplit())).out
    good.w.acc.accountKey = '5a7e6261'
    good.late.facts = stored(good.late, collect(0n, 300n * U))
    type W = Awaited<ReturnType<typeof unsplit>>
    const read = (o: StoredOp, usdc: bigint) => Object.assign(o, { state: 'confirmed', block: 50, facts: stored({ ...o, block: 50 }, collect(0n, usdc)) })
    const [unread, ended] = ['what a harvest, its sale or a savings deposit brought is not read yet', 'how a harvest or a savings deposit ended is not known yet']
    const cases: [name: string, why: string, make: (x: W) => () => void, shares: bigint][] = [
      ['an unread harvest', unread, ({ late }) => () => read(late, 300n * U), 400n],
      ['one with no block', unread, ({ late }) => (delete late.block, () => read(late, 300n * U)), 400n],
      ['one that may have landed', ended, ({ late }) => (Object.assign(late, { state: 'submitted', block: undefined }), () => read(late, 300n * U)), 400n],
      ['one that failed and may land again', ended, ({ w, late }) => (Object.assign(late, { state: 'failed', block: undefined }), (w.acc.carried = [{ storedId: late.opId }] as never), () => (delete w.acc.carried, read(late, 300n * U))), 400n],
      ['the first savings deposit', unread, ({ w, put, late }) => { const { facts } = put; w.acc.ops = w.acc.ops.filter((o) => o !== late); delete put.facts; return () => void (put.facts = facts) }, 100n],
      ['one that may have landed', ended, ({ w, put, late }) => { const { facts } = put; w.acc.ops = w.acc.ops.filter((o) => o !== late); delete put.facts; put.state = 'submitted'; return () => void Object.assign(put, { facts, state: 'confirmed' }) }, 100n],
      // 400 shares by the rate of the one before it, and 500 in truth, all of them taken out.
      ['a savings deposit after a loss of the vault', unread, ({ w, put, late, out }) => {
        read(late, 400n * U)
        const next = { ...put, opId: 'eng-1-1-op-55-vault_deposit', block: 55, txHash: h(55), userOpHash: h(1_055), facts: undefined } as StoredOp
        const facts = { ...put.facts!, txHash: h(55), block: '55', vaultFlows: [{ ...put.facts!.vaultFlows![0]!, shares: `${500n * U * E12}` }] }
        w.acc.ops.push({ opId: 'own-47-exit', kind: 'exit', state: 'confirmed', block: 47, txHash: h(47), updatedAt: '' } as StoredOp, next)
        out.savingsUnsplit = { amount: `${400n * U}`, usdc: `${1_000n * U}`, vaults: [{ name: VAULT, shares: `${500n * U * E12}`, assets: `${400n * U}` }] }
        return () => void (next.facts = facts)
      }, 0n],
      ['books that cannot be made', 'Failed to parse String to BigInt', ({ first, late }) => { read(late, 300n * U); const [fee] = first.facts!.fees; const was = fee!.fee1; fee!.fee1 = 'x'; return () => void (fee!.fee1 = was) }, 400n],
    ]
    for (const [name, why, make, shares] of cases) {
      const x = (await quiet(async () => unsplit())).out
      const settle = make(x)
      const r = rollback(structuredClone(good.w.acc), x.w.acc)
      const before = r.file()
      const [code, said, first] = r.run('--write')
      expect([name, code, said, r.file()]).toEqual([name, 1, '', before])
      expect(first).toStartWith(`5a7e6260: 1 not split: ${why}`)
      r.edit(settle)
      expect([name, ...r.run('--write')]).toEqual([name, 0, '2 withdrawals split', ''])
      expect([name, books(r.ops(x.w.acc)).vaults[VAULT]?.shares ?? 0n]).toEqual([name, shares * U * E12])
    }
  }, 30_000)
  test('one of before the last Stop stays as it is, for the books of both operators are the same without it', async () => {
    for (const at of [61, 70]) {
      const { w, put, late, out } = (await quiet(async () => unsplit())).out
      late.facts = stored(late, collect(0n, 400n * U))
      // A deposit nobody has read, 400 shares by the rate of the one before it and 500 in truth: this split is an estimate.
      const copy = (o: StoredOp, block: number, id: string) => ({ ...structuredClone(o), opId: id, block, txHash: h(block), userOpHash: h(1_000 + block) }) as StoredOp
      const next = { ...copy(put, 55, 'eng-1-1-op-55-vault_deposit'), facts: undefined } as StoredOp
      Object.assign(out, { block: at })
      const stop = { opId: 'own-70-exit', kind: 'exit', state: 'confirmed', block: 70, txHash: h(70), updatedAt: '' } as StoredOp
      // The Stop of before it, and two that are none: one that failed, and an exit of the engine.
      const others = [copy(stop, 20, 'own-20-exit'), { ...copy(stop, 95, 'own-95-exit'), state: 'failed' }, copy(stop, 96, 'eng-1-1-op-96-exit')] as StoredOp[]
      const read = (o: StoredOp, facts: OpFacts) => Object.assign(o, { facts: { ...facts, txHash: o.txHash!, block: `${o.block}` } })
      const [first, more] = [harvest(75), harvest(85)]
      Object.assign(first, { facts: stored(first, collect(0n, 400n * U)) })
      Object.assign(more, { facts: stored(more, collect(0n, 300n * U)) })
      const after = copy(out, 90, 'own-90-transfer')
      const open = { ...copy(out, 0, 'own-91-transfer'), state: 'submitted', block: undefined, savingsUnsplit: { ...out.savingsUnsplit!, amount: `${100n * U}`, usdc: `${700n * U}` } } as StoredOp
      w.acc.ops.push(next, stop, ...others, first, read(copy(put, 80, 'eng-1-1-op-80-vault_deposit'), put.facts!), more, after, open)
      const before = structuredClone(w.acc.ops)
      const r = rollback(w.acc)
      expect([at, ...r.run('--write')]).toEqual([at, 0, '2 withdrawals split', ''])
      const split = ({ savingsUnsplit: _, ...o }: StoredOp, pending: bigint, shares: Record<string, string>) => ({ ...o, savingsOut: { pending: `${pending}`, shares } })
      expect(r.ops(w.acc)).toEqual([...before.slice(0, -2), split(after, 300n * U, {}), split(open, 0n, { [VAULT]: `${100n * U * E12}` })])
      // As the older one reads the file, which knows no `savingsUnsplit`, at every block from the Stop on; and with that receipt read.
      const older = (ops: StoredOp[]) => ops.map(({ savingsUnsplit: _, ...o }) => o as StoredOp)
      const fold = (ops: StoredOp[], atBlock: number) => savingsOf(bookOps(ops, atBlock), baseRegistry, { atBlock })
      const facts = { ...put.facts!, vaultFlows: [{ ...put.facts!.vaultFlows![0]!, shares: `${500n * U * E12}` }] } as OpFacts
      for (const late of [false, true]) {
        const file = r.ops(w.acc)
        if (late) read(file.find((o) => o.opId === next.opId)!, facts)
        for (let b = 70; b <= 100; b++) expect([at, b, fold(older(file), b)]).toEqual([at, b, fold(file, b)])
        expect(fold(file, 100)).toMatchObject({ epoch: 'own-70-exit', pending: 0n, vaults: { [VAULT]: { shares: 400n * U * E12 } }, partial: false })
      }
    }
  })
  test('nor is it split by books that the last review could not make', async () => {
    const o = harvest(50)
    o.facts = stored(o, collect(700n, 30n))
    const w = setup([o])
    const read = { block: 101n, vaults: [{ name: 'vault:gtUSDCp', shares: 3n, assets: 3n, maxWithdraw: 3n }], usdc: 100n }
    expect(w.op.savingsOutFor(w.acc, read, 50n)).toEqual({ savingsOut: { pending: '30', shares: {} } })
    w.acc.booksUnmade = { since: 1 }
    expect((await quiet(async () => w.op.savingsOutFor(w.acc, read, 50n))).out).toEqual({ savingsUnsplit: { amount: '50', usdc: '100', vaults: [{ name: 'vault:gtUSDCp', shares: '3', assets: '3' }] } })
    w.op.savingsBooked = () => false
    expect(w.op.savingsOutFor(w.acc, read, 50n)).toEqual({})
  })
  test('a withdrawal, from the savings first and from its position after them', async () => {
    for (const [amountUsdc, unwinds] of [['1000000', 0], ['5500000', 1]] as const) {
      const [a, plain] = await Promise.all([true, false].map(async (waits) => {
        const { w, acc } = await account(waits)
        const plan = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc }))).out
        await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
        return { hash: plan.ownerTx.safeTxHash, summary: plan.ownerTx.summary, reduce: plan.reduce, savingsOut: acc.ops.find((o) => o.kind === 'transfer')!.savingsOut }
      }))
      expect(a!.reduce.length).toBe(unwinds)
      expect(a!.savingsOut?.pending).toBe(unwinds ? '2000000' : '1000000')
      expect(a).toEqual(plain)
    }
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
