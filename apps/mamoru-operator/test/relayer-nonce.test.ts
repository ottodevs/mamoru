import { afterAll, describe, expect, test } from 'bun:test'
import { parseTransaction, type Hex, type PublicClient } from 'viem'
import { Relayer } from '../src/relayer.ts'

// A JSON-RPC stub that takes any raw transaction and remembers the nonce it carried.
const nonces: number[] = []
/** Every method the stub was asked, in order. */
const calls: string[] = []
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: async (req) => {
    type Call = { id: number; method: string; params: unknown[] }
    const one = (m: Call) => {
      calls.push(m.method)
      const result =
        m.method === 'eth_chainId'
          ? '0x2105'
          : m.method === 'eth_sendRawTransaction'
            ? (nonces.push(parseTransaction(m.params[0] as Hex).nonce ?? -1), `0x${String(nonces.length).padStart(64, '0')}`)
            : m.method === 'eth_getBlockByNumber'
              ? { baseFeePerGas: '0x4c4b40', number: '0x1', timestamp: '0x1' }
              : m.method === 'eth_maxPriorityFeePerGas'
                ? '0xf4240'
                : null
      return { jsonrpc: '2.0', id: m.id, result }
    }
    const body = (await req.json()) as Call | Call[]
    return Response.json(Array.isArray(body) ? body.map(one) : one(body))
  },
})
afterAll(() => server.stop(true))

