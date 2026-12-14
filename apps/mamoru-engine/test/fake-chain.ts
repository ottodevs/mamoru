// Mocked Base for tests: a viem custom transport over in-memory blocks, code, balances, pool state and logs.
import { baseRegistry, type Registry } from '@mamoru/registry'
import {
  custom, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256, multicall3Abi, numberToHex, toHex,
  type Address, type Hex, type PublicClient,
} from 'viem'
import { base } from 'viem/chains'
import { balanceOfAbi, poolEventsAbi, poolSnapshotAbi, poolReadAbi } from '../src/sync/abis.ts'
import { makeClient } from '../src/sync/client.ts'

const readAbi = [...poolReadAbi, ...balanceOfAbi]
const MULTICALL3 = base.contracts.multicall3.address.toLowerCase()
const FAKE_CODE: Hex = '0x6080604052'
const HISTORY = '0x0000f90827f1c53a10cb7a02335b175320002935'

export type FakeLog = { address: Address; blockNumber: number; logIndex: number; txHash: Hex; topics: Hex[]; data: Hex }

export type PoolFake = { sqrtPriceX96: bigint; tick: number; liquidity: bigint; tickCumulatives?: [bigint, bigint]; feeGrowth?: [bigint, bigint]; feeProtocol?: number }

export class FakeChain {
  chainId = 8453
  latest = 1_000_100
  safe = 1_000_080
  down = false
  code = new Map<string, Hex>()
  pools = new Map<string, PoolFake>()
  balances = new Map<string, bigint>() // `${token}:${owner}`, token 'ETH' for native
  /** Owners whose balanceOf reverts, lower case. */
  balanceReverts = new Set<string>()
  logs: FakeLog[] = []
  calls: string[] = []
  /** Base fee of every block; null leaves the field out, as some nodes do. */
  baseFee: bigint | null = 0n
  /** Multicall3 reverts as a whole. */
  multicallDown = false
  /** Block number whose hash differs when it is read by number. */
  forkAt: number | null = null
  /** Reads of a block by number fail; the head tags still answer. */
  numberedBlocksDown = false
  /** Block parameter of every Multicall3 request, in order. */
  multicalls: number[] = []
  /** Block parameter of every eth_call, as sent. */
  callParams: unknown[] = []
  /** Block the eth_call in hand runs at: the history contract answers for the 8,191 blocks before it. */
  private callBlock = 0

  /** Hash of block `n` as a numbered read or BLOCKHASH sees it: another one at `forkAt`. */
  private canonicalHash(n: number): Hex {
    return this.forkAt === n ? keccak256(toHex(`fork-${n}`)) : this.hashOf(n)
  }

  hashOf(n: number): Hex {
    return keccak256(toHex(`block-${n}`))
  }

  timeOf(n: number): number {
    return 1_790_000_000 + n * 2
  }

  /** Registry whose pinned code hashes match this chain's code. */
  registry(): Registry {
    const h = keccak256(FAKE_CODE)
    for (const e of baseRegistry.entries) this.code.set(e.address.toLowerCase(), FAKE_CODE)
    return { ...baseRegistry, entries: baseRegistry.entries.map((e) => ({ ...e, codeHash: h })) }
  }

  setBalance(token: Address | 'ETH', owner: Address, amount: bigint): void {
    this.balances.set(`${token.toLowerCase()}:${owner.toLowerCase()}`, amount)
  }

  addSwap(pool: Address, blockNumber: number, logIndex: number, a: { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; liquidity: bigint; tick: number }): void {
    const sender = '0x1111111111111111111111111111111111111111'
    const topics = encodeEventTopics({ abi: poolEventsAbi, eventName: 'Swap', args: { sender, recipient: sender } }) as Hex[]
    const data = encodeAbiParameters(
      [{ type: 'int256' }, { type: 'int256' }, { type: 'uint160' }, { type: 'uint128' }, { type: 'int24' }],
      [a.amount0, a.amount1, a.sqrtPriceX96, a.liquidity, a.tick],
    )
    this.logs.push({ address: pool, blockNumber, logIndex, txHash: keccak256(toHex(`tx-${blockNumber}-${logIndex}`)), topics, data })
  }

