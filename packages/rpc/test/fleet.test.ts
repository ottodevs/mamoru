import { describe, expect, test } from 'bun:test'
import { createPublicClient, custom, decodeFunctionData, encodeFunctionData, encodeFunctionResult, type Hex, type PublicClient } from 'viem'
import { ReasonError, type Address } from '@mamoru/domain'
import { address, baseRegistry, erc20Abi, erc4626Abi } from '@mamoru/registry'
import {
  BATCH_MAX_CALLS,
  FLEET_CHUNK_GAS,
  FLEET_CHUNK_LIMITS,
  FLEET_VAULT_READ_GAS,
  chunkCalls,
  createDeployedChecker,
  cloneDepositsCursor,
  cloneHistoryCursor,
  contractRead,
  depositsCursor,
  fleetReadGas,
  historyCursor,
  multicall3Abi,
  observationDiff,
  observe,
  observeFleet,
  stableJson,
  type ObservationAnchor,
  type ObserveInput,
} from '../src/index.ts'
import { FakeChain, Revert } from './fake-chain.ts'
import type { Observation } from '@mamoru/decide'

const MC3 = address('Multicall3', baseRegistry).toLowerCase()
const VAULTS = ['vault:gtUSDCp', 'vault:waBasUSDC'] as const
const acct = (i: number) => `0x${(0xa000 + i).toString(16).padStart(40, '0')}` as Address
const DEPOSITOR = '0x00000000000000000000000000000000000000cc' as Address

/**
 * 17 accounts: #0 three positions with history and deposits, #1 none, #2 eleven positions (past the 8 asked ahead),
 * #3 an undeployed Safe, #4 a vault that reverts for it, #5 shares in both vaults, the rest a position each.
 */
function fleetChain(): FakeChain {
  const c = new FakeChain()
  for (let i = 0; i < 17; i++) {
    const a = acct(i)
    if (i !== 3) c.code.set(a.toLowerCase(), '0x6001')
    c.native.set(a.toLowerCase(), BigInt(i + 1) * 10n ** 15n)
    c.nonces.set(a.toLowerCase(), BigInt(i))
    c.setBalance('USDC', a, BigInt(i) * 1_000_000n)
    c.setBalance('cbBTC', a, BigInt(i) * 7n)
  }
  const pools = ['pool:USDC/cbBTC/500', 'pool:WETH/USDC/3000', 'pool:USDC/USDT/100']
  c.addPosition(acct(0), 11n, pools[0]!, [100n, 2n])
  c.addPosition(acct(0), 12n, pools[1]!, [0n, 300n])
  c.addPosition(acct(0), 13n, pools[2]!, [5n, 6n])
  c.addPositionEvent('DecreaseLiquidity', 11n, 850n, 0, [40n, 1n])
  c.addPositionEvent('Collect', 11n, 850n, 1, [30n, 1n])
  c.addPositionEvent('Collect', 12n, 950n, 3, [9n, 9n])
  c.addDeposit('USDC', DEPOSITOR, acct(0), 5_000_000n, 890n, 2)
  c.addDeposit('USDC', DEPOSITOR, acct(0), 1_000_000n, 990n, 0)
  for (let k = 0; k < 11; k++) c.addPosition(acct(2), 200n + BigInt(k), pools[k % 3]!, [BigInt(k), 1n])
  for (let i = 6; i < 17; i++) c.addPosition(acct(i), 300n + BigInt(i), pools[i % 3]!, [1n, BigInt(i)])
  c.addDeposit('USDC', DEPOSITOR, acct(7), 3_000_000n, 995n, 1)
  // Vaults: shares for #5 in both, for #0 in gtUSDCp; waBasUSDC reverts every read for #4.
  const shares = new Map<string, bigint>([
    [`gt:${acct(0).toLowerCase()}`, 9n * 10n ** 18n],
    [`gt:${acct(5).toLowerCase()}`, 70n * 10n ** 18n],
    [`wa:${acct(5).toLowerCase()}`, 5n * 10n ** 18n],
  ])
  const vault = (tag: string, revertFor: Address | null) => (data: Hex) => {
    const call = decodeFunctionData({ abi: erc4626Abi, data })
    const who = String(call.args?.[0]).toLowerCase()
    if (revertFor && who === revertFor.toLowerCase()) throw new Revert('paused')
    const s = shares.get(`${tag}:${who}`) ?? 0n
    const result = call.functionName === 'convertToAssets' ? (call.args[0] as bigint) / 10n ** 12n : call.functionName === 'maxDeposit' ? 10n ** 15n : s
    return encodeFunctionResult({ abi: erc4626Abi, functionName: call.functionName, result } as never)
  }
  c.contracts.set(address('vault:gtUSDCp', baseRegistry).toLowerCase(), vault('gt', null))
  c.contracts.set(address('vault:waBasUSDC', baseRegistry).toLowerCase(), vault('wa', acct(4)))
  return c
}

