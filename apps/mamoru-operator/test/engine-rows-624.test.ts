// otto/mamoru#624: what a real engine run leaves on the operator's stored row, which is all that settles an op nobody saw
// land (stranded.ts): the lane and the place of its nonce, and a time that says whether an unsigned one can still be signed.
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeAbiParameters, encodeEventTopics, keccak256, parseEventLogs, toHex, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { permissionIdOf, sessionNonceKey, toSmartSession } from '@mamoru/account/sessions'
import type { Decision, Proposal } from '@mamoru/decide'
import { grantKey, instantiateGrant, POLICIES } from '@mamoru/policy'
import { address, baseRegistry, entryPointV07Abi } from '@mamoru/registry'
import { Engine } from '@mamoru/scenarios/driver/engine.ts'
import { SIGN_WITHIN_MS, type OpRecord } from '@mamoru/scenarios/driver/journal.ts'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { unsettledOps } from '../src/hold-book.ts'
import { ENGINE_NONCE_LANE, Operator } from '../src/operator.ts'
import { TWO_PROVIDERS_METHOD } from '../src/rpc-proxy.ts'
import { StateStore, type AccountState, type StoredOp } from '../src/state.ts'
import { STRANDED_AGAIN_MS } from '../src/stranded.ts'

const LAB = 31_337
const SAFE = '0x00000000000000000000000000000000000000aa' as const
const EP = address('EntryPointV07', baseRegistry)
const policy = POLICIES['conservador-live-v2']!
const POOL = 'pool:USDC/USDT/100'
const key = grantKey(policy.session.grants.find((g) => g.name === 'enter-swap' && g.pool === POOL)!)
const ownerKey = generatePrivateKey()
const sessionKey = privateKeyToAccount(ownerKey)
const hashOf = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`
afterEach(() => void setSystemTime())

/** An account with one engine on a lab chain that answers all of a swap, watched by an operator as a live one is. */
function run() {
  const chain = { nonce: (sessionNonceKey(0) << 64n) | 5n, head: 200n, events: [] as { hash: Hex; nonce: bigint; block: bigint }[] }
  const time = (n: bigint) => BigInt(Math.floor(Date.now() / 1_000)) - (chain.head - n)
  const read = (from: bigint, to: bigint) => client.getLogs({ fromBlock: from, toBlock: to })
  const receipt = async (hash: Hex) => {
    const logs = (await read(0n, chain.head)).filter((l) => l.transactionHash === hash)
    const place = { blockNumber: logs[0]!.blockNumber, blockHash: logs[0]!.blockHash, transactionHash: hash }
    return { ...place, logs: [{ ...place, address: EP, logIndex: 0, topics: [keccak256(toHex('BeforeExecution()'))], data: '0x' as Hex }, ...logs.map(({ args: _, ...l }) => l)] }
  }
  /** What a provider of its own answers, to the two that are asked before an outcome is written. */
  const raw = async ([{ method, params }]: [{ method: string; params: Hex[] }]) => {
    if (method === 'eth_getBlockByNumber') {
      const n = (params[0] as string) === 'finalized' ? chain.head : BigInt(params[0]!)
      return { number: toHex(n), hash: hashOf(n), timestamp: toHex(time(n)) }
    }
    const r = await receipt(params[0]!)
    return { ...r, blockNumber: toHex(r.blockNumber), logs: r.logs.map((l) => ({ ...l, blockNumber: toHex(l.blockNumber), logIndex: toHex(l.logIndex) })) }
  }
  const client = {
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => receipt(hash),
    getBlock: async (q: { blockTag?: string; blockNumber?: bigint } = {}) => ({ number: q.blockNumber ?? chain.head, hash: hashOf(q.blockNumber ?? chain.head), timestamp: time(q.blockNumber ?? chain.head), baseFeePerGas: 1n }),
    getLogs: async (q: { fromBlock: bigint; toBlock?: bigint | string }) => parseEventLogs({
      abi: entryPointV07Abi, eventName: 'UserOperationEvent',
      logs: chain.events.filter((e) => e.block >= q.fromBlock && e.block <= (typeof q.toBlock === 'bigint' ? q.toBlock : chain.head)).map((e, i) => ({
        address: EP, blockNumber: e.block, blockHash: hashOf(e.block), transactionHash: hashOf(0xe0n + BigInt(i)), logIndex: i + 1,
        topics: encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: e.hash, sender: SAFE, paymaster: `0x${'0'.repeat(40)}` } }),
        data: encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [e.nonce, true, 1n, 1n]),
      })) as never,
    }),
    readContract: async ({ functionName, args, blockNumber }: { functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
      if (functionName === 'slot0') return [sqrtRatioAtTick(0), 0, 0, 0, 0, 0, true]
      if (functionName === 'observe') return [(args![0] as number[]).map(() => 0n), [0n, 0n]]
      if (functionName === 'getNonce') return chain.nonce + BigInt(chain.events.filter((e) => e.nonce >> 64n === args![1] && e.block <= (blockNumber ?? chain.head)).length)
      if (functionName === 'isPermissionEnabled') return true
      throw new Error(functionName)
    },
    call: async () => ({ data: `0x${[999_900n, 1n << 96n, 0n, 100_000n].map((w) => w.toString(16).padStart(64, '0')).join('')}` }),
    request: async ({ method, params }: { method: string; params: [{ blockStateCalls: [{ calls: unknown[] }] }] }) => method === TWO_PROVIDERS_METHOD ? [await raw(params as never), await raw(params as never)] : [{ calls: params[0].blockStateCalls[0].calls.map(() => ({ status: '0x1', returnData: hashOf(0n), gasUsed: '0x1', logs: [] })) }],
  }
  const caps = new Proxy({}, { get: () => 10n ** 12n }) as Record<string, bigint>
  const grant = { ...instantiateGrant(policy, key, { account: SAFE, sessionKey: sessionKey.address, chainId: 8453, salt: hashOf(1n), validAfter: 0, validUntil: 4_000_000_000, caps, admittedTokenIds: [] }), chainId: LAB }
  const permissionId = permissionIdOf(toSmartSession(grant))
  const acc = { accountKey: '5a7e0624-0000-4000-8000-000000000001', ctx: { address: SAFE }, active: true, historyFromBlock: '0', epoch: 3, runs: 7, ops: [], grants: [], revoked: [], managedTokenIds: [] } as unknown as AccountState
  const store = new StateStore(mkdtempSync(join(tmpdir(), 'mamoru-624-')))
  store.state.accounts[acc.accountKey] = acc
  const operator = (of = store) => new Operator({ chainId: LAB, registry: baseRegistry, policy, rpcUrl: 'http://127.0.0.1:9/', bundlerUrl: 'http://127.0.0.1:9/' } as never, client as never, {} as never, of)
  const sent: unknown[] = []
  let decisions = 0
  /** One op of a new engine, `pause` ms stopped while it signs. What the row was at each move of it. */
  const swap = async (pause = 0) => {
    const engine = new Engine({ mode: 'lab', chainId: LAB, signingChainIds: [LAB], rpcUrl: 'http://127.0.0.1:9/', bundlerUrl: 'http://127.0.0.1:9/', policy, account: SAFE, sessionKey, nonceLane: 0, depositsAfter: 0n, historyFromBlock: 0n, sessions: [{ name: key, grant, permissionId }], maxWaitBlocks: 0 }, { waitBlock: async () => {} })
    const e = engine as unknown as Record<string, unknown> & { run(op: OpRecord, obs: unknown, d: Decision): Promise<void> }
    const sign = (Engine.prototype as unknown as { signUserOp: (...a: unknown[]) => Promise<unknown> }).signUserOp
    Object.assign(e, {
      client, deltaMismatch: () => null, bundler: { sendUserOperation: async (o: unknown) => (sent.push(o), engine.journal.signedHashes.at(-1)) },
      signUserOp: async (...a: unknown[]) => {
        const signed = await sign.apply(e, a)
        if (pause) setSystemTime(new Date(Date.now() + pause))
        return signed
      },
    })
    ;(operator() as unknown as { watchJournal(a: AccountState, r: object): void }).watchJournal(acc, { engine, epoch: 3, run: ++acc.runs!, seen: new Map(), alias: new Map() })
    const rows: { at: number; row: StoredOp }[] = []
    const store = engine.journal.onMove!
    engine.journal.onMove = (op) => (store(op), rows.push({ at: Date.now(), row: structuredClone(acc.ops.at(-1)!) }))
    const block = { number: 190n, hash: hashOf(190n), timestamp: time(190n) }
    const proposal = { kind: 'enter_swap', grant: key, pool: POOL, tokenIn: 'USDC', tokenOut: 'USDT', fee: 100, amountIn: 1_000_000n } as Proposal
    const d = { decisionId: hashOf(BigInt(++decisions)), premiseHash: hashOf(9n), reason: 'DECIDE_ENTER_SWAP', proposal, observationRef: { block: 190n, hash: hashOf(190n) }, policyRef: { version: 'v' } } as unknown as Decision
    const started = Date.now()
    const op = engine.journal.propose(engine.journal.recordDecision(d), key)
    await e.run(op, { block, positions: [] }, d)
    return { op, rows, started, row: acc.ops.at(-1)! }
  }
  /** The process again, from what is on disk: the account's engine as the operator starts it, and the uses its ledger has. */
  const restart = () => {
    const next = new StateStore(store.dir)
    const again = next.state.accounts[acc.accountKey]!
    const op = operator(next)
    Object.assign(again, { sessionKey: ownerKey, depositsAfter: '0', grants: [{ name: key, grant, permissionId }] })
    const start = op as unknown as { startLoop(a: AccountState, firstMs: number): void; stopLoop(k: string): void; runners: Map<string, { engine: Engine }> }
    start.startLoop(again, 3_600_000)
    const { engine } = start.runners.get(again.accountKey)!
    Object.assign(engine, { client })
    const uses = () => engine.ledger.usesOf(permissionId)
    return { acc: again, op, engine, uses, watch: () => (engine as unknown as { watchReleased(): Promise<void> }).watchReleased(), stop: () => start.stopLoop(again.accountKey) }
  }
  return { chain, acc, sent, store, swap, operator, restart }
}

describe('the row of an op the engine signed and sent', () => {
  test('it has the hash, the lane and the place it was signed with, as the EntryPoint has them', async () => {
    const w = run()
    const { op, row } = await w.swap()
    expect(w.sent).toHaveLength(1)
    expect(row).toMatchObject({ opId: 'eng-3-8-op-1-enter_swap', state: 'submitted', userOpHash: op.userOpHash!, nonce: '5', nonceKey: sessionNonceKey(0).toString(), prepareBlock: op.prepareBlock!.toString() })
    expect((BigInt(row.nonceKey!) << 64n) | BigInt(row.nonce!)).toBe(w.chain.nonce)
    expect(row.nonces).toBeUndefined()
  })
  test('so it is settled by them after a restart that kept nothing else of it', async () => {
    for (const other of [true, false]) {
      const w = run()
      const { row } = await w.swap()
      w.acc.carried = undefined
      row.updatedAt = new Date(Date.now() - 3_600_000).toISOString()
      // Another op of the account with its nonce, or one with the same place on another lane.
      w.chain.events = [{ hash: hashOf(0xbadn), nonce: other ? w.chain.nonce : (sessionNonceKey(1) << 64n) | 5n, block: 250n }]
      w.chain.head = 300n
      const op = w.operator()
      expect(await op.settleStranded(w.acc, Date.now())).toBe(0)
      w.chain.head++
      expect(await op.settleStranded(w.acc, Date.now() + STRANDED_AGAIN_MS + 1_000)).toBe(other ? 1 : 0)
      expect(row).toMatchObject(other ? { state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' } : { state: 'submitted' })
    }
  })
  test('while it is stored as never signed it counts, up to the moment the engine signs it or drops it', async () => {
    for (const pause of [0, SIGN_WITHIN_MS - 2_000, SIGN_WITHIN_MS]) {
      const w = run()
      const { rows, started } = await w.swap(pause)
      const proposed = rows.filter((r) => r.row.state === 'proposed')
      const signed = rows.find((r) => r.row.state === 'submitted')
      expect(proposed.length).toBeGreaterThan(0)
      // Its time is after the engine started on it, so it still counts whenever a signature can come.
      const last = proposed.at(-1)!.row
      expect(Date.parse(last.updatedAt)).toBeGreaterThanOrEqual(started)
      expect(unsettledOps([last], started + SIGN_WITHIN_MS)).toEqual([last])
      expect([!!signed, w.sent.length]).toEqual(pause < SIGN_WITHIN_MS ? [true, 1] : [false, 0])
    }
  })
})

describe('the use of an op the operator settled, in the ledger of the engine a restart makes', () => {
  /** An op the engine still watches, landed, and counted by the operator; what is on disk then. */
  const settled = async () => {
    const w = run()
    const { op, row } = await w.swap()
    expect(w.acc.carried).toHaveLength(1)
    row.updatedAt = new Date(Date.now() - 3_600_000).toISOString()
    w.chain.events = [{ hash: op.userOpHash!, nonce: op.nonce!, block: 250n }]
    w.chain.head = 300n
    const o = w.operator()
    await o.settleStranded(w.acc, Date.now())
    w.chain.head++
    expect(await o.settleStranded(w.acc, Date.now() + STRANDED_AGAIN_MS + 1_000)).toBe(1)
    expect(row).toMatchObject({ state: 'confirmed', code: 'EXEC_OK', lateIncluded: true, permissionId: op.permissionId!, calls: op.calls! })
    return { w, op, row }
  }
  test('once: from its row, and not again when the engine finds the op it still watches', async () => {
    const { w } = await settled()
    const first = w.restart()
    expect(first.engine.carried()).toHaveLength(1)
    expect(first.uses()).toBe(1)
    const before = structuredClone(first.acc.ops)
    await first.watch()
    expect(first.engine.carried()).toEqual([])
    expect(first.uses()).toBe(1)
    expect(first.acc.ops).toEqual(before)
    // The next one: the row is all that is left of it.
    const second = w.restart()
    expect([second.acc.carried ?? [], second.uses()]).toEqual([[], 1])
    first.stop()
    second.stop()
  })
  test('once, whatever is on disk from before: an op that is in many rows, or found by its engine and still watched', async () => {
    const { w, op, row } = await settled()
    // The same bytes signed at each review, each time in a row of its own, all found when it landed (Monad, 15 November).
    for (let i = 0; i < 125; i++) w.acc.ops.push({ ...row, opId: `eng-3-8-op-${i + 2}-enter_swap`, state: 'failed', code: 'RECON_UNINCLUDABLE', userOpHash: op.userOpHash!.toUpperCase().replace('0X', '0x') as Hex })
    w.acc.carried = [op, { ...op, opId: 'op-2' }].map((o) => ({ ...o, storedId: row.opId, useRecorded: true }) as never)
    w.store.save()
    const r = w.restart()
    expect([r.engine.carried().length, r.uses()]).toEqual([2, 1])
    await r.watch()
    expect([r.engine.carried().length, r.uses()]).toEqual([0, 1])
    r.stop()
  })
  test('two copies of an op nobody counted yet are one use, and one a stopped engine counted is counted by the next', async () => {
    const w = run()
    const { op, row } = await w.swap()
    w.acc.carried = [op, { ...op, opId: 'op-2' }].map((o) => ({ ...o, storedId: row.opId, useRecorded: true }) as never)
    w.store.save()
    w.chain.events = [{ hash: op.userOpHash!, nonce: op.nonce!, block: 250n }]
    w.chain.head = 300n
    const r = w.restart()
    expect(r.uses()).toBe(0)
    await r.watch()
    expect([r.engine.carried().length, r.uses()]).toEqual([0, 1])
    r.stop()
  })
})

test('every engine of the operator signs on lane 0, the one an old row without its nonce is searched on', async () => {
  expect(ENGINE_NONCE_LANE).toBe(0)
  const set: string[] = []
  for await (const f of new Bun.Glob('**/*.ts').scan({ cwd: `${import.meta.dir}/../src`, absolute: true })) set.push(...((await Bun.file(f).text()).match(/\bnonceLane\b.*/g) ?? []))
  expect(set).toEqual(['nonceLane: ENGINE_NONCE_LANE,'])
})

test('the row of a signed op is written again only when the op moves: its time stays the one of its code', () => {
  const w = run()
  const op = { opId: 'op-1', kind: 'enter_swap', state: 'signed', stateCode: 'OP_SIGNED', intent: { kind: 'enter_swap', pool: POOL, tokenIn: 'USDC', tokenOut: 'USDT', amountIn: 1n }, nonceKey: 0n, nonce: 1n, userOpHash: hashOf(1n) }
  const other = { ...op, opId: 'op-2', nonce: 2n, userOpHash: hashOf(2n) }
  const journal = { ops: [op] as object[] }
  const runner = { engine: { journal, carried: () => [op], reranges: [], cfg: { policy } }, epoch: 3, run: 1, seen: new Map(), alias: new Map() }
  const operator = w.operator() as unknown as { syncEngineOps(a: AccountState, r: object): void }
  const at = Date.now()
  try {
    setSystemTime(new Date(at))
    operator.syncEngineOps(w.acc, runner)
    const row = w.acc.ops[0]!
    expect(row).toMatchObject({ code: 'OP_SIGNED', updatedAt: new Date(at).toISOString() })
    // The account goes on: another op is signed, and a later engine still watches this one.
    setSystemTime(new Date(at + 60_000))
    journal.ops.push(other)
    operator.syncEngineOps(w.acc, runner)
    operator.syncEngineOps(w.acc, { ...runner, engine: { ...runner.engine, journal: { ops: [] } }, run: 2, seen: new Map(), alias: new Map() })
    expect(w.acc.ops).toMatchObject([{ updatedAt: new Date(at).toISOString() }, { updatedAt: new Date(at + 60_000).toISOString() }])
    op.stateCode = 'BUNDLER_ACCEPTED'
    operator.syncEngineOps(w.acc, runner)
    expect(row).toMatchObject({ code: 'BUNDLER_ACCEPTED', updatedAt: new Date(at + 60_000).toISOString() })
  } finally { setSystemTime() }
})
test('identical failures share a row, and an op in flight never does: a submitted row stands for one attempt', () => {
  const w = run()
  const journal = { ops: [] as object[] }
  const runner = { engine: { journal, carried: () => [], reranges: [], cfg: { policy } }, epoch: 3, run: 1, seen: new Map(), alias: new Map() }
  const sync = (w.operator() as unknown as { syncEngineOps(a: AccountState, r: object): void })
  const op = (n: number, state: string, stateCode: string) => ({ opId: `op-${n}`, kind: 'enter_swap', state, stateCode, intent: { kind: 'enter_swap', pool: POOL, tokenIn: 'USDC', tokenOut: 'USDT', amountIn: 1n }, nonceKey: sessionNonceKey(0), nonce: (sessionNonceKey(0) << 64n) | BigInt(n), userOpHash: hashOf(BigInt(n)), ...(state === 'failed' ? { included: { blockNumber: BigInt(n), blockHash: hashOf(1n), txHash: hashOf(BigInt(n)), success: false, actualGasCost: 1n } } : {}) })
  journal.ops.push(op(1, 'failed', 'EXEC_INNER_REVERT'), op(2, 'failed', 'EXEC_INNER_REVERT'))
  sync.syncEngineOps(w.acc, runner)
  expect(w.acc.ops).toMatchObject([{ state: 'failed', count: 2, nonce: '1', nonces: ['2'] }])
  for (const [n, state] of [[3, 'signed'], [4, 'submitted'], [5, 'pending_reconciliation'], [6, 'included']] as const) {
    journal.ops.push(op(n, state, 'BUNDLER_ACCEPTED'))
    sync.syncEngineOps(w.acc, runner)
    expect(w.acc.ops.at(-1)).toMatchObject({ state: 'submitted', userOpHash: hashOf(BigInt(n)), nonce: String(n) })
  }
  expect(w.acc.ops.filter((o) => o.state === 'submitted' && o.nonces)).toEqual([])
  expect(w.acc.ops).toHaveLength(5)
})
