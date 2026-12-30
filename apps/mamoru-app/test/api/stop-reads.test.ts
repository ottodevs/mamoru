import { describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, type Hex } from 'viem'
import { address, baseRegistry, mamoruActionPolicyV2Abi, type Registry } from '@mamoru/registry'
import { smartSessionV4Abi } from '@mamoru/account/one-auth'
import { withPinnedV5 } from '../../../../packages/account/remote/fixture.ts'
import { readMoveChain } from '../../src/api/accounts/stop-reads.ts'

const SAFE = '0x5a7e000000000000000000000000000000000410' as const
const V3 = address('MamoruActionPolicyV3', baseRegistry).toLowerCase()

type Contract = { paused?: boolean; generation?: bigint }
/** A provider: SmartSession lists `sessions`, each bound to the policy at its address, and each policy answers its own pause. */
function read(registry: Registry, by: Record<string, Contract>, sessions: string[] = [], refuse: string[] = []) {
  const asked: string[] = []
  const word = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`
  const fetcher = async (_url: string, init: RequestInit) => {
    const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ to: string; data: Hex }] }
    const { to, data } = params[0]
    const answer = (): Hex => {
      if (to.toLowerCase() === SAFE) return word(3)
      if (to.toLowerCase() === address('SmartSession', registry).toLowerCase()) {
        const { functionName, args } = decodeFunctionData({ abi: smartSessionV4Abi, data })
        if (refuse.includes(functionName)) throw new Error('no answer')
        if (functionName === 'getPermissionIDs') return encodeFunctionResult({ abi: smartSessionV4Abi, functionName, result: sessions.map((_, i) => word(i + 1)) })
        expect(String(args![0]).toLowerCase()).toBe(SAFE)
        const at = Number(args![1])
        if (functionName === 'getEnabledActions') return encodeFunctionResult({ abi: smartSessionV4Abi, functionName, result: [word(at + 100), word(at + 200)] })
        if (functionName !== 'getActionPolicies') throw new Error(functionName)
        expect(Number(args![2])).toBe(at + 100)
        return encodeFunctionResult({ abi: smartSessionV4Abi, functionName, result: [sessions[at - 1] as Hex] })
      }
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
  const OTHER = '0x5a7e000000000000000000000000000000000411'

  test('while V5 is not deployed only V3 is read, as before', async () => {
    const r = read(baseRegistry, { [V3]: { paused: true } }, [V3, V3])
    expect((await r.chain)!).toMatchObject({ paused: true, nonce: '3' })
    expect(r.asked).toEqual([`isPaused@${V3}`])
  })

  // The generation of a policy stays where it was when the account leaves it: it says where the account has been, not where it is.
  test('V3 to V5 and back to V3: each time the pause of the one whose sessions are enabled, whatever the other holds', async () => {
    const steps: [runs: string, by: Record<string, Contract>][] = [
      [V3, { [V3]: { generation: 3n }, [V5]: {} }],
      [V5, { [V3]: { generation: 3n }, [V5]: { generation: 4n } }],
      [V3, { [V3]: { generation: 5n }, [V5]: { generation: 4n } }],
    ]
    for (const [runs, by] of steps) {
      const other = runs === V3 ? V5 : V3
      for (const [here, there] of [[true, false], [false, true]] as const) {
        const r = read(pinned, { [runs]: { ...by[runs], paused: here }, [other]: { ...by[other], paused: there } }, [runs, runs])
        expect((await r.chain)!.paused).toBe(here)
        expect(r.asked).toEqual([`isPaused@${runs}`])
      }
    }
  })

  test('sessions of both: a pause on either counts; of neither, or none: V3', async () => {
    const both = async (v3: boolean, v5: boolean) => (await read(pinned, { [V3]: { paused: v3 }, [V5]: { paused: v5 } }, [V3, V5]).chain)!.paused
    expect([await both(true, false), await both(false, true), await both(false, false)]).toEqual([true, true, false])
    for (const sessions of [[], [OTHER]]) expect((await read(pinned, { [V3]: { paused: true }, [V5]: { paused: false } }, sessions).chain)!.paused).toBe(true)
  })

  test('what does not answer is no reading at all', async () => {
    const log = spyOn(console, 'error').mockImplementation(() => {})
    expect(await read(pinned, { [V3]: { paused: false } }, [V5]).chain).toBeNull()
    for (const f of ['getEnabledActions', 'getActionPolicies']) expect(await read(pinned, { [V3]: {}, [V5]: {} }, [V3], [f]).chain).toBeNull()
    log.mockRestore()
  })
})