function inputOf(i: number, over: Partial<ObserveInput> = {}): ObserveInput {
  return {
    chainId: 8453,
    account: acct(i),
    nonceKey: 0n,
    depositsAfter: 800n,
    sessions: [],
    allowedTokenIds: i === 0 ? [11n, 12n, 13n] : i === 2 ? Array.from({ length: 11 }, (_, k) => 200n + BigInt(k)) : i >= 6 ? [300n + BigInt(i)] : [],
    historyFromBlock: 800n,
    intents: { paused: false, exitRequested: false },
    slot: null,
    twapWindowSeconds: 1800,
    opGasUnits: 5_100_000n,
    maxPriorityFeePerGas: 1_000_000n,
    savingsAsset: 'USDC',
    ethPricePool: 'pool:WETH/USDC/3000',
    vaults: [...VAULTS],
    catchUpBlocks: 50n,
    ...over,
  }
}

type Cursors = { history: ReturnType<typeof historyCursor>; deposits: ReturnType<typeof depositsCursor> }
const freshCursors = (n: number): Cursors[] => Array.from({ length: n }, () => ({ history: historyCursor(), deposits: depositsCursor() }))
const withCursors = (i: number, k: Cursors, over: Partial<ObserveInput> = {}) => inputOf(i, { historyCursor: k.history, depositsCursor: k.deposits, ...over })

async function anchorOf(c: FakeChain): Promise<ObservationAnchor> {
  const [block, safe] = await Promise.all([c.client.getBlock({ blockTag: 'latest' }), c.client.getBlock({ blockTag: 'safe' })])
  return { chainId: 8453, block, safe }
}

/** The aggregate3 requests the chain answered, by the number of calls each carried. */
const aggregateSizes = (c: FakeChain) =>
  c.requests
    .filter((r) => r.method === 'eth_call' && String(r.params[0].to).toLowerCase() === MC3)
    .map((r) => decodeFunctionData({ abi: multicall3Abi, data: r.params[0].data }))
    .filter((d) => d.functionName === 'aggregate3')
    .map((d) => (d.args[0] as readonly { callData: Hex }[]).map((x) => x.callData))