/** A provider whose pending count is whatever `count` says: a lagging node repeats an old one. */
function relayer(count: () => number, order?: string[], l1Fee: () => Promise<bigint> = async () => 0n) {
  const client = {
    readContract: async ({ functionName }: { functionName: string }) => (functionName === 'getL1Fee' ? l1Fee() : null),
    estimateGas: async () => 21_000n,
    estimateFeesPerGas: async () => (order?.push('fees'), { maxFeePerGas: 6_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    getTransactionCount: async () => count(),
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => ({ transactionHash: hash, status: 'success', blockNumber: 1n, logs: [] }),
  } as unknown as PublicClient
  return new Relayer(`0x${'11'.repeat(32)}`, client, `http://127.0.0.1:${server.port}`, 8453)
}
const TO = `0x${'22'.repeat(20)}` as const

describe('the relayer does not reuse the nonce of a transaction a provider just accepted', () => {
  test('a lagging node repeats the count right after a send: the next send goes one above it', async () => {
    nonces.length = 0
    const r = relayer(() => 41)
    await r.send({ to: TO, value: 1n })
    await r.send({ to: TO, data: '0x01' })
    expect(nonces).toEqual([41, 42])
  })

  test('onSending runs after the reads and before the provider gets the transaction', async () => {
    nonces.length = 0
    const order: string[] = []
    const r = relayer(() => (order.push('count'), 3), order)
    await r.send({ to: TO, value: 1n }, () => order.push('sent'), () => (calls.push('mark'), order.push(`sending:${nonces.length}`)))
    expect(order).toEqual(['count', 'fees', 'sending:0', 'sent'])
    // After onSending the provider was asked for one thing only: to take the signed transaction.
    expect(calls.slice(calls.lastIndexOf('mark') + 1)).toEqual(['eth_sendRawTransaction'])
  })

  test('a count ahead of what this process mined is taken as is', async () => {
    nonces.length = 0
    let n = 7
    const r = relayer(() => n)
    await r.send({ to: TO, value: 1n })
    n = 12
    await r.send({ to: TO, value: 1n })
    expect(nonces).toEqual([7, 12])
  })

  /** A send at that nonce, beside what had it. */
  const beside = (nonce: number, ...hashes: Hex[]) => ({ nonce, beside: hashes })

  test('otto/mamoru#613: a send that must have the nonce of an earlier one takes it, whatever this process sent after it, and the next is after the last of all', async () => {
    nonces.length = 0
    const r = relayer(() => 41)
    const signed: { hash: Hex; nonce: number }[] = []
    const send = (only?: { nonce: number; beside: readonly Hex[] }) => r.send({ to: TO, value: 1n }, undefined, undefined, (hash, nonce) => signed.push({ hash, nonce }), only)
    await send()
    await send()
    for (const only of [beside(41, signed[0]!.hash), undefined, beside(50), undefined]) await send(only)
    expect(nonces).toEqual([41, 42, 41, 43, 50, 51])
    expect(signed.map((s) => s.nonce)).toEqual(nonces)
  })

  test('otto/mamoru#613: it does not take the nonce of another transaction: one this process signed there since, or one a node has waiting', async () => {
    nonces.length = 0
    let n = 41
    const r = relayer(() => n)
    const hashes: Hex[] = []
    const send = (value: bigint, only?: { nonce: number; beside: readonly Hex[] }) => r.send({ to: TO, value }, undefined, undefined, (hash) => hashes.push(hash), only)
    const forget = () => ((r as unknown as { lastSent: { at: number } }).lastSent.at -= 121_000)
    await send(1n)
    // Lost; two minutes on, another account's transaction is signed with its nonce.
    forget()
    await send(2n)
    await expect(send(1n, beside(41, hashes[0]!))).rejects.toThrow('nonce 41 was signed for something else since')
    // Beside both it may: they are all of one caller.
    await send(3n, beside(41, hashes[0]!, hashes[1]!))
    // This process knows nothing of nonce 60, and a node has one there.
    n = 61
    await expect(send(1n, beside(60))).rejects.toThrow('a node has a transaction with nonce 60 already')
    expect([nonces, hashes.length]).toEqual([[41, 41, 41], 3])
    // A transaction whose caller refused to write it down never left, and takes no nonce.
    n = 41
    const other = relayer(() => n)
    await expect(other.send({ to: TO, value: 9n }, undefined, undefined, () => { throw new Error('disk full') })).rejects.toThrow('disk full')
    const own: Hex[] = []
    await other.send({ to: TO, value: 1n }, undefined, undefined, (hash) => own.push(hash), beside(41))
    // The one that replaces a stuck transaction has its nonce from then on.
    await other.cancel(41, { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })
    await expect(other.send({ to: TO, value: 1n }, undefined, undefined, undefined, beside(41, ...own))).rejects.toThrow('something else since')
  })

  test('otto/mamoru#613: the same nonce sent again counts as the last one for two minutes more', async () => {
    nonces.length = 0
    const r = relayer(() => 41)
    const { hash } = await r.send({ to: TO, value: 1n })
    ;(r as unknown as { lastSent: { at: number } }).lastSent.at -= 121_000
    ;(r as unknown as { signed: Map<number, Hex> }).signed.set(41, hash)
    await r.send({ to: TO, value: 1n }, undefined, undefined, undefined, beside(41, hash))
    await r.send({ to: TO, value: 2n })
    expect(nonces).toEqual([41, 41, 42])
  })

  test('otto/mamoru#613: the receipt of a transaction that took the place of ours is not ours', async () => {
    const r = relayer(() => 41)
    ;(r as unknown as { client: { waitForTransactionReceipt: () => Promise<unknown> } }).client.waitForTransactionReceipt = async () => ({ transactionHash: `0x${'dd'.repeat(32)}`, status: 'success', blockNumber: 1n, logs: [] })
    await expect(r.send({ to: TO, value: 1n })).rejects.toThrow('was replaced at its nonce by')
  })

  test('otto/mamoru#615: when onSigned throws nothing is broadcast, whoever waits behind it goes on, and takes the nonce it would have had', async () => {
    nonces.length = 0
    calls.length = 0
    const r = relayer(() => 41)
    const signed: number[] = []
    const send = (stops = false) =>
      r.send({ to: TO, value: 1n }, undefined, undefined, (_, n) => {
        signed.push(n)
        if (stops) throw new Error('not now')
      })
    await send()
    const [stopped, next] = await Promise.allSettled([send(true), send()])
    expect([stopped, next.status]).toEqual([{ status: 'rejected', reason: new Error('not now') }, 'fulfilled'])
    expect(signed).toEqual([41, 42, 42])
    expect([nonces, calls.filter((m) => m === 'eth_sendRawTransaction').length]).toEqual([[41, 42], 2])
  })

  test('after two minutes the count alone decides, so a dropped transaction leaves no gap for good', async () => {
    nonces.length = 0
    const r = relayer(() => 41)
    await r.send({ to: TO, value: 1n })
    ;(r as unknown as { lastSent: { nonce: number; at: number } }).lastSent.at -= 121_000
    await r.send({ to: TO, value: 1n })
    expect(nonces).toEqual([41, 41])
  })
})

describe('onSending gets an upper bound on what the transaction costs (otto/mamoru#140, Sol review round 5 of #65)', () => {
  test('execution at the signed maxFeePerGas plus twice the L1 data fee of its bytes', async () => {
    // 21,000 estimated, signed with the 30% margin: 27,300.
    let bound = 0n
    await relayer(() => 1, undefined, async () => 5_000n).send({ to: TO, value: 1n }, undefined, (b) => void (bound = b))
    expect(bound).toBe(27_300n * 6_000_000n + 10_000n)
  })

  test('an oracle that cannot answer is bounded by the fixed fallback', async () => {
    let bound = 0n
    await relayer(() => 2, undefined, async () => {
      throw new Error('HTTP request failed. Status: 429')
    }).send({ to: TO, value: 1n }, undefined, (b) => void (bound = b))
    expect(bound).toBe(27_300n * 6_000_000n + 2n * 100_000_000_000_000n)
  })
})
