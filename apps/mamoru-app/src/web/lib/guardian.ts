// otto/mamoru#512: the browser side of the recovery file as guardian on an existing account, over the Worker's
// /api/accounts/<key>/guardian routes (its cancel is in account-security.ts). The plan, the checks and the reads are in
// @mamoru/account/guardian; this file adds the passkey prompt and the recovery file's proof. The dev bench is
// lab/guardian-dev.tsx.
import type { Address, Hex, OwnerSignature } from '@mamoru/domain'
import { getAddress, isAddress, isAddressEqual } from 'viem'
import { safeTxHashOf, type BackupProof } from '@mamoru/account/backup-owner'
import { guardianChangeProblem, preparedGuardianChange, preparedWaitMismatch, recoveryModulePin, setUpWaitSeconds, type GuardianChange, type GuardianStatusJson } from '@mamoru/account/guardian'
import { unknownGuardians } from '@mamoru/account/security'
import { withBuiltTeam, type BuiltTeamSafe } from '@mamoru/account/team-safe/built'
import { registryFor } from '@mamoru/registry'
import { recoveryFileProof, type Challenge } from './backup-owner.ts'
import { sendApproval, toldUnchanged } from './owner-flow.ts'
import { askedFor, passkeyHint, signOwnerTx } from './passkey-sign.ts'
import { parseKeystore, type Progress } from './recovery-file.ts'

/** That both say one unix second at which a recovery could end. None, or zero, is no recovery that waits, and the same as nothing. */
export const sameEnd = (one: string | undefined, other: string | undefined): boolean => Number.isFinite(Number(one)) && Number(one) > 0 && Number(one) === Number(other)

/** What the Worker answers a guardian or cancel prepare with (the operator's GuardianToSign). */
export type GuardianToSign = {
  prepareId: string
  action: 'setup' | 'cancel' | 'close' | 'remove'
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
  /** otto/mamoru#615, cancel only: the unix second at which the recovery it stops could end. Absent: an operator from before. */
  executeAfter?: string
  /** A cancel or a close on the Safe that follows the home on Monad: what it was made of, given back with the approval so that the Worker can tell it is the account's. */
  offer?: { chainId: number; address: Address; spec: unknown; owners?: Address[] }
  /** otto/mamoru#594, remove only. */
  prev?: Address
  remaining?: string
  expiresAt: string
  /** otto/mamoru#613: the credentials that can approve this (OwnerTxToSign.credentialIds). */
  credentialIds?: string[]
}

/** A guardian an approval adds. `asked`: false for one the account has already, taken along from the recovery module it leaves. */
export type AddedGuardian = { address: Address; asked: boolean }

/**
 * What a checked setup does, from the transaction rebuilt here and not from what the answer says of it, to be shown before the
 * passkey's prompt: every guardian it puts on the account, the recovery module they go on with the wait that one fixes, in
 * seconds, and the one the account leaves for it.
 */
export type SetupChecked = { adds: AddedGuardian[]; module: Address; waitSeconds: number; from?: Address }

/** A setup checked here and ready for the passkey. `asked`: the guardians it was asked for, `guardian` the first of them. */
export type ReadyGuardian = SetupChecked & { guardian: Address; asked: Address[]; prepared: GuardianToSign }

/**
 * Checked again in the browser before the passkey is asked: exactly the setup of the guardians asked for on this Safe (the file,
 * the team's Safe, or both), with the wait of its module and the hash the passkey is about to sign. Throws otherwise. A cancel is checked in account-security.ts.
 *
 * What it cannot tell from the transaction alone: a recovery module keeps its guardians while it is off, and they count again once it is
 * on, with nothing in the transaction that says so. The Worker asks two providers what each module holds and refuses that
 * (`GuardiansAsked.holds`). Neither can it tell who is on the account already: `alongWith` compares with what the owner was shown.
 */
