// The operator's own Relayer over a node that only takes signed transactions: what left it, and what a relay says of it, are of the
// real thing and not of a stand-in for it (guardian-relayer.test.ts, backup-owner-remove.test.ts).
import { keccak256, parseTransaction, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { Relayer } from '../src/relayer.ts'

export function rawNode() {
  const raw: { nonce: number; hash: Hex }[] = []
  /** `reading`: what happens while the relayer reads for a transaction, before it is signed. `takes`: false, the node has it and answers an error. */
  const node = { reading: async () => {}, takes: true }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const { id, method, params } = (await req.json()) as { id: number; method: string; params: [Hex] }
      if (method !== 'eth_sendRawTransaction') throw new Error(method)
      const hash = keccak256(params[0])
      raw.push({ nonce: parseTransaction(params[0]).nonce!, hash })
      return Response.json({ jsonrpc: '2.0', id, ...(node.takes ? { result: hash } : { error: { code: -32000, message: 'the node went away' } }) })
    },
  })
  const client = {
    readContract: async () => 0n,
    estimateGas: async () => (await node.reading(), 21_000n),
    estimateFeesPerGas: async () => ({ maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    getTransactionCount: async () => 41,
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ transactionHash: hash, status: 'success', blockNumber: 1n, logs: [] }),
  } as unknown as PublicClient
  const relayer = new Relayer(`0x${'11'.repeat(32)}`, client, `http://127.0.0.1:${server.port}`, 8453)
  return { raw, node, send: (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex, nonce: number) => void, turn?: () => Promise<void>) => relayer.send(tx, undefined, undefined, onSigned, undefined, turn), stop: () => server.stop(true) }
}
