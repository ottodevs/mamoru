// otto/mamoru#512: the browser side of the recovery file as guardian on an existing account (setup and the passkey's
// cancel), over the Worker's /api/accounts/<key>/guardian routes. The plan, the checks and the reads are in
// @mamoru/account/guardian; this file adds the passkey prompt and the recovery file's proof. No UI here: the screen waits
// for an agreed mockup (the dev bench is lab/guardian-dev.tsx).
import type { Address, Hex, OwnerSignature } from '@mamoru/domain'
import { getAddress, isAddress } from 'viem'
import { safeTxHashOf, type BackupProof } from '@mamoru/account/backup-owner'
import { guardianSetupMismatch, isCancelRecoveryOnly, preparedModule, type GuardianChange, type GuardianStatusJson } from '@mamoru/account/guardian'
import { registryFor } from '@mamoru/registry'
import { recoveryFileProof, type Challenge } from './backup-owner.ts'
import { askedFor, passkeyHint, signOwnerTx } from './passkey-sign.ts'
import { parseKeystore, type Progress } from './recovery-file.ts'

/** What the Worker answers a guardian or cancel prepare with (the operator's GuardianToSign). */
export type GuardianToSign = {
  prepareId: string
  action: 'setup' | 'cancel' | 'remove'
  safe: Address
  chainId: number
  safeTxHash: Hex
  tx: { to: Address; value: '0'; data: Hex; operation: 0 | 1; nonce: string }
  guardian?: Address
  /** otto/mamoru#615, setup: every guardian it adds, the module they go on with its wait in seconds, and the module the account leaves. */
  guardians?: Address[]
  enables?: boolean
  from?: GuardianChange['from']
  module?: Address
  waitSeconds?: number
  /** otto/mamoru#594, remove only. */
  prev?: Address
  remaining?: string
  expiresAt: string
  /** otto/mamoru#613: the credentials that can approve this (OwnerTxToSign.credentialIds). */
  credentialIds?: string[]
}

/**
 * Checked again in the browser before the passkey is asked: exactly the guardian setup for this file, or exactly the
 * cancel, on this Safe, with the hash the passkey is about to sign. `has`: the guardians the account has, which a setup that
 * changes its module may take along. Throws otherwise.
 */
