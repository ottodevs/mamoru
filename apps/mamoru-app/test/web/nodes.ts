import { decodeFunctionData, encodeAbiParameters, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { safeAbi } from '@mamoru/registry'

/** What a public node answers the browser about a Safe before the file signs (src/web/lib/recovery-nodes.ts): `module` is on, `guardian` is its guardian there, and its next request has `nonce`. Null: it is another call. */
export function nodeSays(body: { id?: number; method?: string; params?: unknown[] }, has: { module: Address; guardian: Address; nonce: bigint }): Response | null {
  const { to, data } = (body.params?.[0] ?? {}) as { to?: Address; data?: Hex }
  if (body.method !== 'eth_call' || !to || !data) return null
  const say = (v: boolean | bigint) => Response.json({ jsonrpc: '2.0', id: body.id, result: encodeAbiParameters([{ type: 'uint256' }], [BigInt(v)]) })
  const same = (a: unknown, b: Address) => String(a).toLowerCase() === b.toLowerCase()
  try {
    if (!same(to, has.module)) {
      const { functionName, args } = decodeFunctionData({ abi: safeAbi, data })
      return functionName === 'isModuleEnabled' ? say(same(args[0], has.module)) : null
    }
    const { functionName, args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data })
    return functionName === 'nonce' ? say(has.nonce) : functionName === 'isGuardian' ? say(same(args[1], has.guardian)) : null
  } catch {
    return null
  }
}
