import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, multicall3Abi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { recoveryModules, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { address, registryFor, safeAbi } from '@mamoru/registry'

type Has = { chainId: 8453 | 1 | 143; module: Address; guardian: Address; nonce: bigint }
const same = (a: unknown, b: Address) => String(a).toLowerCase() === b.toLowerCase()

/**
 * What a public node of a network answers the browser about a Safe before the file signs (src/web/lib/recovery-nodes.ts): `module` is on, `guardian`
 * is its only guardian there and is enough alone, and its next request has `nonce`. Only when it is asked in one call, which is of one block. Null: it is another call.
 */
export function nodeSays(body: { id?: number; method?: string; params?: unknown[] }, has: Has): Response | null {
  const { to, data } = (body.params?.[0] ?? {}) as { to?: Address; data?: Hex }
  if (body.method !== 'eth_call' || !to || !data || !same(to, address('Multicall3', registryFor(has.chainId)!))) return null
  const [calls] = decodeFunctionData({ abi: multicall3Abi, data }).args as unknown as [{ target: Address; callData: Hex }[]]
  const all = calls.map((c) => read(c.target, c.callData, has))
  if (all.includes(null)) return null
  const result = all.map((returnData) => ({ success: true, returnData: returnData! }))
  return Response.json({ jsonrpc: '2.0', id: body.id, result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) })
}

/** One read of it. Another recovery module of that network has nobody. Null: it is another read. */
export function read(to: Address, data: Hex, has: Has): Hex | null {
  const say = (v: boolean | bigint) => encodeAbiParameters([{ type: 'uint256' }], [BigInt(v)])
  try {
    if (!recoveryModules(registryFor(has.chainId)!).some((m) => same(to, m.address))) {
      const { functionName, args } = decodeFunctionData({ abi: safeAbi, data })
      return functionName === 'isModuleEnabled' ? say(same(args[0], has.module)) : null
    }
    const { functionName, args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data })
    const its = same(to, has.module)
    if (functionName === 'getGuardians') return encodeAbiParameters([{ type: 'address[]' }], [its ? [has.guardian] : []])
    return functionName === 'nonce' ? say(its ? has.nonce : 0n) : functionName === 'threshold' ? say(its ? 1n : 0n) : functionName === 'isGuardian' ? say(its && same(args[1], has.guardian)) : null
  } catch {
    return null
  }
}
