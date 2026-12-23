// otto/mamoru#496: the browser side of a second passkey as owner (SafeWebAuthnSignerProxy). Its address, the signature
// bytes and the checks are in @mamoru/account/passkey-owner; this file supplies the passkey prompts. No UI here: the
// screen waits for an agreed mockup; /dev/second-passkey is the bench.
import type { Hex0x } from '@mamoru/domain'
import { backupOwnerChallenge, type BackupDeps, type BackupProof } from '@mamoru/account/backup-owner'
import { encodeWebAuthnSignature } from '@mamoru/account/live'
import { browserPasskeyOwnerSignature, browserWebAuthnParts, passkeyOwner, passkeyProofChallenge, type PasskeyOwner } from '@mamoru/account/passkey-owner'
import { isPasskeyCancel, signOwnerTx } from './passkey-sign.ts'
import type { Challenge } from './backup-owner.ts'

/** A second passkey as the browser created it: its credential id and the owner it becomes on every chain. */
export type SecondPasskey = { credentialId: string; x: Hex0x; y: Hex0x; owner: PasskeyOwner }

export function secondPasskey(credentialId: string, x: Hex0x, y: Hex0x): SecondPasskey {
  return { credentialId, x, y, owner: passkeyOwner(BigInt(x), BigInt(y)) }
}

/** One assertion by this credential over `hash` (the WebAuthn challenge is the hash's bytes). */
async function assertOver(credentialId: string, hash: Hex0x, label: string) {
  return signOwnerTx({ safe: '0x0000000000000000000000000000000000000000', chainId: 0, safeTxHash: hash, summary: [], expiresAt: new Date(Date.now() + 60_000).toISOString(), prepareId: label }, [credentialId])
}

/**
 * The second passkey proves it is held here: it signs the account's backup challenge (#493 text naming the account and
 * the proxy address) as the EIP-191 hash of that text. The proof carries the key, so whoever checks it recomputes the
 * proxy address from the key instead of taking ours.
 */
export async function secondPasskeyProof(p: SecondPasskey, c: Challenge): Promise<BackupProof> {
  const message = backupOwnerChallenge({ account: c.account, backup: p.owner.address, nonce: c.nonce, issuedAt: c.issuedAt })
  const hash = passkeyProofChallenge(message)
  const sig = await assertOver(p.credentialId, hash, 'backup-proof')
  return { kind: 'passkey', address: p.owner.address, message, signature: encodeWebAuthnSignature(browserWebAuthnParts(sig, hash)), passkey: { x: p.x, y: p.y } }
}

/** The second passkey's Safe signature over any owner hash (a SafeTx hash or a SafeOp hash of an owner userOp). */
export async function signWithSecondPasskey(p: SecondPasskey, hash: Hex0x): Promise<Hex0x> {
  const sig = await assertOver(p.credentialId, hash, 'second-passkey')
  return browserPasskeyOwnerSignature(sig, hash, p.owner)
}

/** The #493 plan's signer, when the second passkey signs (for instance, adding a third method once the first is gone). */
export function secondPasskeySign(p: SecondPasskey): Pick<BackupDeps, 'sign' | 'isCancel'> {
  return {
    // The proxy is the same address on every chain: one prompt per chain, over that chain's safeTxHash.
    sign: (step) => signWithSecondPasskey(p, step.safeTxHash),
    isCancel: isPasskeyCancel,
  }
}