describe('otto/mamoru#534: the fleet observation', () => {
  test('equals each account\'s own observe at the same block: vaults, no positions, many positions, a reverting vault, an undeployed Safe', async () => {
    const c = fleetChain()
    const own = freshCursors(17)
    const mine = freshCursors(17)
    const expected: Observation[] = []
    for (let i = 0; i < 17; i++) expected.push(await observe(c.client, withCursors(i, own[i]!)))
    const fleet = await observeFleet(c.client, await anchorOf(c), Array.from({ length: 17 }, (_, i) => ({ key: `k${i}`, input: withCursors(i, mine[i]!) })))
    for (let i = 0; i < 17; i++) {
      const r = fleet.results.get(`k${i}`)!
      expect(r.ok).toBe(true)
      if (!r.ok) continue
      expect(observationDiff(r.observation, expected[i]!)).toEqual([])
      expect(stableJson(r.observation)).toBe(stableJson(expected[i]!))
      // The cursors moved exactly as observe moved its own.
      expect(stableJson(mine[i]!.history)).toBe(stableJson(own[i]!.history))
      expect(stableJson(mine[i]!.deposits)).toBe(stableJson(own[i]!.deposits))
    }
    const byIndex = (i: number) => (fleet.results.get(`k${i}`) as { observation: (typeof expected)[number] }).observation
    expect(byIndex(3).account.deployed).toBe(false)
    expect(byIndex(4).vaultsUnread).toEqual(['vault:waBasUSDC'])
    expect(byIndex(2).positions.length).toBe(11)
    expect(byIndex(1).positions).toEqual([])
    expect(byIndex(5).vaults?.map((v) => v.shares)).toEqual([70n * 10n ** 18n, 5n * 10n ** 18n])
    expect(byIndex(0).deposits.length).toBe(2)
  })

  test('steady state, 17 accounts: requests per period before (each engine observes) and after (one fleet tick)', async () => {
    const c = fleetChain()
    const own = freshCursors(17)
    const mine = freshCursors(17)
    // The fleet tick keeps its own code checker across periods, as the operator does.
    const deployed = createDeployedChecker()
    const fleetOf = (over: Partial<ObserveInput> = {}) => Array.from({ length: 17 }, (_, i) => ({ key: `k${i}`, input: withCursors(i, mine[i]!, over) }))
    // eth_chainId is answered by the operator's proxy without a provider: left out of the counts.
    const counts = () => {
      const m = c.byMethod()
      delete m.eth_chainId
      return { total: Object.values(m).reduce((a, b) => a + b, 0), ...m } as { total: number } & Record<string, number>
    }
    // Warm both: cursors read from activation, the account code seen.
    for (let i = 0; i < 17; i++) await observe(c.client, withCursors(i, own[i]!))
    await observeFleet(c.client, await anchorOf(c), fleetOf(), { deployed })
    // Next period: the head and the safe block moved on.
    c.head = 1150n
    c.safe = 1050n
    c.requests.length = 0
    for (let i = 0; i < 17; i++) await observe(c.client, withCursors(i, own[i]!, { depositsAfter: 900n }))
    const before = counts()
    // The second review of an engine in the same safe head (its code settled): what a steady period costs.
    c.requests.length = 0
    for (let i = 0; i < 17; i++) await observe(c.client, withCursors(i, own[i]!, { depositsAfter: 900n }))
    const beforeSteady = counts()
    c.requests.length = 0
    const anchor = await anchorOf(c)
    const fleet = await observeFleet(c.client, anchor, fleetOf({ depositsAfter: 900n }), { deployed })
    const after = { ...counts(), aggregate3: fleet.aggregates, waves: fleet.waves }
    c.requests.length = 0
    await observeFleet(c.client, await anchorOf(c), fleetOf({ depositsAfter: 900n }), { deployed })
    const afterSteady = counts()
    console.log('[fleet requests, 17 accounts, one period]', JSON.stringify({ before, beforeSteady, after, afterSteady }))
    expect([...fleet.results.values()].every((r) => r.ok)).toBe(true)
    // The account reads of round 1 and the pools: one aggregate3 per engine before (17), a few merged ones after.
    expect(after.aggregate3).toBeLessThan(10)
    expect(afterSteady.total).toBeLessThan(beforeSteady.total / 2)
    // Headers: latest, safe and the hash check once per tick, against 3 per engine; the deposits cursors' check of the
    // block they end at is the same block for every account at one anchor, asked at once (viem shares a block read in
    // flight), against one per engine.
    expect(beforeSteady.eth_getBlockByNumber).toBe(17 * 4)
    expect(afterSteady.eth_getBlockByNumber).toBeLessThanOrEqual(8)
    // Only the undeployed Safe (#3) is asked again: "not deployed" is never kept.
    expect(afterSteady.eth_getCode).toBe(1)
  })

  test('merged aggregate3 requests stay within the call, byte and gas limits, and carry every read once', async () => {
    const c = fleetChain()
    c.requests.length = 0
    const fleet = await observeFleet(c.client, await anchorOf(c), Array.from({ length: 17 }, (_, i) => ({ key: `k${i}`, input: inputOf(i, { historyCursor: historyCursor() }) })))
    expect([...fleet.results.values()].every((r) => r.ok)).toBe(true)
    const sizes = aggregateSizes(c)
    expect(sizes.length).toBe(fleet.aggregates)
    for (const calls of sizes) {
      expect(calls.length).toBeLessThanOrEqual(BATCH_MAX_CALLS)
      expect(calls.reduce((g, d) => g + fleetReadGas(d), 0n)).toBeLessThanOrEqual(FLEET_CHUNK_GAS)
    }
    // Every account's vault reads went out: 2 vaults x 5 reads x 17 accounts, never twice.
    const vaultCalls = sizes.flat().filter((d) => fleetReadGas(d) === FLEET_VAULT_READ_GAS)
    expect(vaultCalls.length).toBe(17 * 2 * 4)
  })

  test('chunking: calls, bytes and gas each start a new chunk; a lone oversized call keeps its own', () => {
    const vault = (holder: Address) => ({ data: encodeFunctionData({ abi: erc4626Abi, functionName: 'maxWithdraw', args: [holder] }) })
    const cheap = (holder: Address) => ({ data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [holder] }) })
    // 40 vault reads at 600k each: 20M fits 33, the 34th starts a chunk.
    const heavy = Array.from({ length: 40 }, (_, i) => vault(acct(i)))
    expect(chunkCalls(heavy, FLEET_CHUNK_LIMITS).map((x) => x.length)).toEqual([33, 7])
    // 250 cheap reads: the call limit (100) wins over gas (60k each, 333 would fit).
    expect(chunkCalls(Array.from({ length: 250 }, (_, i) => cheap(acct(i))), FLEET_CHUNK_LIMITS).map((x) => x.length)).toEqual([100, 100, 50])
    // Bytes: one huge call alone, then the rest.
    const huge = { data: `0x${'ab'.repeat(60_000)}` as Hex }
    expect(chunkCalls([cheap(acct(1)), huge, cheap(acct(2))], FLEET_CHUNK_LIMITS).map((x) => x.length)).toEqual([1, 1, 1])
    // Without limits (an account's own batch): as before, no gas bound.
    expect(chunkCalls(heavy).map((x) => x.length)).toEqual([40])
  })

  test('a block hash that changed during the tick fails every account and applies nothing', async () => {
    const c = fleetChain()
    const anchor = await anchorOf(c)
    const cursors = freshCursors(3)
    let applied = 0
    const firstBatch: ObserveInput['firstBatch'] = (batch, n) => {
      const h = batch.add(contractRead(c.client, { address: address('USDC', baseRegistry), abi: erc20Abi, functionName: 'balanceOf', args: [acct(0)], blockNumber: n }))
      return async () => {
        await h.need()
        applied++
      }
    }
    // The hash check after the reads finds another block 1000.
    c.onRequest = (r) => {
      if (r.method === 'eth_getLogs') c.forked.add(1000n)
    }
    const run = observeFleet(c.client, anchor, [0, 1, 2].map((i) => ({ key: `k${i}`, input: withCursors(i, cursors[i]!, { firstBatch }) })))
    expect(run).rejects.toThrow(ReasonError)
    await run.catch((e) => expect((e as ReasonError).code).toBe('OBS_BLOCK_INCONSISTENT'))
    expect(applied).toBe(0)
    for (const k of cursors) expect(k.history.through).toBe(-1n)
  })

  test('one account whose reads fail gets its own error; the others are observed', async () => {
    const c = fleetChain()
    const bad = inputOf(1, { vaults: ['pool:USDC/cbBTC/500' as never] })
    const fleet = await observeFleet(c.client, await anchorOf(c), [
      { key: 'good', input: inputOf(0, { historyCursor: historyCursor() }) },
      { key: 'bad', input: bad },
      { key: 'other', input: inputOf(6, { historyCursor: historyCursor() }) },
    ])
    expect(fleet.results.get('good')!.ok).toBe(true)
    expect(fleet.results.get('other')!.ok).toBe(true)
    const r = fleet.results.get('bad')!
    expect(r.ok).toBe(false)
    if (!r.ok) expect((r.error as ReasonError).code).toBe('POLICY_TARGET_NOT_IN_REGISTRY')
  })

  test('cursor clones share nothing with the cursor they copy', () => {
    const h = historyCursor()
    h.ids.add('1')
    h.events.push({ kind: 'collect', tokenId: 1n, amount0: 1n, amount1: 2n, logIndex: 0, blockNumber: 5n, txHash: `0x${'1'.repeat(64)}` })
    const k = cloneHistoryCursor(h)
    k.ids.add('2')
    k.events[0]!.amount0 = 9n
    expect([...h.ids]).toEqual(['1'])
    expect(h.events[0]!.amount0).toBe(1n)
    const d = depositsCursor()
    const e = cloneDepositsCursor(d)
    e.deposits.push({ token: 'USDC', amount: 1n, block: 1n, txHash: `0x${'2'.repeat(64)}`, logIndex: 0, safe: true })
    expect(d.deposits).toEqual([])
  })

  test('gate r1: accounts with another Multicall3 setting (none) read alone, never waited on; the tick completes', async () => {
    const c = fleetChain()
    const own = freshCursors(3)
    const mine = freshCursors(3)
    const over = [{}, { multicall3: null }, {}] as Partial<ObserveInput>[]
    const expected = []
    for (const i of [0, 1, 2]) expected.push(await observe(c.client, withCursors(i, own[i]!, over[i])))
    const fleet = await observeFleet(c.client, await anchorOf(c), [0, 1, 2].map((i) => ({ key: `k${i}`, input: withCursors(i, mine[i]!, over[i]) })), { timeoutMs: 5_000 })
    for (const i of [0, 1, 2]) {
      const r = fleet.results.get(`k${i}`)!
      expect(r.ok).toBe(true)
      if (r.ok) expect(stableJson(r.observation)).toBe(stableJson(expected[i]!))
    }
  })

  test('gate r1: a participant that never gets its reads: the whole observation is given up at its timeout, nothing applied', async () => {
    const c = fleetChain()
    // Every log read hangs: no account ever finishes its reads.
    const hung = createPublicClient({ transport: custom({ request: (r: { method: string; params?: unknown }) => (r.method === 'eth_getLogs' ? new Promise(() => {}) : c.client.request(r as never)) }, { retryCount: 0 }) }) as PublicClient
    const cursors = freshCursors(3)
    const started = Date.now()
    const run = observeFleet(hung, await anchorOf(c), [0, 1, 2].map((i) => ({ key: `k${i}`, input: withCursors(i, cursors[i]!) })), { timeoutMs: 150 })
    await expect(run).rejects.toThrow('gave up')
    expect(Date.now() - started).toBeLessThan(2_000)
    for (const k of cursors) expect(k.history.through).toBe(-1n)
  })
})
