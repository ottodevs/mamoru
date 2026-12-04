import { getAddress, hexToBigInt, isAddressEqual, keccak256, stringToBytes, zeroAddress } from 'viem'
import type { Address, Hex0x } from '@mamoru/domain'
import { baseRegistry, address } from '@mamoru/registry'
import { webAuthnSigner, type WebAuthnSigner } from '@mamoru/account/safe'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { SENTINEL } from '@mamoru/account/backup-owner'

export const ACCOUNT_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * otto/mamoru#458: a key the operator routes accept. A Base account is a bare UUID; its Safe on another chain is
 * `<uuid>@<chainId>` (`remoteAccountKey`), the key its D1 row and that chain's operator both use. Ownership is still
 * the row's, read after this check.
 */
export const SLEEVE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(@[1-9][0-9]{0,9})?$/

/** Deterministic saltNonce of an account: keccak256 of its key, as uint256. */
export function saltNonceOf(accountKey: string): bigint {
  return hexToBigInt(keccak256(stringToBytes(`mamoru:account:${accountKey}`)))
}

/** The passkey owner: SafeWebAuthnSharedSigner configured with x, y and the pinned verifiers inside Safe.setup. */
export function passkeySigner(x: Hex0x, y: Hex0x): WebAuthnSigner {
  return webAuthnSigner(hexToBigInt(x), hexToBigInt(y))
}

/**
 * The owners a new account's Safe is created with, in this order (the order getOwners returns, which V4's ownersHash
 * and every Safe of the account on another chain copy): the passkey signer, then the backup when there is one
 * (otto/mamoru#495). Threshold 1 either way, so either owner signs alone and nothing can block a withdrawal.
 */
export function accountOwners(backup?: Address): Address[] {
  const signer = address('SafeWebAuthnSharedSigner', baseRegistry)
  if (!backup) return [signer]
  const b = getAddress(backup)
  if (isAddressEqual(b, signer) || isAddressEqual(b, zeroAddress) || isAddressEqual(b, SENTINEL)) throw new Error('the backup cannot be the passkey signer, zero or the sentinel')
  return [signer, b]
}

/**
 * Counterfactual Safe on Base whose address commits to the passkey and, with a backup, to the backup as second owner;
 * with a guardian (otto/mamoru#512: the recovery file), to that guardian of the 7-day recovery module set in the setup.
 * Nothing is signed or sent. Every other derivation (operator context, recovery kit, a remote or sibling Safe) reads
 * the stored owners_json, so the backup is in all of them.
 */
export function counterfactualAccount(accountKey: string, passkey: { x: Hex0x; y: Hex0x }, backup?: Address, guardian?: Address) {
  if (backup && guardian) throw new Error('one second method: a backup owner or a guardian')
  const owners = accountOwners(backup)
  const saltNonce = saltNonceOf(accountKey)
  const webauthn = passkeySigner(passkey.x, passkey.y)
  const g = guardian ? getAddress(guardian) : undefined
  return { owners, saltNonce, webauthn, ...(g ? { guardian: g } : {}), address: counterfactualAddress(accountSetup(owners, saltNonce, webauthn, baseRegistry, [], g)) }
}
