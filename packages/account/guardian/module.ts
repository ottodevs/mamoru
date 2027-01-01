// otto/mamoru#512: Candide's SocialRecoveryModule: its deployments, and which one an account has. A leaf module (registry
// and domain only): recovery/ imports it for the setup derivation without importing guardian/index.ts, which would close the
// cycle guardian -> backup-owner -> passkey-owner -> live -> recovery -> guardian.
//
// otto/mamoru#615: the contract fixes the wait of a recovery in its code (an immutable, with no getter), so each wait is a
// deployment of its own. The registry lists them per chain (`recoveryModules`): the wait of an account is that of the one its
// Safe has on, never a constant, and `setUp` says which one a new set-up uses.
import { getAddress, isAddressEqual, keccak256, size, slice } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { baseRegistry, type RecoveryModulePin, type Registry } from '@mamoru/registry'

/**
 * The deployment every account set up before otto/mamoru#615 has. The address of an account created with a recovery file
 * commits to it (`accountSetup`, `v4CreateSetup`), so it stays the module of that derivation whatever new set-ups use.
 */
export const RECOVERY_MODULE: Address = '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2'

/** The deployments known on this chain. Refuses a chain where none was read. */
export function recoveryModules(registry: Registry = baseRegistry): readonly RecoveryModulePin[] {
  if (!registry.recoveryModules.length) throw new Error(`SocialRecoveryModule was not read on chain ${registry.chainId}`)
  return registry.recoveryModules
}

/** The one a new set-up on this chain turns on. */
export function recoveryModule(registry: Registry = baseRegistry): Address {
  return recoveryModules(registry).find((m) => m.setUp)!.address
}

/** The deployment at `module` on this chain; null when it is not one of them. */
export function recoveryModulePin(module: Address, registry: Registry = baseRegistry): RecoveryModulePin | null {
  return registry.recoveryModules.find((m) => isAddressEqual(m.address, module)) ?? null
}

/**
 * Where the wait is in the module's runtime code: the 32 bytes of its one immutable. The deployments' codes are the same but
 * for this word (read on Base and Ethereum, 29 Dec 2026).
 */
export const RECOVERY_WAIT_OFFSET = 11_180

/** The chain did answer, and what is at the module's address is not what the registry pins. */
export class RecoveryModuleCodeError extends Error {}

/**
 * The wait of a recovery on `module`, in seconds, from its code on this chain: it must be the pinned code, and the word in it
 * must say what the registry says (`RecoveryModuleCodeError` otherwise). Throws too when the chain does not answer. The code never
 * changes, so a caller may keep the answer.
 */
export async function readRecoveryWait(client: { getCode(args: { address: Address }): Promise<Hex | undefined> }, module: Address, registry: Registry = baseRegistry): Promise<number> {
  const pin = recoveryModulePin(module, registry)
  if (!pin) throw new Error(`${getAddress(module)} is not a recovery module of chain ${registry.chainId}`)
  const code = await client.getCode({ address: pin.address })
  if (!code || code === '0x') throw new RecoveryModuleCodeError(`the recovery module ${pin.address} has no code on chain ${registry.chainId}`)
  if (keccak256(code) !== pin.codeHash) throw new RecoveryModuleCodeError(`the recovery module ${pin.address} is not the pinned code on chain ${registry.chainId}`)
  const wait = size(code) >= RECOVERY_WAIT_OFFSET + 32 ? BigInt(slice(code, RECOVERY_WAIT_OFFSET, RECOVERY_WAIT_OFFSET + 32)) : 0n
  if (wait !== BigInt(pin.waitSeconds)) throw new RecoveryModuleCodeError(`the recovery module ${pin.address} waits ${wait} s, not the ${pin.waitSeconds} s of the registry`)
  return pin.waitSeconds
}

/** `readRecoveryWait` that keeps each answer: one read per module for as long as the caller lives. A failure is not kept. */
export function recoveryWaits(client: { getCode(args: { address: Address }): Promise<Hex | undefined> }, registry: Registry = baseRegistry): (module: Address) => Promise<number> {
  const known = new Map<Address, number>()
  return async (module) => {
    const at = getAddress(module)
    const wait = known.get(at) ?? (await readRecoveryWait(client, at, registry))
    known.set(at, wait)
    return wait
  }
}

/** The wait of new set-ups on this chain, as the registry has it. */
export function setUpWaitSeconds(registry: Registry = baseRegistry): number {
  return recoveryModules(registry).find((m) => m.setUp)!.waitSeconds
}

/** The longest wait of a recovery on this chain, whichever module Mamoru sets up: an owner can turn on another one of them outside it. */
export function longestWaitSeconds(registry: Registry = baseRegistry): number {
  return Math.max(...recoveryModules(registry).map((m) => m.waitSeconds))
}

/**
 * The deployment a set-up takes a Safe with `module` on to: the one of new set-ups when its wait is longer, else null, and the
 * account keeps the one it has. Nobody gets less time to cancel than they have because Mamoru sets up another one now.
 */
export function longerModule(module: Address, registry: Registry = baseRegistry): Address | null {
  const has = recoveryModulePin(module, registry)
  return has && setUpWaitSeconds(registry) > has.waitSeconds ? recoveryModule(registry) : null
}

/** A wait in words, for the texts a person reads or signs, and exactly: "7 days", "36 hours", "90 minutes". */
export function waitText(seconds: number): string {
  const [n, unit] = ([[86_400, 'day'], [3_600, 'hour'], [60, 'minute'], [1, 'second']] as const).filter(([s]) => seconds % s === 0).map(([s, u]) => [seconds / s, u] as const)[0]!
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}
