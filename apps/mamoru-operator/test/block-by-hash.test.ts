// otto/mamoru#613: what a recovery settles is read in the state of one block, named by its hash and only while it is on the
// chain. The other tests answer those reads with a stand-in; here the installed viem says what goes to the node.
import { describe, expect, test } from 'bun:test'
import { createPublicClient, custom, encodeAbiParameters, encodeFunctionData, parseAbi, type Hex } from 'viem'

const SAFE = '0x5A7E000000000000000000000000000000000001'
const abi = parseAbi(['function getOwners() view returns (address[])'])
const blockHash: Hex = `0x${'ab'.repeat(32)}`
const block = { blockHash, requireCanonical: true }

describe('reads by the hash of a block', () => {
  const asked: { method: string; params: unknown[] }[] = []
  const client = createPublicClient({
    transport: custom({
      request: async ({ method, params }) => {
        asked.push({ method, params })
        return method === 'eth_call' ? encodeAbiParameters([{ type: 'address[]' }], [[SAFE]]) : '0x2a'
      },
    }),
  })
  const sent = async (read: () => Promise<unknown>) => {
    asked.length = 0
    return [await read(), asked.map((a) => [a.method, a.params.at(-1)])]
  }

  test('the count, the code and a call each name the block and ask for it on the chain: never by number, nor the latest', async () => {
    expect(await sent(() => client.getTransactionCount({ address: SAFE, ...block }))).toEqual([42, [['eth_getTransactionCount', block]]])
    expect(await sent(() => client.getCode({ address: SAFE, ...block }))).toEqual(['0x2a', [['eth_getCode', block]]])
    expect(await sent(() => client.readContract({ address: SAFE, abi, functionName: 'getOwners', ...block }))).toEqual([[SAFE], [['eth_call', block]]])
    expect(asked[0]!.params[0]).toMatchObject({ to: SAFE, data: encodeFunctionData({ abi, functionName: 'getOwners' }) })
  })
})