export function checkPrepared(p: GuardianToSign, safe: Address, guardian: Address | readonly Address[], chainId = 8453): SetupChecked {
  const want = typeof guardian === 'string' ? [guardian] : guardian
  const tx = { to: p.tx.to, value: 0n, data: p.tx.data, operation: p.tx.operation, nonce: BigInt(p.tx.nonce) }
  // The same address on another network is another Safe: Base unless one of the account's others was asked for (guardian-safes.ts).
  if (p.chainId !== chainId) throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  const registry = registryFor(p.chainId)
  const change = p.action === 'setup' ? preparedGuardianChange(tx, safe, p, registry) : 'not a setup'
  if (typeof change === 'string' || !want.length || guardianChangeProblem(change, { want }, registry) || preparedWaitMismatch(p, registry) || p.safe.toLowerCase() !== safe.toLowerCase() || safeTxHashOf(safe, p.chainId, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) {
    throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  }
  return {
    adds: change.add.map((address) => ({ address, asked: want.some((g) => isAddressEqual(g, address)) })),
    module: change.module,
    waitSeconds: recoveryModulePin(change.module, registry)!.waitSeconds,
    ...(change.from ? { from: change.from.module } : {}),
  }
}

/**
 * A checked setup against the guardians the owner sees on the account (`on`): the ones nobody asked for are among those, and a move
 * to another module takes all of them along. The transaction names whom it takes, and only the account says who is there.
 */
export function alongWith<R extends SetupChecked>(ready: R, on: readonly string[]): R {
  const has = (list: readonly string[], a: string) => list.some((x) => x.toLowerCase() === a.toLowerCase())
  const added = ready.adds.map((g) => g.address)
  if (!ready.adds.every((g) => g.asked || has(on, g.address)) || (ready.from && !on.every((g) => has(added, g)))) throw new Error('Mamoru could not confirm what you are about to approve. Nothing was signed.')
  return ready
}

/** The passkey's assertion over a checked prepare. */
export function passkeyApprove(p: GuardianToSign, credentialId: string | undefined): Promise<OwnerSignature> {
  return signOwnerTx({ safe: p.safe, chainId: p.chainId, safeTxHash: p.safeTxHash, credentialIds: p.credentialIds, summary: [], expiresAt: p.expiresAt, prepareId: p.prepareId }, askedFor(p, credentialId))
}

export async function call<T>(method: 'GET' | 'POST', accountKey: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const url = `/api/accounts/${encodeURIComponent(accountKey)}/guardian${path}`
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...passkeyHint(url) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  })
  const json = (await res.json().catch(() => null)) as (T & { message?: string; error?: string; code?: string }) | null
  if (!res.ok || !json) throw Object.assign(new Error(json?.message ?? json?.error ?? `HTTP ${res.status}`), { status: res.status, ...(json?.code ? { code: json.code } : {}) })
  return json
}

/** The guardian state of the account's Safe, read from chain by the operator. */
export const guardianStatus = async (accountKey: string, signal?: AbortSignal) => withBuiltTeam(await call<GuardianStatusJson>('GET', accountKey, '', undefined, signal))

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
 * checks the prepared setup here; `approveGuardianSetup` asks the account's passkey and sends. `team` (otto/mamoru#615): the
 * address of the team's Safe the owner was shown, for both in one approval.
 */
export async function prepareGuardianSetup(accountKey: string, safe: Address, file: unknown, password: string, opts: Progress & { team?: string; built?: readonly BuiltTeamSafe[] } = {}): Promise<ReadyGuardian> {
  const ks = parseKeystore(file)
  if (!ks.address) throw new Error('This file does not name its address. Pick the recovery file Mamoru made.')
  const guardian = getAddress(`0x${ks.address.replace(/^0x/i, '')}`)
  const team = opts.team === undefined ? null : await offeredTeam(accountKey, safe, opts.team, opts.built)
  const c = await call<Challenge & { message: string; guardian: Address }>('POST', accountKey, '/challenge', { address: guardian })
  const proof: BackupProof = await recoveryFileProof(file, password, { account: safe, nonce: c.nonce, issuedAt: c.issuedAt }, opts)
  const prepared = await call<GuardianToSign>('POST', accountKey, '/prepare', { nonce: c.nonce, proof, ...(team ? { team: true } : {}) })
  return readySetup(safe, team ? [guardian, team] : [guardian], prepared)
}

const readySetup = (safe: Address, asked: Address[], prepared: GuardianToSign): ReadyGuardian => ({ guardian: asked[0]!, asked, ...checkPrepared(prepared, safe, asked), prepared })

/** The wait of a recovery set up now on Base, in seconds. */
export const newSetUpWait = (): number => setUpWaitSeconds(registryFor(8453))

/** The team's Safe the owner was shown, when it is one this build knows and this account's status offers that very one now. */
async function offeredTeam(accountKey: string, safe: Address, shown: string, built?: readonly BuiltTeamSafe[]): Promise<Address> {
  const s = withBuiltTeam(await call<GuardianStatusJson>('GET', accountKey, ''), built)
  if (s.state !== 'deployed' || s.chainId !== 8453 || s.safe.toLowerCase() !== safe.toLowerCase() || unknownGuardians(s).length || !s.team?.offered || s.team.address?.toLowerCase() !== shown.toLowerCase()) throw new Error('The Mamoru Team cannot be added to this account now. Look at your account again.')
  return getAddress(shown)
}

