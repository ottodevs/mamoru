// otto/mamoru#493 (behind the /ops flag account_security): the browser side of the security panel's actions, over routes
// that exist (otto/mamoru#507 backup owner, #512 guardian cancel). Whatever the Worker prepares is checked again here
// before the passkey signs it: exactly `addOwnerWithThreshold(backup, 1)` on this Safe on Base, with the hash about to be
// signed, or exactly `cancelRecovery()` on the recovery module. The passkey asked is the account's own (the credential
// this device signed in with), never "any passkey of this site".
//
// Security panel round 2 (#496): a second passkey as signer. It is created here (a new credential, its own user handle, so
// it never replaces the first), proves itself over the Worker's challenge, and the account's passkey approves adding its
// SafeWebAuthnSignerProxy as owner. Once the Safe confirms it, its key and credential id are handed to the Worker
// (second_passkeys), so Mamoru knows that signer.
import type { EIP1193Provider } from 'viem'
import { getAddress, isAddressEqual } from 'viem'
import type { Address, Hex, OwnerSignature } from '@mamoru/domain'
import { isAddOwnerOnly, isRemoveOwnerOnly, ownersAfterAdd, ownersAfterRemove, prevOwnerOf, safeTxHashOf, sameOwners, type BackupProof } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, preparedModule, RECOVERY_MODULE } from '@mamoru/account/guardian'
import { address, baseRegistry } from '@mamoru/registry'
import type { ApiClient } from '../api/client.ts'
import { walletProof, type Challenge } from './backup-owner.ts'
import { sameEnd, type GuardianToSign } from './guardian.ts'
import { sendApproval } from './owner-flow.ts'
import { askedFor, signOwnerTx } from './passkey-sign.ts'
import { base64url, createOwnerPasskey, labelPasskey } from './passkey.ts'
import { secondPasskey, secondPasskeyProof, type SecondPasskey } from './second-passkey.ts'

const BASE = 8453

/** What the Worker answers a backup-owner challenge with. */
export type BackupChallenge = { nonce: string; issuedAt: string; expiresAt: string; backup: Address; message: string }

/** What the Worker answers a backup-owner prepare with (the operator's BackupOwnerToSign, checked by the Worker). */
export type BackupToSign = {
  prepareId: string
  safe: Address
  chainId: number
  safeTxHash: Hex
  tx: { to: Address; value: '0'; data: Hex; operation: 0; nonce: string }
  backup: Address
  owners: Address[]
  expectedOwners: Address[]
  expiresAt: string
  /** otto/mamoru#594: a removal of `backup` (`removeOwner(prev, backup, 1)`); absent for an add. */
  op?: 'remove'
  prev?: Address
  /** otto/mamoru#613: the credentials that can approve this (OwnerTxToSign.credentialIds). */
  credentialIds?: string[]
  /** Spec 024 (otto/mamoru#676), on Base only: the same change on the account's other Safes, to approve before Base has it. */
  next?: NextToSign[]
}
/** No operator has it, so it has no prepare id. */
export type NextToSign = { chainId: number; network: string; prepared: Omit<BackupToSign, 'prepareId' | 'next'> }
/** The approval of one, and the hash that was signed: what the Safe there needs later has to be that same transaction. */
export type Given = { chainId: number; safeTxHash: Hex; authenticatorData: string; clientDataJSON: string; signature: string; credentialId?: string }
/** As it goes to the Worker inside the approval on Base. */
export type SentWithBase = Omit<Given, 'safeTxHash'>

/** `next`: the networks whose approval came with it and that the Worker goes on with. */
export type BackupDone = { state: 'done'; chainId: number; safe: Address; backup: Address; owners: Address[]; txHash?: Hex; next?: number[] }

export const NOT_CONFIRMED = 'Mamoru could not confirm what you are about to approve. Nothing was signed.'
export const NO_CREDENTIAL = 'This device does not know your account passkey. Sign in with it on this device first.'
export const EXPIRED = 'That approval expired. Start again.'

