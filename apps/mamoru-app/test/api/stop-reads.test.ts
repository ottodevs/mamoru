import { describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, type Hex } from 'viem'
import { address, baseRegistry, mamoruActionPolicyV2Abi, type Registry } from '@mamoru/registry'
import { smartSessionV4Abi } from '@mamoru/account/one-auth'
import { withPinnedV5 } from '../../../../packages/account/remote/fixture.ts'
import { readMoveChain } from '../../src/api/accounts/stop-reads.ts'

const SAFE = '0x5a7e000000000000000000000000000000000410' as const
const V3 = address('MamoruActionPolicyV3', baseRegistry).toLowerCase()

/** A provider where each policy contract answers its own pause and generation. */
function read(registry: Registry, by: Record<string, { paused?: boolean; generation?: bigint }>) {
  const asked: string[] = []
  const fetcher = async (_url: string, init: RequestInit) => {
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ to: string; data: Hex }] }
    const { to, data } = params[0]
    const answer = (): Hex => {
      if (to.toLowerCase() === SAFE) return `0x${'3'.padStart(64, '0')}`
      if (to.toLowerCase() === address('SmartSession', registry).toLowerCase()) return encodeFunctionResult({ abi: smartSessionV4Abi, functionName: 'getPermissionIDs', result: [] })
      const { functionName } = decodeFunctionData({ abi: mamoruActionPolicyV2Abi, data })
      asked.push(`${functionName}@${to.toLowerCase()}`)
      const c = by[to.toLowerCase()]
      if (!c) throw new Error('no contract there')
      return functionName === 'generationOf' ? encodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName, result: c.generation ?? 0n }) : encodeFunctionResult({ abi: mamoruActionPolicyV2Abi, functionName: 'isPaused', result: !!c.paused })
    }
    return Response.json({ jsonrpc: '2.0', id, result: answer() })
  }
  return { asked, chain: readMoveChain(fetcher as never, ['https://rpc.invalid'], registry, SAFE) }
}

describe('the pause a new approval ends, from the contract the Safe runs on (otto/mamoru#410)', () => {
  const pinned = withPinnedV5(baseRegistry)
  const V5 = address('MamoruActionPolicyV5', pinned).toLowerCase()

  test('while V5 is not deployed only V3 is read, as before', async () => {
    const r = read(baseRegistry, { [V3]: { paused: true } })
    expect(await r.chain).toEqual({ enabled: [], paused: true, nonce: '3' })
    expect(r.asked).toEqual([`isPaused@${V3}`])
  })

  test('a Safe that has enabled V5 runs on it; one that has not runs on V3, whatever an operator says', async () => {
    expect((await read(pinned, { [V3]: { paused: false }, [V5]: { paused: true, generation: 4n } }).chain)!.paused).toBe(true)
    expect((await read(pinned, { [V3]: { paused: true }, [V5]: { paused: false, generation: 4n } }).chain)!.paused).toBe(false)
    expect((await read(pinned, { [V3]: { paused: true }, [V5]: {} }).chain)!.paused).toBe(true)
  })

  test('a contract that does not answer is no reading at all', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    expect(await read(pinned, { [V3]: { paused: false } }).chain).toBeNull()
    log.mockRestore()
  })
})