  addLiquidity(pool: Address, kind: 'Mint' | 'Burn', blockNumber: number, logIndex: number, a: { tickLower: number; tickUpper: number; amount: bigint; amount0: bigint; amount1: bigint }): void {
    const owner = '0x2222222222222222222222222222222222222222'
    const topics = encodeEventTopics({ abi: poolEventsAbi, eventName: kind, args: { owner, tickLower: a.tickLower, tickUpper: a.tickUpper } }) as Hex[]
    const data =
      kind === 'Mint'
        ? encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [owner, a.amount, a.amount0, a.amount1])
        : encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [a.amount, a.amount0, a.amount1])
    this.logs.push({ address: pool, blockNumber, logIndex, txHash: keccak256(toHex(`tx-${blockNumber}-${logIndex}`)), topics, data })
  }

  private block(n: number) {
    return {
      number: numberToHex(n), hash: this.hashOf(n), parentHash: this.hashOf(n - 1), timestamp: numberToHex(this.timeOf(n)),
      transactions: [], uncles: [], logsBloom: null, gasLimit: '0x0', gasUsed: '0x0', ...(this.baseFee === null ? {} : { baseFeePerGas: numberToHex(this.baseFee) }), difficulty: '0x0', size: '0x0',
    }
  }

  private blockParam(p: unknown): number {
    if (p === 'latest') return this.latest
    if (p === 'safe') return this.safe
    // EIP-1898: a backend that does not have the block fails instead of answering from another chain.
    if (p && typeof p === 'object' && 'blockHash' in p) {
      const h = String((p as { blockHash: string }).blockHash).toLowerCase()
      const n = [this.latest, this.safe].find((b) => this.hashOf(b).toLowerCase() === h)
      if (n === undefined) throw new Error('header not found')
      return n
    }
    return Number(p as string)
  }

  /** One contract read. Multicall3.aggregate3 runs each inner call through here and reports a revert per call. */
  private call(to: Address, data: Hex): Hex {
    if (to.toLowerCase() === HISTORY) {
      // EIP-2935: the hash of block n from the state of the block the call runs in, a revert outside the window.
      const n = Number(BigInt(data))
      if (n >= this.callBlock || this.callBlock - n > 8191) throw new Error('execution reverted')
      return this.canonicalHash(n)
    }
    if (to.toLowerCase() === MULTICALL3) {
      if (this.multicallDown) throw new Error('execution reverted')
      const { args, functionName } = decodeFunctionData({ abi: multicall3Abi, data })
      if (functionName === 'getEthBalance') {
        return encodeFunctionResult({ abi: multicall3Abi, functionName: 'getEthBalance', result: this.balances.get(`eth:${(args[0] as string).toLowerCase()}`) ?? 0n })
      }
      const inner = args[0] as readonly { target: Address; callData: Hex }[]
      const result = inner.map((c) => {
        try {
          return { success: true, returnData: this.call(c.target, c.callData) }
        } catch {
          return { success: false, returnData: '0x' as Hex }
        }
      })
      return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result })
    }
    const call = decodeFunctionData({ abi: [...readAbi, ...poolSnapshotAbi], data })
    const pool = this.pools.get(to.toLowerCase())
    if (call.functionName === 'balanceOf') {
      const owner = (call.args[0] as string).toLowerCase()
      if (this.balanceReverts.has(owner)) throw new Error('execution reverted')
      return encodeFunctionResult({ abi: readAbi, functionName: 'balanceOf', result: this.balances.get(`${to.toLowerCase()}:${owner}`) ?? 0n })
    }
    if (!pool) throw new Error('execution reverted')
    if (call.functionName === 'slot0') {
      return encodeFunctionResult({ abi: readAbi, functionName: 'slot0', result: [pool.sqrtPriceX96, pool.tick, 0, 1, 1, pool.feeProtocol ?? 0, true] })
    }
    if (call.functionName === 'liquidity') return encodeFunctionResult({ abi: readAbi, functionName: 'liquidity', result: pool.liquidity })
    if (call.functionName === 'feeGrowthGlobal0X128' || call.functionName === 'feeGrowthGlobal1X128') {
      if (!pool.feeGrowth) throw new Error('execution reverted')
      return encodeFunctionResult({ abi: poolSnapshotAbi, functionName: call.functionName, result: pool.feeGrowth[call.functionName === 'feeGrowthGlobal0X128' ? 0 : 1] })
    }
    if (!pool.tickCumulatives) throw new Error('execution reverted: OLD')
    // observe([window, 0]) answers both cumulatives; observe([0]) only the current one.
    const one = (call.args[0] as readonly number[]).length === 1
    return encodeFunctionResult({ abi: readAbi, functionName: 'observe', result: one ? [[pool.tickCumulatives[1]], [0n]] : [pool.tickCumulatives, [0n, 0n]] })
  }

  async request({ method, params }: { method: string; params?: unknown }): Promise<unknown> {
    this.calls.push(method)
    if (this.down) throw new Error('connection refused')
    const ps = (params ?? []) as unknown[]
    switch (method) {
      case 'eth_chainId':
        return numberToHex(this.chainId)
      case 'eth_blockNumber':
        return numberToHex(this.latest)
      case 'eth_getBlockByNumber': {
        if (this.numberedBlocksDown && typeof ps[0] === 'string' && ps[0].startsWith('0x')) throw new Error('connection refused')
        const b = this.block(this.blockParam(ps[0]))
        // A numbered read after the head read can be made to answer another hash: a reorg, or a second provider on a fork.
        return typeof ps[0] === 'string' && ps[0].startsWith('0x') ? { ...b, hash: this.canonicalHash(Number(ps[0])) } : b
      }
      case 'eth_getCode':
        return this.code.get((ps[0] as string).toLowerCase()) ?? '0x'
      case 'eth_getBalance':
        return numberToHex(this.balances.get(`eth:${(ps[0] as string).toLowerCase()}`) ?? 0n)
      case 'eth_call': {
        const { to, data } = ps[0] as { to: Address; data: Hex }
        if (to.toLowerCase() === MULTICALL3) this.multicalls.push(this.blockParam(ps[1]))
        this.callBlock = this.blockParam(ps[1])
        this.callParams.push(ps[1])
        return this.call(to, data)
      }
      case 'eth_getLogs': {
        const f = ps[0] as { address: Address; fromBlock: Hex; toBlock: Hex }
        const from = Number(f.fromBlock)
        const to = Number(f.toBlock)
        return this.logs
          .filter((l) => l.address.toLowerCase() === f.address.toLowerCase() && l.blockNumber >= from && l.blockNumber <= to)
          .map((l) => ({
            address: l.address, blockNumber: numberToHex(l.blockNumber), blockHash: this.hashOf(l.blockNumber), logIndex: numberToHex(l.logIndex),
            transactionHash: l.txHash, transactionIndex: '0x0', topics: l.topics, data: l.data, removed: false,
          }))
      }
      default:
        throw new Error(`fake chain: ${method} not supported`)
    }
  }

  client(): PublicClient {
    return makeClient(custom({ request: (a) => this.request(a) }, { retryCount: 0 }))
  }
}
