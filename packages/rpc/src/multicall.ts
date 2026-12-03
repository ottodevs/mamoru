import {
  decodeFunctionResult,
  encodeFunctionData,
  parseAbi,
  zeroAddress,
  type Abi,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type Hex,
  type PublicClient,
  type ReadContractParameters,
  type ReadContractReturnType,
} from 'viem'
import type { Address } from '@mamoru/domain'
import type { Registry } from '@mamoru/registry'

export const multicall3Abi = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getEthBalance(address addr) view returns (uint256 balance)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
])

/** Provider limits: one aggregate3 carries at most this many calls and this much inner calldata. */
export const BATCH_MAX_CALLS = 100
export const BATCH_MAX_BYTES = 50_000
/** ABI overhead of one Call3 around its calldata: target, allowFailure, offset and length words. */
const CALL_OVERHEAD_BYTES = 160

/** Multicall3 of a chain, or null when its registry does not pin one: reads then go one by one. */
export function multicall3Of(registry: Registry): Address | null {
  return registry.entries.find((e) => e.name === 'Multicall3')?.address ?? null
}

/** One read: its calldata for the batch, and the same read on its own (what the engine did before batching). */
export type Read<T> = { to: Address; data: Hex; decode: (returnData: Hex) => T; direct: () => Promise<T> }

type Mutability = 'pure' | 'view'

/** A contract read pinned by `p.blockNumber`, usable in a batch or on its own. */
export function contractRead<const abi extends Abi | readonly unknown[], fn extends ContractFunctionName<abi, Mutability>, const args extends ContractFunctionArgs<abi, Mutability, fn>>(
  client: PublicClient,
  p: ReadContractParameters<abi, fn, args>,
): Read<ReadContractReturnType<abi, fn, args>> {
  const call = { abi: p.abi, functionName: p.functionName, args: p.args } as never
  return {
    to: p.address as Address,
    data: encodeFunctionData(call) as Hex,
    decode: (returnData) => decodeFunctionResult({ abi: p.abi, functionName: p.functionName, data: returnData } as never) as never,
    direct: () => client.readContract(p),
  }
}

/** eth_getBalance through Multicall3.getEthBalance; on its own it is the plain eth_getBalance. */
export function balanceRead(client: PublicClient, multicall3: Address | null, holder: Address, blockNumber?: bigint): Read<bigint> {
  return {
    to: multicall3 ?? holder,
    data: encodeFunctionData({ abi: multicall3Abi, functionName: 'getEthBalance', args: [holder] }),
    decode: (returnData) => decodeFunctionResult({ abi: multicall3Abi, functionName: 'getEthBalance', data: returnData }),
    direct: () => client.getBalance(blockNumber === undefined ? { address: holder } : { address: holder, blockNumber }),
  }
}

/**
 * eth_blockNumber through Multicall3.getBlockNumber, at no extra request when it rides in a batch with other
 * reads; on its own (no Multicall3, or asked directly) it is the plain eth_blockNumber.
 */
export function blockNumberRead(client: PublicClient, multicall3: Address | null): Read<bigint> {
  return {
    to: multicall3 ?? zeroAddress,
    data: encodeFunctionData({ abi: multicall3Abi, functionName: 'getBlockNumber' }),
    decode: (returnData) => decodeFunctionResult({ abi: multicall3Abi, functionName: 'getBlockNumber', data: returnData }),
    direct: () => client.getBlockNumber(),
  }
}

/** How one read of a batch ended: its decoded value, or a failure (the direct read is what reports it). */
export type Settled<T> = { ok: true; value: T } | { ok: false; error?: unknown }

/** The result of one read of a batch, available once the batch ran. */
export type Handle<T> = {
  /** The value. A read that failed in the batch is run again on its own: it throws, or answers, exactly as an unbatched read. */
  need: () => Promise<T>
  /** The value, or null when the read failed (reads that are allowed to fail). */
  maybe: () => T | null
}

/**
 * otto/mamoru#534: what one aggregate3 may carry. `maxGas` (with `gasOf`) bounds the summed estimate of the reads' gas: a
 * batch merged across accounts must never run out of the provider's eth_call gas cap, since an inner call starved of gas
 * fails like a revert and `allowFailure` would hide it. Absent: no gas bound (an account's own batch, as before).
 */
export type ChunkLimits = { maxCalls: number; maxBytes: number; maxGas?: bigint; gasOf?: (data: Hex) => bigint }