/**
 * Throws unless `p` is exactly the add of `backup` on `safe` on `chainId` (Base by default), with the hash the passkey is
 * about to sign recomputed here for that Safe and chain.
 */
export function checkBackupPrepared(p: BackupToSign, safe: Address, backup: Address, chainId = BASE): void {
  try {
    if (p.chainId !== chainId || !isAddressEqual(p.safe, safe) || !isAddressEqual(p.backup, backup)) throw new Error()
    if (p.tx.value !== '0' || p.tx.operation !== 0 || !/^[0-9]{1,30}$/.test(p.tx.nonce)) throw new Error()
    const tx = { to: getAddress(p.tx.to), value: 0n, data: p.tx.data, operation: 0 as const, nonce: BigInt(p.tx.nonce) }
    if (!isAddOwnerOnly(tx, safe, backup)) throw new Error()
    if (safeTxHashOf(safe, chainId, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) throw new Error()
    if (!sameOwners(p.expectedOwners, ownersAfterAdd(p.owners, backup))) throw new Error()
  } catch {
    throw new Error(NOT_CONFIRMED)
  }
}

// ---- otto/mamoru#508: the same signer on the account's other Safes --------------------------------------------------

const MONAD = 143
const ETHEREUM = 1

/** What the Worker answers for one of the account's other Safes. `none`: it has none there. `in-sync`: the owners it holds there. */
export type FollowAnswer = { state: 'none'; chainId: number } | { state: 'pending'; chainId: number } | { state: 'in-sync'; chainId: number; owners: Address[] } | { state: 'sign'; chainId: number; network: string; prepared: BackupToSign }

/** An add on another network was sent and the chain has not run it yet. */
export const FOLLOW_PENDING = 'Adding your signer on another network is not confirmed yet. Check again in a few minutes.'
/** The change that is on screen: only it is approved on the other networks. */
export type SignerChange = { op: 'add' | 'remove'; owner: string }
/** The account has another change under way, or is past this one (another tab, another phone). */
export const OTHER_CHANGE = 'Your signers changed somewhere else. Nothing was signed.'
/** What the Worker answers an approved follow add: done only once it read it on chain. `unsure`: nobody told it that the approval arrived. */
export type FollowDone = BackupDone | { state: 'pending'; chainId: number; unsure?: boolean }

/** An add on another network, prepared and checked, ready for the account's passkey. */
export type ReadyFollow = { chainId: number; network: string; prepared: BackupToSign }

/**
 * Throws unless `p` is the change `want` (what the person sees, and no other that the account may need by now) on `chainId`, on
 * the Safe the account has there: on Ethereum the same address as on Base; on Monad the account's own Safe there, which the
 * Worker matched to its row (the browser has no other record of it).
 */
export function checkFollowPrepared(p: BackupToSign, home: Address, chainId: number, want: SignerChange): void {
  if (chainId === ETHEREUM && !isAddressEqual(p.safe, home)) throw new Error(NOT_CONFIRMED)
  if (isAddressEqual(p.backup, home)) throw new Error(NOT_CONFIRMED)
  // otto/mamoru#594: the same removal the home made, on that network's Safe.
  if (p.op === 'remove') checkRemovePrepared(p, p.safe, p.backup, chainId)
  else checkBackupPrepared(p, p.safe, p.backup, chainId)
  if ((p.op ?? 'add') !== want.op || p.backup.toLowerCase() !== want.owner.toLowerCase()) throw new Error(OTHER_CHANGE)
}

/** Spec 024 (AR-03): throws unless every approval that came with the one on Base is the change `want`, one for each other network. */
export function checkNext(p: BackupToSign, home: Address, want: SignerChange): void {
  const chains = (p.next ?? []).map((n) => n.chainId)
  if (chains.some((c, i) => (c !== MONAD && c !== ETHEREUM) || chains.indexOf(c) !== i)) throw new Error(NOT_CONFIRMED)
  for (const n of p.next ?? []) checkFollowPrepared({ ...n.prepared, prepareId: '' }, home, n.chainId, want)
}

/** Spec 024: the passkey approves one of them (checked again); nothing is sent. Synchronous up to the prompt, as every approval. */
export async function approveNext(home: Address, n: NextToSign, want: SignerChange, credentialId: string | undefined, now = Date.now()): Promise<Given> {
  const p = { ...n.prepared, prepareId: '' }
  checkFollowPrepared(p, home, n.chainId, want)
  const { prepareId: _, acceptDivergence: __, ...sig } = await signWithAccountPasskey(p, credentialId, now)
  return { ...sig, chainId: n.chainId, safeTxHash: p.safeTxHash }
}

/** Those that the passkey `by`, which just approved on Base, can approve: the others are asked for after Base, as they need another one. */
export const nextFor = (p: BackupToSign, by: string | undefined): NextToSign[] => (p.next ?? []).filter(({ prepared: { credentialIds: can } }) => !can?.length || (!!by && can.includes(by)))

const sent = (sig: OwnerSignature, given: readonly Given[]) => (given.length ? { ...sig, next: given.map(({ safeTxHash: _, ...g }): SentWithBase => g) } : sig)
/** The approval on Base, sent together with those of the other networks. `rest` gives them once Base's was signed. `onSigned`: the last prompt was answered. */
export async function sendWithRest<T>(sig: OwnerSignature, send: (body: OwnerSignature & { next?: SentWithBase[] }) => Promise<T>, onSigned?: () => void, rest?: (by: OwnerSignature) => Promise<Given[]>): Promise<T> {
  const given = (await rest?.(sig)) ?? []
  onSigned?.()
  return send(sent(sig, given))
}

/** An approval given with the one on Base, for what the Worker prepared there now: the same transaction, so nobody is asked again. */
export const sameTx = (g: Given, f: ReadyFollow): boolean => g.chainId === f.chainId && g.safeTxHash.toLowerCase() === f.prepared.safeTxHash.toLowerCase()
export function sendGiven(api: Pick<ApiClient, 'backupOwnerFollowSubmit'>, accountKey: string, f: ReadyFollow, { safeTxHash: _, ...g }: Given): Promise<FollowDone> {
  return api.backupOwnerFollowSubmit(accountKey, { ...g, prepareId: f.prepared.prepareId })
}

/**
 * otto/mamoru#594: throws unless `p` is exactly the removal of `owner` on `safe` on `chainId` (Base by default):
 * `removeOwner(prev, owner, 1)` with `prev` the owner before it in the owners the operator read, the hash recomputed
 * here, and never the passkey signer.
 */
export function checkRemovePrepared(p: BackupToSign, safe: Address, owner: Address, chainId = BASE): void {
  try {
    if (p.op !== 'remove' || p.chainId !== chainId || !isAddressEqual(p.safe, safe) || !isAddressEqual(p.backup, owner)) throw new Error()
    if (isAddressEqual(owner, address('SafeWebAuthnSharedSigner', baseRegistry))) throw new Error()
    if (p.tx.value !== '0' || p.tx.operation !== 0 || !/^[0-9]{1,30}$/.test(p.tx.nonce)) throw new Error()
    const prev = prevOwnerOf(p.owners, owner)
    if (!prev || !p.prev || !isAddressEqual(prev, p.prev)) throw new Error()
    const tx = { to: getAddress(p.tx.to), value: 0n, data: p.tx.data, operation: 0 as const, nonce: BigInt(p.tx.nonce) }
    if (!isRemoveOwnerOnly(tx, safe, prev, owner)) throw new Error()
    if (safeTxHashOf(safe, chainId, tx).toLowerCase() !== p.safeTxHash.toLowerCase()) throw new Error()
    if (!sameOwners(p.expectedOwners, ownersAfterRemove(p.owners, owner))) throw new Error()
  } catch {
    throw new Error(NOT_CONFIRMED)
  }
}

/** How one of the account's other Safes stands with the change `want`: it has it (its owners say so), there is no Safe there, or its approval, prepared and checked. */
export type FollowStep = { state: 'done' | 'none' } | { state: 'sign'; follow: ReadyFollow }

/** Asks the Worker for the change `want` on one of the account's other Safes. Throws FOLLOW_PENDING while one that was sent is not confirmed, OTHER_CHANGE when that Safe needs or holds something else. */
export async function followOn(api: Pick<ApiClient, 'backupOwnerFollow'>, accountKey: string, home: Address, chainId: number, want: SignerChange): Promise<FollowStep> {
  const a = await api.backupOwnerFollow(accountKey, { chainId })
  if (a.chainId !== chainId) throw new Error(NOT_CONFIRMED)
  if (a.state === 'pending') throw new Error(FOLLOW_PENDING)
  if (a.state === 'none') return { state: 'none' }
  if (a.state === 'in-sync') {
    const holds = a.owners.some((o) => o.toLowerCase() === want.owner.toLowerCase())
    if (holds !== (want.op === 'add')) throw new Error(OTHER_CHANGE)
    return { state: 'done' }
  }
  checkFollowPrepared(a.prepared, home, chainId, want)
  return { state: 'sign', follow: { chainId, network: a.network, prepared: a.prepared } }
}

/** The account's passkey approves the change `want` on that network (checked again), and it is sent there. `onSigned`: the prompt was answered. */
export async function approveFollow(api: Pick<ApiClient, 'backupOwnerFollowSubmit'>, accountKey: string, home: Address, f: ReadyFollow, want: SignerChange, credentialId: string | undefined, now = Date.now(), onSigned?: () => void): Promise<FollowDone> {
  checkFollowPrepared(f.prepared, home, f.chainId, want)
  const sig = await signWithAccountPasskey(f.prepared, credentialId, now)
  onSigned?.()
  return api.backupOwnerFollowSubmit(accountKey, { ...sig, chainId: f.chainId })
}

/**
 * Throws unless `p` is exactly the cancel: action 'cancel', on `safe` on Base, `cancelRecovery()` on `module` (the one of the
 * request the owner was shown) as a plain call with no value, and the hash recomputed here. Nothing of it is taken from the
 * Worker on trust.
 */
export function checkCancelPrepared(p: GuardianToSign, safe: Address, module: Address): void {
  try {
    if (p.action !== 'cancel' || p.chainId !== BASE || !isAddressEqual(p.safe, safe)) throw new Error()
    if (p.tx.value !== '0' || p.tx.operation !== 0 || !/^[0-9]{1,30}$/.test(p.tx.nonce)) throw new Error()
    const says = preparedModule(p.module, baseRegistry)
    if (!says || !isAddressEqual(says, module)) throw new Error()
    const want = cancelRecoveryTx(BigInt(p.tx.nonce), module)
    if (!isAddressEqual(p.tx.to, want.to) || p.tx.data.toLowerCase() !== want.data.toLowerCase()) throw new Error()
    if (safeTxHashOf(safe, BASE, want).toLowerCase() !== p.safeTxHash.toLowerCase()) throw new Error()
  } catch {
    throw new Error(NOT_CONFIRMED)
  }
}

/** Fails closed: an expiry that does not parse counts as expired. */
export function expired(expiresAt: string, now = Date.now()): boolean {
  const t = Date.parse(expiresAt)
  return !(Number.isFinite(t) && t >= now)
}

/** The challenge the Worker issued must name the backup this browser asked for. */
function checkChallenge(c: BackupChallenge, backup: Address): BackupChallenge {
  if (!isAddressEqual(c.backup, backup)) throw new Error(NOT_CONFIRMED)
  return c
}

/** A prepared add, ready for the account's passkey. */
export type ReadyAdd = { kind: 'wallet' | 'passkey'; backup: Address; prepared: BackupToSign; second?: SecondPasskey }

async function prepareAdd(api: Pick<ApiClient, 'backupOwnerChallenge' | 'backupOwnerPrepare'>, accountKey: string, safe: Address, backup: Address, prove: (c: Challenge) => Promise<BackupProof>, onProved?: () => void): Promise<ReadyAdd> {
  const issued = checkChallenge(await api.backupOwnerChallenge(accountKey, { address: backup, kind: 'wallet' }), backup)
  return proveAndPrepare(api, accountKey, safe, backup, issued, prove, 'wallet', onProved)
}

async function proveAndPrepare(api: Pick<ApiClient, 'backupOwnerPrepare'>, accountKey: string, safe: Address, backup: Address, issued: BackupChallenge, prove: (c: Challenge) => Promise<BackupProof>, kind: ReadyAdd['kind'], onProved?: () => void): Promise<ReadyAdd> {
  const proof = await prove({ account: safe, nonce: issued.nonce, issuedAt: issued.issuedAt })
  // The proof signs the text this browser built from the challenge; it must be the one the Worker will check.
  if (proof.message !== issued.message || !isAddressEqual(proof.address, backup)) throw new Error(NOT_CONFIRMED)
  onProved?.()
  const prepared = await api.backupOwnerPrepare(accountKey, { nonce: issued.nonce, proof })
  checkBackupPrepared(prepared, safe, backup)
  checkNext(prepared, safe, { op: 'add', owner: backup })
  return { kind, backup, prepared }
}

/** The owner's own wallet as signer: the wallet shares its address, signs the account's challenge, the add is prepared. `on`: the wallet answered with its account, then with its signature. */
export async function prepareWalletAdd(api: Pick<ApiClient, 'backupOwnerChallenge' | 'backupOwnerPrepare'>, accountKey: string, safe: Address, provider: EIP1193Provider, on?: (what: 'connected' | 'proved') => void): Promise<ReadyAdd> {
  const [first] = await provider.request({ method: 'eth_requestAccounts' })
  if (!first) throw new Error('The wallet shared no address.')
  const backup = getAddress(first)
  if (isAddressEqual(backup, safe)) throw new Error('That address is your Mamoru account. Use another wallet.')
  on?.('connected')
  return prepareAdd(api, accountKey, safe, backup, (c) => walletProof(provider, c), () => on?.('proved'))
}

/** A second passkey, created and waiting for its proof: the challenge is fetched before the owner's next tap. */
export type CreatedPasskey = { second: SecondPasskey; issued: BackupChallenge }

/**
 * Tap 1: the browser creates a new passkey for this site (its own random user handle, so it is a second credential, never a
 * replacement of the first), labelled with the account's short address; then the Worker's challenge for its proxy address.
 * `onMade`: the passkey exists, whether that challenge comes or not.
 */
export async function createSecondPasskey(api: Pick<ApiClient, 'backupOwnerChallenge'>, accountKey: string, safe: Address, beta = false, onMade?: (second: SecondPasskey) => void): Promise<CreatedPasskey> {
  const c = await createOwnerPasskey({ challenge: base64url(crypto.getRandomValues(new Uint8Array(32))), token: 'second-passkey', rpId: location.hostname, expiresAt: new Date(Date.now() + 300_000).toISOString() })
  const second = secondPasskey(c.passkey.credentialId, c.passkey.x, c.passkey.y)
  labelPasskey(c.userId, safe, beta)
  if (isAddressEqual(second.owner.address, safe)) throw new Error(NOT_CONFIRMED)
  onMade?.(second)
  return challengeAgain(api, accountKey, second)
}

/** The same new passkey with a challenge of its own again: the one before did not come, or was used by a prepare that was refused. */
export async function challengeAgain(api: Pick<ApiClient, 'backupOwnerChallenge'>, accountKey: string, second: SecondPasskey): Promise<CreatedPasskey> {
  const at = second.owner.address
  const issued = checkChallenge(await api.backupOwnerChallenge(accountKey, { address: at, kind: 'passkey' }), at)
  // Kept once it has a challenge: without one it can never be added, so there would be nothing to finish.
  keepPending(accountKey, { credentialId: second.credentialId, x: second.x, y: second.y, proxy: at })
  return { second, issued }
}

/** Tap 2: the new passkey signs the challenge (its prompt starts straight from the tap), and the add is prepared and checked. */
export async function prepareSecondPasskeyAdd(api: Pick<ApiClient, 'backupOwnerPrepare'>, accountKey: string, safe: Address, created: CreatedPasskey, onProved?: () => void): Promise<ReadyAdd> {
  if (expired(created.issued.expiresAt)) throw new Error(EXPIRED)
  const ready = await proveAndPrepare(api, accountKey, safe, created.second.owner.address, created.issued, (c) => secondPasskeyProof(created.second, c), 'passkey', onProved)
  return { ...ready, second: created.second }
}

/**
 * Security panel round 2 (review): the new passkey's public data stays on this device from its challenge until the Worker
 * has recorded it, so a reload or a failed write never strands it: the panel offers to finish while the Safe holds it.
 * Public data only (credential id, key, proxy address); no secret.
 */
export type PendingPasskey = { credentialId: string; x: Hex; y: Hex; proxy: Address }
const PENDING = 'mamoru.secondPasskey.pending.'
// otto/mamoru#592: one entry per passkey, never one per account, so a second tab that creates another passkey neither
// replaces the details of one that is already on the Safe nor clears them when its own is recorded. Separate keys rather
// than a list: two tabs that write at once cannot lose each other's entry.
const pendingKey = (accountKey: string, proxy: string) => `${PENDING}${accountKey}.${proxy.toLowerCase()}`
function readPending(key: string): PendingPasskey | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as PendingPasskey | null
    return v && typeof v.credentialId === 'string' && typeof v.x === 'string' && typeof v.y === 'string' && typeof v.proxy === 'string' ? v : null
  } catch {
    return null
  }
}
/** Every new passkey of the account this device keeps until the Worker records it. */
export function pendingPasskeys(accountKey: string): PendingPasskey[] {
  try {
    // The key without a proxy is the single entry kept before #592.
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((k): k is string => k !== null && (k === PENDING + accountKey || k.startsWith(`${PENDING}${accountKey}.0x`)))
    return keys.sort().flatMap((k) => readPending(k) ?? [])
  } catch {
    return []
  }
}
function keepPending(accountKey: string, p: PendingPasskey): void {
  try {
    localStorage.setItem(pendingKey(accountKey, p.proxy), JSON.stringify(p))
  } catch {
    // Storage off: the panel still finishes while it stays open.
  }
}
/** Drops the recorded passkey only; any other one stays. */
function dropPending(accountKey: string, credentialId: string): void {
  try {
    for (const p of pendingPasskeys(accountKey)) if (p.credentialId === credentialId) localStorage.removeItem(pendingKey(accountKey, p.proxy))
    if (readPending(PENDING + accountKey)?.credentialId === credentialId) localStorage.removeItem(PENDING + accountKey)
  } catch {
    // Nothing kept.
  }
}