/** otto/mamoru#615: the team's Safe as a guardian, alone: beside the file the account has, or its only one. `shown`: its address as the owner sees it. */
export async function prepareTeamGuardian(accountKey: string, safe: Address, shown: string, built?: readonly BuiltTeamSafe[]): Promise<ReadyGuardian> {
  const team = await offeredTeam(accountKey, safe, shown, built)
  return readySetup(safe, [team], await call<GuardianToSign>('POST', accountKey, '/prepare', { team: true }))
}

type Approvable = Pick<ReadyGuardian, 'guardian' | 'prepared'> & Partial<Pick<ReadyGuardian, 'asked'>>

export async function approveGuardianSetup(accountKey: string, safe: Address, ready: Approvable, credentialId: string | undefined) {
  const signature = await signGuardianSetup(safe, ready, credentialId)
  return sendApproval(() => sendGuardianSetup(accountKey, signature))
}

/**
 * The approval alone, checked here first: nothing leaves the browser. The recovery file is approved before it is downloaded and
 * sent once it was opened again (owner's rule, 29 Dec 2026), so a file nobody saved never becomes a guardian.
 */
export function signGuardianSetup(safe: Address, ready: Approvable, credentialId: string | undefined): Promise<OwnerSignature> {
  checkPrepared(ready.prepared, safe, ready.asked ?? ready.guardian)
  return passkeyApprove(ready.prepared, credentialId)
}

/** Whether this very guardian is on this very module of the account's Safe now. An account that is not read in time says no. */
async function guardianIsOn(accountKey: string, module: Address, guardian: Address): Promise<boolean> {
  const s = await guardianStatus(accountKey, AbortSignal.timeout(8_000)).catch(() => null)
  return s?.state === 'deployed' && s.moduleEnabled && s.module?.toLowerCase() === module.toLowerCase() && s.guardians.some((x) => x.toLowerCase() === guardian.toLowerCase())
}

/**
 * Sends the approval. An answer that never came (or a server error) says nothing of what happened: the account is read for some seconds, and its
 * guardian on the module it was approved for counts as added. Not seen by then is told as not known, never as failed.
 */
export async function sendAndConfirm(accountKey: string, ready: Pick<ReadyGuardian, 'guardian' | 'module'>, signature: OwnerSignature, waitMs = 3_000): Promise<void> {
  try {
    await sendApproval(() => sendGuardianSetup(accountKey, signature), waitMs)
  } catch (e) {
    const status = (e as { status?: unknown } | null)?.status
    const refused = toldUnchanged(e) || (typeof status === 'number' && status >= 400 && status < 500)
    for (let i = 0; i < (refused ? 1 : 5); i++) {
      if (i) await new Promise((r) => setTimeout(r, waitMs))
      if (await guardianIsOn(accountKey, ready.module, ready.guardian)) return
    }
    throw refused ? e : new Error('We could not confirm it was added. Close this and open Security again in a minute.', { cause: e })
  }
}

// Longer than the Worker waits for its operator (90 s): past it, nobody answers any more.
export const sendGuardianSetup = (accountKey: string, signature: OwnerSignature) => call<{ state: 'done'; status: GuardianStatusJson }>('POST', accountKey, '', signature, AbortSignal.timeout(120_000))

/**
 * Security panel round 2: a Safe the owner trusts as guardian (for instance a 2-of-2 of two people). No proof to sign: the
 * operator reads the address on chain (a Safe with ERC-1271 through its fallback handler) before preparing the setup,
 * which is checked here as for the file. `approveGuardianSetup` then asks the account's passkey.
 */
export async function prepareSafeGuardian(accountKey: string, safe: Address, raw: string): Promise<ReadyGuardian> {
  if (!isAddress(raw.trim(), { strict: false })) throw new Error('That is not an address. Paste the Safe address, starting with 0x.')
  const guardian = getAddress(raw.trim())
  if (guardian.toLowerCase() === safe.toLowerCase()) throw new Error('That is your Mamoru account. Use the Safe of the people you trust.')
  return readySetup(safe, [guardian], await call<GuardianToSign>('POST', accountKey, '/safe/prepare', { address: guardian }))
}
