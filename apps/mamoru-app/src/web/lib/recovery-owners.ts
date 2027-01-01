// otto/mamoru#613 (RC-37): the signers that one Safe recovered alone will have, as the page shows them. The passkey that this device made in the
// recovery is told by its address, worked out here from its key: never by what a server says of it.
import { isAddressEqual } from 'viem'
import type { Address } from '@mamoru/domain'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import type { NewPasskey } from './guardian-recovery.ts'

/** `mine`: it is the signer of that passkey. One that this device does not know stays an address. */
export function knownOwners(owners: readonly Address[], passkey: NewPasskey | null): { address: Address; mine: boolean }[] {
  let mine: Address | null = null
  try {
    mine = passkey && recoveryPasskeyOwner(BigInt(passkey.x), BigInt(passkey.y)).address
  } catch {
    // What was kept is not a passkey: none of them is known by it.
  }
  return owners.map((address) => ({ address, mine: !!mine && isAddressEqual(address, mine) }))
}