/** Splits calls into chunks within BATCH_MAX_CALLS and BATCH_MAX_BYTES (or `limits`); a single oversized call gets its own chunk. */
export function chunkCalls<C extends { data: Hex }>(calls: readonly C[], limits: ChunkLimits = { maxCalls: BATCH_MAX_CALLS, maxBytes: BATCH_MAX_BYTES }): C[][] {
  const chunks: C[][] = []
  let current: C[] = []
  let bytes = 0
  let gas = 0n
  for (const c of calls) {
    const size = (c.data.length - 2) / 2 + CALL_OVERHEAD_BYTES
    const g = limits.maxGas !== undefined && limits.gasOf ? limits.gasOf(c.data) : 0n
    if (current.length > 0 && (current.length >= limits.maxCalls || bytes + size > limits.maxBytes || (limits.maxGas !== undefined && gas + g > limits.maxGas))) {
      chunks.push(current)
      current = []
      bytes = 0
      gas = 0n
    }
    current.push(c)
    bytes += size
    gas += g
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/**
 * The reads as Multicall3.aggregate3 requests pinned to `blockNumber` (undefined: `latest`), allowFailure on every call,
 * in chunks within `limits`. A read whose call failed, or whose return data does not decode, is `{ ok: false }`.
 */
export async function aggregateReads(client: PublicClient, multicall3: Address, blockNumber: bigint | undefined, reads: readonly Read<unknown>[], limits?: ChunkLimits): Promise<Settled<unknown>[]> {
  const chunks = chunkCalls(reads, limits)
  const results = await Promise.all(
    chunks.map(async (chunk) => {
      const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [chunk.map((r) => ({ target: r.to, allowFailure: true, callData: r.data }))] })
      const raw = await client.call(blockNumber === undefined ? { to: multicall3, data } : { to: multicall3, data, blockNumber })
      const out = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data: raw.data ?? '0x' })
      if (out.length !== chunk.length) throw new Error(`Multicall3 answered ${out.length} results for ${chunk.length} calls`)
      return out.map((r, i): Settled<unknown> => {
        if (!r.success) return { ok: false }
        try {
          return { ok: true, value: chunk[i]!.decode(r.returnData) }
        } catch {
          // Empty or malformed return data (no contract at the target): the direct read reports it.
          return { ok: false }
        }
      })
    }),
  )
  return results.flat()
}

/**
 * Reads that share one block, sent as explicit Multicall3.aggregate3 calls (allowFailure on every call):
 * the number of requests depends only on the number of reads, never on timing. With no Multicall3 every
 * read runs on its own.
 */
export class Batch {
  private readonly reads: Read<unknown>[] = []
  private settled: Settled<unknown>[] | null = null

  constructor(
    private readonly client: PublicClient,
    private readonly multicall3: Address | null,
    /** Every read of the batch is pinned here; undefined is `latest`. */
    private readonly blockNumber?: bigint,
    /**
     * otto/mamoru#534: runs the reads instead of this batch's own aggregate3 requests (the fleet tick merges the batches
     * of several accounts into shared ones). Same answer shape: one Settled per read, in order. Ignored without Multicall3.
     */
    private readonly exec?: (reads: readonly Read<unknown>[]) => Promise<Settled<unknown>[]>,
  ) {}

  get size(): number {
    return this.reads.length
  }

  add<T>(read: Read<T>): Handle<T> {
    if (this.settled) throw new Error('batch already ran')
    const i = this.reads.push(read as Read<unknown>) - 1
    const at = (): Settled<T> => {
      if (!this.settled) throw new Error('batch not run yet')
      return this.settled[i] as Settled<T>
    }
    return {
      need: async () => {
        const s = at()
        if (s.ok) return s.value
        // Unbatched: the read already ran on its own, its error is the answer.
        if (this.multicall3 === null) throw s.error
        return read.direct()
      },
      maybe: () => {
        const s = at()
        return s.ok ? s.value : null
      },
    }
  }

  async run(): Promise<void> {
    if (this.settled) throw new Error('batch already ran')
    if (this.multicall3 === null) {
      this.settled = await Promise.all(this.reads.map((r) => r.direct().then((value): Settled<unknown> => ({ ok: true, value }), (error): Settled<unknown> => ({ ok: false, error }))))
      return
    }
    const settled = this.exec ? await this.exec(this.reads) : await aggregateReads(this.client, this.multicall3, this.blockNumber, this.reads)
    if (settled.length !== this.reads.length) throw new Error(`batch answered ${settled.length} results for ${this.reads.length} reads`)
    this.settled = settled
  }
}
