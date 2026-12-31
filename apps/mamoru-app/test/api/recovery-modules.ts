import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, isAddressEqual, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { SIGNER_FACTORY, SIGNER_SINGLETON } from '@mamoru/account/passkey-owner'
import { safeAbi } from '@mamoru/registry'

const multicallAbi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])

/** What one recovery module holds for a Safe. `on` absent: it is on. `threshold` absent: 1 with guardians, 0 without. */
export type OnModule = { guardians?: Address[]; on?: boolean; threshold?: bigint; waits?: boolean; /** Of the module's own requests; absent: 0. */ nonce?: bigint; /** Its calls fail, with the same data. */ fails?: true }
/** By module address, in lower case. One that is not named is off and holds nothing. */
export type OnModules = Record<string, OnModule>

/** A provider's answer to readOwnersTwice (src/api/accounts/safe-owners.ts) on Base at block 100, with no passkey signers there. Null: it is another call. */
export function ownersAnswer(data: Hex, owners: readonly Address[]): Hex | null {
  try {
    const calls = decodeFunctionData({ abi: multicallAbi, data }).args[0]
    if (decodeFunctionData({ abi: safeAbi, data: calls[2]!.callData }).functionName !== 'getOwners') return null
    const word = (v: number): Hex => encodeAbiParameters([{ type: 'uint256' }], [BigInt(v)])
    const said: Hex[] = [word(8453), word(100), encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: [...owners] }), '0x']
    return encodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', result: said.map((returnData) => ({ success: true, returnData })) })
  } catch {
    return null
  }
}

/** A provider's answer to readGuardiansTwice (src/api/accounts/safe-owners.ts) on `chainId` (Base) at block 100, with the Safe at `nonce`. `none`: no code at the Safe. Null: it is another call. `set`: of readWaysInTwice too, with these owners, and with no passkey signers there unless it has the `factory`. */
export function modulesAnswer(data: Hex, holds: OnModules | 'none', chainId = 8453, nonce = 0n, set?: { owners: readonly Address[]; threshold: number; factory?: true }): Hex | null {
  let calls: readonly { target: Address; callData: Hex }[]
  try {
    calls = decodeFunctionData({ abi: multicallAbi, data }).args[0]
  } catch {
    return null
  }
  const word = (v: bigint | number): Hex => encodeAbiParameters([{ type: 'uint256' }], [BigInt(v)])
  const held = (a: Address): OnModule => (holds === 'none' ? {} : (holds[a.toLowerCase()] ?? { on: false }))
  const answer = ({ target, callData }: (typeof calls)[number]): Hex => {
    try {
      const { functionName, args } = decodeFunctionData({ abi: safeAbi, data: callData })
      if (functionName === 'isModuleEnabled') return holds === 'none' ? '0x' : word((held(args[0]).on ?? true) ? 1 : 0)
      if (functionName === 'nonce') return holds === 'none' ? '0x' : word(nonce)
      if (set && functionName === 'getThreshold') return word(set.threshold)
      if (set && functionName === 'getOwners') return encodeFunctionResult({ abi: safeAbi, functionName, result: [...set.owners] })
    } catch {
      // A call of the module's.
    }
    if (set && isAddressEqual(target, SIGNER_FACTORY)) return set.factory ? encodeAbiParameters([{ type: 'address' }], [SIGNER_SINGLETON]) : '0x'
    const m = held(target)
    const { functionName } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: callData })
    if (functionName === 'getGuardians') return encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName, result: m.guardians ?? [] })
    if (functionName === 'threshold') return encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName, result: m.threshold ?? (m.guardians?.length ? 1n : 0n) })
    if (functionName === 'nonce') return word(m.nonce ?? 0n)
    if (functionName === 'getRecoveryRequest') return encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName, result: { guardiansApprovalCount: m.waits ? 1n : 0n, newThreshold: m.waits ? 1n : 0n, executeAfter: m.waits ? 9n : 0n, newOwners: m.waits ? [target] : [] } as never })
    throw new Error(functionName)
  }
  // First the chain id and the block, as every one of these reads asks.
  const result = calls.map((c, i) => ({ success: i < 2 || !held(c.target).fails, returnData: i < 2 ? word(i ? 100 : chainId) : answer(c) }))
  return encodeFunctionResult({ abi: multicallAbi, functionName: 'aggregate3', result })
}