/** A kept passkey, as it was when it was created (after a reload of the page). */
export const keptPasskey = (p: PendingPasskey): SecondPasskey => secondPasskey(p.credentialId, p.x, p.y)

/** After the Safe confirmed the second passkey: its key and credential id go to the Worker, so Mamoru knows that signer. Answers the owner it is on the Safe. */
export async function recordSecondPasskey(api: Pick<ApiClient, 'recordSecondPasskey'>, accountKey: string, second: Pick<SecondPasskey, 'credentialId' | 'x' | 'y'>): Promise<string> {
  const { proxy } = await api.recordSecondPasskey(accountKey, { credentialId: second.credentialId, x: second.x, y: second.y })
  dropPending(accountKey, second.credentialId)
  return proxy
}

/**
 * A passkey of the account approves a checked prepare: one the prepare says can approve there, else `credentialId` (the
 * credential this device signed in with); with neither nothing is asked. Synchronous up to navigator.credentials.get, so the prompt runs straight from the tap.
 */
export function signWithAccountPasskey(p: { safe: Address; chainId: number; safeTxHash: Hex; expiresAt: string; prepareId: string; credentialIds?: string[] }, credentialId: string | undefined, now: number): Promise<OwnerSignature> {
  const ask = askedFor(p, credentialId)
  if (!ask.length) return Promise.reject(new Error(NO_CREDENTIAL))
  if (expired(p.expiresAt, now)) return Promise.reject(new Error(EXPIRED))
  return signOwnerTx({ safe: p.safe, chainId: p.chainId, safeTxHash: p.safeTxHash, credentialIds: p.credentialIds, summary: [], expiresAt: p.expiresAt, prepareId: p.prepareId }, ask)
}

