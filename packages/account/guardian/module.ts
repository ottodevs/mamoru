// otto/mamoru#512: Candide's SocialRecoveryModule address and where it was read. A leaf module (registry and domain
// only): recovery/ imports it for the setup derivation without importing guardian/index.ts, which would close the cycle
// guardian -> backup-owner -> passkey-owner -> live -> recovery -> guardian.
import type { Address, Hex } from '@mamoru/domain'
import { baseRegistry, type Registry } from '@mamoru/registry'

/** Candide SocialRecoveryModule 0.0.1, 7 days: one address, one runtime code on every chain below. */
export const RECOVERY_MODULE: Address = '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2'
/** keccak256 of its runtime code, read on Base, Monad and Ethereum (3 Dec 2026); the fork tests check it again. */
export const RECOVERY_MODULE_CODEHASH: Hex = '0xd1d497d06956a300c318dd3df28e7cbaf64dc509bf9e8674753c4f69fd50746a'
/** Chains where that code was read at that address. Base and Monad at their registries' pinned blocks too. */
export const RECOVERY_MODULE_CHAINS: readonly number[] = [8453, 143, 1]

/**
 * The module for a registry's chain. Kept here rather than in the registry until the Monad scenario prestate is pinned
 * again with it (the registry test requires every Monad entry in that prestate). Refuses a chain where it was not read.
 */
export function recoveryModule(registry: Registry = baseRegistry): Address {
  if (!RECOVERY_MODULE_CHAINS.includes(registry.chainId)) throw new Error(`SocialRecoveryModule was not read on chain ${registry.chainId}`)
  return RECOVERY_MODULE
}

