// otto/mamoru#493: the browser side of adding a backup owner. The plan, the reads and the run are in
// @mamoru/account/backup-owner; this file supplies what only a browser has: the passkey prompt, the recovery file opened
// with its password, and the owner's own wallet. No UI here: the screen waits for an agreed mockup.
import { getAddress, type EIP1193Provider } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { registryFor } from '@mamoru/registry'
import { backupOwnerChallenge, type BackupDeps, type BackupProof } from '@mamoru/account/backup-owner'
import { browserOwnerSignature } from '@mamoru/account/live'
import { parseKeystore, proveRecoveryFile, type Progress } from './recovery-file.ts'
import { isPasskeyCancel, signOwnerTx } from './passkey-sign.ts'

export type Challenge = { account: Address; nonce: string; issuedAt: string }

/**
 * One passkey prompt per chain: the WebAuthn challenge is that chain's safeTxHash, and the assertion becomes the Safe
 * contract signature of SafeWebAuthnSharedSigner (the same bytes the operator builds from a browser assertion).
 */
export function passkeySign(credentialId: string | undefined): Pick<BackupDeps, 'sign' | 'isCancel'> {
  return {
    sign: async (step) => {
      const sig = await signOwnerTx(
        { safe: step.target.safe, chainId: step.target.chainId, safeTxHash: step.safeTxHash, summary: [], expiresAt: new Date(Date.now() + 60_000).toISOString(), prepareId: `backup-${step.target.chainId}` },
        credentialId ? [credentialId] : [],
      )
      return browserOwnerSignature(sig, step.safeTxHash, registryFor(step.target.chainId)) as Hex
    },
    isCancel: isPasskeyCancel,
  }
}

/** The recovery file signs the account's challenge: opened with the password typed again, the key wiped after (#492). */
export async function recoveryFileProof(file: unknown, password: string, c: Challenge, opts: Progress = {}): Promise<BackupProof> {
  const ks = parseKeystore(file)
  if (!ks.address) throw new Error('This file does not name its address.')
  const backup = getAddress(`0x${ks.address.replace(/^0x/i, '')}`)
  const message = backupOwnerChallenge({ account: c.account, backup, nonce: c.nonce, issuedAt: c.issuedAt })
  const p = await proveRecoveryFile(file, password, backup, message, opts)
  return { kind: 'recovery-file', address: p.address, message: p.message, signature: p.signature }
}

/** The owner's own wallet signs the account's challenge (personal_sign): the address it signs with is the backup. */
export async function walletProof(provider: EIP1193Provider, c: Challenge): Promise<BackupProof> {
  const [first] = await provider.request({ method: 'eth_requestAccounts' })
  if (!first) throw new Error('The wallet shared no address.')
  const backup = getAddress(first)
  const message = backupOwnerChallenge({ account: c.account, backup, nonce: c.nonce, issuedAt: c.issuedAt })
  const signature = await provider.request({ method: 'personal_sign', params: [`0x${Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, '0')).join('')}`, backup] })
  return { kind: 'wallet', address: backup, message, signature: signature as Hex }
}