/** The account's passkey approves the add on Base (checked again), and it is sent, with what `rest` gives (sendWithRest). `onSigned`: the last prompt was answered. */
export async function approveAdd(api: Pick<ApiClient, 'backupOwner'>, accountKey: string, safe: Address, ready: ReadyAdd, credentialId: string | undefined, now = Date.now(), onSigned?: () => void, rest?: (by: OwnerSignature) => Promise<Given[]>): Promise<BackupDone> {
  checkBackupPrepared(ready.prepared, safe, ready.backup)
  return sendWithRest(await signWithAccountPasskey(ready.prepared, credentialId, now), (body) => api.backupOwner(accountKey, body), onSigned, rest)
}

/**
 * The request a cancel is for, as the owner was shown it: the recovery module it waits on (`request.module` of the status, or
 * `RecoveryRequestView.module`; undefined: an operator from before otto/mamoru#615, which knew one) and the unix second it ends at.
 */
export type ShownRequest = { module: string | undefined; due?: string }

/** A cancel that was checked, and the module of the request the owner was shown, kept from their tap. */
export type ReadyCancel = { module: Address; prepared: GuardianToSign }

/**
 * The cancel of the recovery the owner was shown, prepared and checked; the passkey approves it with `approveCancel`. With two
 * that wait, each on its own recovery module, it is the cancel of that one and of no other.
 */
export async function prepareCancel(api: Pick<ApiClient, 'guardianCancelPrepare'>, accountKey: string, safe: Address, { module: on, due }: ShownRequest): Promise<ReadyCancel> {
  const module = preparedModule(on, baseRegistry)
  if (!module) throw new Error(NOT_CONFIRMED)
  const prepared = await api.guardianCancelPrepare(accountKey, { module })
  // An operator that names the module of a request says its end too: without it, this may be a later recovery on the same module.
  if (due !== undefined && !(prepared.executeAfter === undefined ? on === undefined : sameEnd(prepared.executeAfter, due))) throw new Error(NOT_CONFIRMED)
  checkCancelPrepared(prepared, safe, module)
  return { module, prepared }
}

/** The last tap. Checked again against the module of the request the owner was shown, never against what the prepare says of itself. */
export async function approveCancel(api: Pick<ApiClient, 'guardianCancel'>, accountKey: string, safe: Address, { module, prepared }: ReadyCancel, credentialId: string | undefined, now = Date.now(), waitMs?: number) {
  checkCancelPrepared(prepared, safe, module)
  const sig = await signWithAccountPasskey(prepared, credentialId, now)
  return sendApproval(() => api.guardianCancel(accountKey, sig), waitMs)
}