export function checkPrepared(p: GuardianToSign, safe: Address, guardian?: Address, has: readonly Address[] = []): void {
  const tx = { to: p.tx.to, value: 0n, data: p.tx.data, operation: p.tx.operation, nonce: BigInt(p.tx.nonce) }
  // Base only: the same Safe address on another chain is another Safe, and these routes serve the Base home.
  if (p.chainId !== 8453) throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  const registry = registryFor(p.chainId)
  const module = preparedModule(p.module, registry)
  const only = !!module && (p.action === 'setup' ? !!guardian && !guardianSetupMismatch(tx, safe, p, { want: [guardian], has }, registry) : isCancelRecoveryOnly(tx, module))
  if (!only || p.safe.toLowerCase() !== safe.toLowerCase() || safeTxHashOf(safe, p.chainId, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) {
    throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  }
}

/** The passkey's assertion over a checked prepare. */
export function passkeyApprove(p: GuardianToSign, credentialId: string | undefined): Promise<OwnerSignature> {
  return signOwnerTx({ safe: p.safe, chainId: p.chainId, safeTxHash: p.safeTxHash, credentialIds: p.credentialIds, summary: [], expiresAt: p.expiresAt, prepareId: p.prepareId }, askedFor(p, credentialId))
}

async function call<T>(method: 'GET' | 'POST', accountKey: string, path: string, body?: unknown): Promise<T> {
  const url = `/api/accounts/${encodeURIComponent(accountKey)}/guardian${path}`
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...passkeyHint(url) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const json = (await res.json().catch(() => null)) as (T & { message?: string; error?: string }) | null
  if (!res.ok || !json) throw new Error(json?.message ?? json?.error ?? `HTTP ${res.status}`)
  return json
}

/** The guardian state of the account's Safe, read from chain by the operator. */
export const guardianStatus = (accountKey: string) => call<GuardianStatusJson>('GET', accountKey, '')

/**
 * The whole setup: the Worker's challenge, the file opened with its password to sign it, the prepare checked here, the
 * passkey's approval, the send. Returns what the operator answers (the status read after the send).
 */
export async function setUpGuardian(accountKey: string, safe: Address, file: unknown, password: string, guardian: Address, credentialId?: string, opts: Progress = {}) {
  const c = await call<Challenge & { message: string; guardian: Address }>('POST', accountKey, '/challenge', { address: guardian })
  const proof: BackupProof = await recoveryFileProof(file, password, { account: safe, nonce: c.nonce, issuedAt: c.issuedAt }, opts)
  const p = await call<GuardianToSign>('POST', accountKey, '/prepare', { nonce: c.nonce, proof })
  checkPrepared(p, safe, guardian)
  return call<{ state: 'done'; status: GuardianStatusJson }>('POST', accountKey, '', await passkeyApprove(p, credentialId))
}

/**
 * otto/mamoru#512, the Security panel: the setup in two parts, so the passkey prompt runs from the owner's tap (WebKit),
 * not after the file's decryption. `prepareGuardianSetup` gets the Worker's challenge, opens the file to sign it, and
 * checks the prepared setup here; `approveGuardianSetup` asks the account's passkey and sends.
 */
export async function prepareGuardianSetup(accountKey: string, safe: Address, file: unknown, password: string, opts: Progress = {}): Promise<{ guardian: Address; prepared: GuardianToSign }> {
  const ks = parseKeystore(file)
  if (!ks.address) throw new Error('This file does not name its address. Pick the recovery file Mamoru made.')
  const guardian = getAddress(`0x${ks.address.replace(/^0x/i, '')}`)
  const c = await call<Challenge & { message: string; guardian: Address }>('POST', accountKey, '/challenge', { address: guardian })
  const proof: BackupProof = await recoveryFileProof(file, password, { account: safe, nonce: c.nonce, issuedAt: c.issuedAt }, opts)
  const prepared = await call<GuardianToSign>('POST', accountKey, '/prepare', { nonce: c.nonce, proof })
  // The setup and nothing else: the answer never chooses which action is checked (review of #512).
  if (prepared.action !== 'setup') throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  checkPrepared(prepared, safe, guardian)
  return { guardian, prepared }
}

export async function approveGuardianSetup(accountKey: string, safe: Address, ready: { guardian: Address; prepared: GuardianToSign }, credentialId: string | undefined) {
  if (ready.prepared.action !== 'setup') throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  checkPrepared(ready.prepared, safe, ready.guardian)
  return call<{ state: 'done'; status: GuardianStatusJson }>('POST', accountKey, '', await passkeyApprove(ready.prepared, credentialId))
}

/**
 * Security panel round 2: a Safe the owner trusts as guardian (for instance a 2-of-2 of two people). No proof to sign: the
 * operator reads the address on chain (a Safe with ERC-1271 through its fallback handler) before preparing the setup,
 * which is checked here as for the file. `approveGuardianSetup` then asks the account's passkey.
 */
export async function prepareSafeGuardian(accountKey: string, safe: Address, raw: string): Promise<{ guardian: Address; prepared: GuardianToSign }> {
  if (!isAddress(raw.trim(), { strict: false })) throw new Error('That is not an address. Paste the Safe address, starting with 0x.')
  const guardian = getAddress(raw.trim())
  if (guardian.toLowerCase() === safe.toLowerCase()) throw new Error('That is your Mamoru account. Use the Safe of the people you trust.')
  const prepared = await call<GuardianToSign>('POST', accountKey, '/safe/prepare', { address: guardian })
  if (prepared.action !== 'setup') throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  checkPrepared(prepared, safe, guardian)
  return { guardian, prepared }
}

/** The live passkey cancels the recovery that waits on the account's Safe. */
export async function cancelRecovery(accountKey: string, safe: Address, credentialId?: string) {
  const p = await call<GuardianToSign>('POST', accountKey, '/cancel/prepare', {})
  checkPrepared(p, safe)
  return call<{ state: 'done'; status: GuardianStatusJson }>('POST', accountKey, '/cancel', await passkeyApprove(p, credentialId))
}
