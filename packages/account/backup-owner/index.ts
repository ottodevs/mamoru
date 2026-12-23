// otto/mamoru#493 and #494: a second owner on every Safe of an account, and one owner set on every chain.
//
// Rule: every account keeps, on every chain its Safe is deployed on, two methods that can sign, or one that signs and one
// that recovers. Today an account's Safe has one owner, SafeWebAuthnSharedSigner (the passkey), threshold 1. This module
// reads the owners of each of the account's Safes, plans `addOwnerWithThreshold(backup, 1)` on each deployed one, signed by
// the live passkey, and runs the plan one chain at a time. Pure planning and reading; signing and sending are passed in,
// so the same code runs in the browser (passkey prompt, relayed submit) and in a fork test (software passkey, anvil).
//
// The threshold stays 1: the passkey alone still signs everything, the backup alone can too. Nothing here can block a
// withdrawal: no guard, no module, no threshold change.
//
// Several chains, several signatures: a Safe transaction hash commits to the chain id and the Safe address (EIP-712), so
// each deployed Safe needs its own passkey assertion. A chain that fails leaves the others as they are; the report says
// which chains have the backup, and planning again from fresh reads only redoes the chains still missing it.
import { encodeFunctionData, getAddress, hashTypedData, hexToBigInt, isAddressEqual, keccak256, recoverMessageAddress, stringToBytes, zeroAddress } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { baseRegistry, address, safeAbi, type Registry } from '@mamoru/registry'
import { safeTxTypedData, type SafeTx } from '../safe/index.ts'
import { verifyPasskeyProof } from '../passkey-owner/index.ts'

/** Safe's linked-list sentinel (OwnerManager / ModuleManager SENTINEL_*). Never an owner. */
export const SENTINEL = '0x0000000000000000000000000000000000000001' as Address
/** Safe 1.4.1 GuardManager: keccak256("guard_manager.guard.address"). */
export const GUARD_STORAGE_SLOT = keccak256(stringToBytes('guard_manager.guard.address'))
/** Modules read per Safe; more than this is reported as `moreModules`. */
export const MODULE_PAGE = 10

/**
 * Modules that can restore access once every signer is lost (spec: "one that recovers"). None is deployed yet; when one
 * ships its address goes here and from then on it counts as a method, the same list the /ops page counts.
 */
export const RECOVERY_MODULES: readonly Address[] = []

/** Where an account has, or may have, a Safe. */
export type SafeTarget = {
  chainId: number
  safe: Address
  /** home: the Safe the account was created as (Base). remote: its own Safe on another chain (V3/V4 remote). sibling: the home's address on another chain (V4 sibling on Ethereum). */
  role: 'home' | 'remote' | 'sibling'
  /**
   * The owners this Safe gets if it is deployed now, in `getOwners` order. A sibling is deployed with the home's original
   * initializer (the owners the account was created with); a V3 remote with the owners its approval committed to; a V4
   * remote is computed from the home's current owners, so it already follows them (`'current'`). Only read for a Safe
   * not deployed yet.
   */
  deployOwners?: Address[] | 'current'
}

/** One Safe as read on its chain. `none`: no code at the address. `unread`: the read failed, which says nothing about the owners. */
export type SafeRead =
  | { kind: 'safe'; owners: Address[]; threshold: bigint; nonce: bigint; modules: Address[]; moreModules: boolean; guard: Address }
  | { kind: 'none' }
  | { kind: 'unread'; error: string }

/** What `readSafe` needs from a client: a viem PublicClient fits. */
export type OwnerClient = {
  getCode(args: { address: Address }): Promise<Hex | undefined>
  readContract(args: { address: Address; abi: typeof safeAbi; functionName: string; args?: readonly unknown[] }): Promise<unknown>
}

/** Reads a Safe's owners, threshold, nonce, modules and guard. Never throws: a failed read is `unread`. */
export async function readSafe(client: OwnerClient, safe: Address): Promise<SafeRead> {
  try {
    const code = await client.getCode({ address: safe })
    if (!code || code === '0x') return { kind: 'none' }
    const read = (functionName: string, args?: readonly unknown[]) => client.readContract({ address: safe, abi: safeAbi, functionName, ...(args ? { args } : {}) })
    const [owners, threshold, nonce, page, guardWord] = await Promise.all([
      read('getOwners') as Promise<Address[]>,
      read('getThreshold') as Promise<bigint>,
      read('nonce') as Promise<bigint>,
      read('getModulesPaginated', [SENTINEL, BigInt(MODULE_PAGE)]) as Promise<readonly [Address[], Address]>,
      read('getStorageAt', [hexToBigInt(GUARD_STORAGE_SLOT), 1n]) as Promise<Hex>,
    ])
    if (!owners.length || threshold < 1n) return { kind: 'unread', error: 'the Safe answered with no owners or a zero threshold' }
    const [modules, next] = page
    const guard = getAddress(`0x${guardWord.slice(-40)}`)
    return {
      kind: 'safe',
      owners: owners.map((o) => getAddress(o)),
      threshold,
      nonce,
      modules: modules.map((m) => getAddress(m)),
      moreModules: !isAddressEqual(next, SENTINEL) && !isAddressEqual(next, zeroAddress),
      guard,
    }
  } catch (e) {
    return { kind: 'unread', error: e instanceof Error ? e.message.split('\n')[0]! : String(e) }
  }
}

// ---- #494: the owner set per chain --------------------------------------------------------------------------------------

export type Methods = { signing: number; recovery: number; ok: boolean }

/**
 * Methods of a deployed Safe, by the same rule as the /ops page: the owners, plus known recovery modules; the rule holds
 * when one method can be lost and the rest still reach the threshold (`owners - threshold + recovery >= 1`).
 */
export function methodsOf(read: Extract<SafeRead, { kind: 'safe' }>, recovery: readonly Address[] = RECOVERY_MODULES): Methods {
  const rec = read.modules.filter((m) => recovery.some((r) => isAddressEqual(r, m))).length
  const signing = read.owners.length
  return { signing, recovery: rec, ok: BigInt(signing) >= read.threshold && BigInt(signing) - read.threshold + BigInt(rec) >= 1n }
}

export type OwnerIssue =
  | { code: 'NOT_READ'; chainId: number; error: string }
  | { code: 'BELOW_MINIMUM'; chainId: number; signing: number; threshold: string }
  | { code: 'OWNERS_DIFFER'; chainId: number; owners: Address[]; reference: Address[] }
  | { code: 'OWNER_ORDER_DIFFERS'; chainId: number; owners: Address[]; reference: Address[] }
  | { code: 'THRESHOLD_DIFFERS'; chainId: number; threshold: string; reference: string }
  | { code: 'GUARD_SET'; chainId: number; guard: Address }
  | { code: 'UNDEPLOYED_BEHIND'; chainId: number; deployOwners: Address[]; reference: Address[] }

export type ChainOwners = SafeTarget & {
  read: SafeRead
  /** Deployed Safes only. */
  methods?: Methods
  /** SafeWebAuthnSharedSigner is an owner. */
  passkey?: boolean
}

/**
 * otto/mamoru#489: what the passkey owner reported about its copies (BE and BS of authenticatorData). Not backup eligible
 * = device-bound: lost with the device, so it counts as one method that can disappear without a trace.
 */
export type PasskeyFlags = { backupEligible: boolean; backedUp: boolean }
export type PasskeyRisk = 'device-bound' | 'synced' | 'unknown'

/** 'device-bound' when the authenticator said it cannot back the passkey up; 'unknown' until a sign-in has shown the flags. */
export function passkeyRisk(flags: PasskeyFlags | null | undefined): PasskeyRisk {
  if (!flags) return 'unknown'
  return flags.backupEligible ? 'synced' : 'device-bound'
}

export type OwnerReport = {
  chains: ChainOwners[]
  /** The owner set every chain should hold: the home's (else the first deployed chain's) owners in `getOwners` order. */
  reference: { chainId: number; owners: Address[]; threshold: bigint } | null
  /** Every chain read, at least one deployed, and every deployed chain has at least two methods. */
  meetsInvariant: boolean
  /** Every deployed chain holds the reference set in the same order with the same threshold, and every chain not deployed yet would be deployed with it. */
  consistent: boolean
  issues: OwnerIssue[]
  /** otto/mamoru#489: a risk signal, not a verdict: it never changes `meetsInvariant`. 'unknown' when the flags were not given. */
  passkeyRisk: PasskeyRisk
}

const same = (a: readonly Address[], b: readonly Address[]) => a.length === b.length && a.every((x, i) => isAddressEqual(x, b[i]!))
const sameSet = (a: readonly Address[], b: readonly Address[]) => a.length === b.length && a.every((x) => b.some((y) => isAddressEqual(x, y)))

/**
 * #494: the owner set of an account on every chain, and whether it holds the rule and is the same everywhere. Order
 * matters, not only membership: MamoruActionPolicyV4 commits to `keccak(owners, threshold, passkey)` in `getOwners` order
 * (MamoruRemoteSafe.ownersHash), and a V4 sibling bridges home only while its hash equals the one the home announced.
 */
export function ownerReport(targets: readonly SafeTarget[], reads: readonly SafeRead[], registry: Registry = baseRegistry, recovery: readonly Address[] = RECOVERY_MODULES, passkey?: PasskeyFlags | null): OwnerReport {
  if (targets.length !== reads.length) throw new Error('ownerReport: one read per target')
  const signer = address('SafeWebAuthnSharedSigner', registry)
  const chains: ChainOwners[] = targets.map((t, i) => {
    const read = reads[i]!
    if (read.kind !== 'safe') return { ...t, read }
    return { ...t, read, methods: methodsOf(read, recovery), passkey: read.owners.some((o) => isAddressEqual(o, signer)) }
  })
  const deployed = chains.filter((c): c is ChainOwners & { read: Extract<SafeRead, { kind: 'safe' }> } => c.read.kind === 'safe')
  const ref = deployed.find((c) => c.role === 'home') ?? deployed[0]
  const reference = ref ? { chainId: ref.chainId, owners: ref.read.owners, threshold: ref.read.threshold } : null
  const issues: OwnerIssue[] = []
  for (const c of chains) {
    if (c.read.kind === 'unread') {
      issues.push({ code: 'NOT_READ', chainId: c.chainId, error: c.read.error })
      continue
    }
    if (c.read.kind === 'none') {
      const planned = c.deployOwners
      if (reference && planned && planned !== 'current' && !same(planned, reference.owners)) {
        issues.push({ code: 'UNDEPLOYED_BEHIND', chainId: c.chainId, deployOwners: planned, reference: reference.owners })
      }
      continue
    }
    if (!c.methods!.ok) issues.push({ code: 'BELOW_MINIMUM', chainId: c.chainId, signing: c.methods!.signing, threshold: c.read.threshold.toString() })
    if (!isAddressEqual(c.read.guard, zeroAddress)) issues.push({ code: 'GUARD_SET', chainId: c.chainId, guard: c.read.guard })
    if (!reference || c === ref) continue
    if (!sameSet(c.read.owners, reference.owners)) issues.push({ code: 'OWNERS_DIFFER', chainId: c.chainId, owners: c.read.owners, reference: reference.owners })
    else if (!same(c.read.owners, reference.owners)) issues.push({ code: 'OWNER_ORDER_DIFFERS', chainId: c.chainId, owners: c.read.owners, reference: reference.owners })
    if (c.read.threshold !== reference.threshold) issues.push({ code: 'THRESHOLD_DIFFERS', chainId: c.chainId, threshold: c.read.threshold.toString(), reference: reference.threshold.toString() })
  }
  const unread = chains.some((c) => c.read.kind === 'unread')
  const meetsInvariant = !unread && deployed.length > 0 && deployed.every((c) => c.methods!.ok)
  const consistent = !unread && !issues.some((i) => i.code === 'OWNERS_DIFFER' || i.code === 'OWNER_ORDER_DIFFERS' || i.code === 'THRESHOLD_DIFFERS' || i.code === 'UNDEPLOYED_BEHIND')
  return { chains, reference, meetsInvariant, consistent, issues, passkeyRisk: passkeyRisk(passkey) }
}

/**
 * The same report as plain JSON (addresses lowercase, integers as decimal strings), for an API answer or the /ops page.
 * Per chain it carries what the /ops reading shows (owners, threshold, modules, methods) plus the account-level verdicts.
 */
export function ownerReportJson(r: OwnerReport) {
  const lower = (a: readonly Address[]) => a.map((x) => x.toLowerCase())
  return {
    meetsInvariant: r.meetsInvariant,
    consistent: r.consistent,
    passkeyRisk: r.passkeyRisk,
    reference: r.reference ? { chainId: r.reference.chainId, owners: lower(r.reference.owners), threshold: r.reference.threshold.toString() } : null,
    chains: r.chains.map((c) => ({
      chainId: c.chainId,
      address: c.safe.toLowerCase(),
      role: c.role,
      state: c.read.kind === 'safe' ? (c.methods!.ok ? 'ok' : 'below-minimum') : c.read.kind === 'none' ? 'not-deployed' : 'not-read',
      ...(c.read.kind === 'safe' ? { owners: lower(c.read.owners), threshold: c.read.threshold.toString(), modules: lower(c.read.modules), moreModules: c.read.moreModules, methods: c.methods } : {}),
    })),
    issues: r.issues.map((i) => JSON.parse(JSON.stringify(i, (_k, v) => (typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v) ? v.toLowerCase() : v))) as OwnerIssue),
  }
}

// ---- the backup and its proof of possession -----------------------------------------------------------------------------

/**
 * The text a backup owner signs (EIP-191 personal_sign) before it is added: it names the account and the backup, so a
 * proof made for one account is not one for another. `nonce` and `issuedAt` come from whoever checks the proof.
 */
export function backupOwnerChallenge(p: { account: Address; backup: Address; nonce: string; issuedAt: string }): string {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(p.nonce)) throw new Error('backupOwnerChallenge: nonce must be 8 to 128 url-safe characters')
  return `Mamoru backup owner\nAccount: ${getAddress(p.account)}\nBackup: ${getAddress(p.backup)}\nNonce: ${p.nonce}\nIssued at: ${p.issuedAt}`
}

/**
 * A signed challenge, from a recovery file (#492 `proveRecoveryFile`) or the owner's own wallet (EIP-191), or from a
 * second passkey (#496): `address` is then its SafeWebAuthnSignerProxy, `passkey` the key behind it, and `signature` the
 * WebAuthn data (`abi.encode(authenticatorData, clientDataFields, r, s)`) over the EIP-191 hash of the text.
 */
export type BackupProof = KeyBackupProof | PasskeyBackupProof
/** A backup with a key of its own (EIP-191 personal_sign). */
export type KeyBackupProof = { kind: 'recovery-file' | 'wallet'; address: Address; message: string; signature: Hex }
export type PasskeyBackupProof = { kind: 'passkey'; address: Address; message: string; signature: Hex; passkey: { x: Hex; y: Hex } }

/** A backup whose proof checked out. Only `verifyBackupProof` makes one. */
export type VerifiedBackup = { readonly kind: BackupProof['kind']; readonly address: Address; readonly verified: true }
/** #508: the backup a Safe on another chain adds to follow the home; its proof was checked when the home took it. Only `followerBackup` makes one. */
export type FollowerBackup = { readonly kind: 'follow'; readonly address: Address; readonly verified: true }

export type BackupRefusal = 'BAD_SIGNATURE' | 'WRONG_MESSAGE' | 'EXPIRED' | 'NOT_AN_OWNER_ADDRESS'

export class BackupOwnerError extends Error {
  constructor(
    readonly code: BackupRefusal | 'PLAN_REFUSED',
    message: string,
  ) {
    super(message)
    this.name = 'BackupOwnerError'
  }
}

/**
 * Checks a proof against the challenge the checker issued: the message is exactly `backupOwnerChallenge` for this account,
 * backup, nonce and time; it is not older than `maxAgeMs`; and the signature recovers to the backup. A contract wallet
 * (ERC-1271) does not pass: only an address with a key can be checked this way, or (#496) a second passkey's proxy,
 * whose address is computed here from the key the proof carries.
 */
export async function verifyBackupProof(
  proof: BackupProof,
  expect: { account: Address; nonce: string; issuedAt: string; now?: number; maxAgeMs?: number },
): Promise<VerifiedBackup> {
  const backup = getAddress(proof.address)
  if (isReserved(backup) || isAddressEqual(backup, expect.account)) throw new BackupOwnerError('NOT_AN_OWNER_ADDRESS', 'This address cannot be an owner of the account.')
  if (proof.message !== backupOwnerChallenge({ account: expect.account, backup, nonce: expect.nonce, issuedAt: expect.issuedAt })) {
    throw new BackupOwnerError('WRONG_MESSAGE', 'The signed text is not the one this account asked for.')
  }
  const issued = Date.parse(expect.issuedAt)
  const now = expect.now ?? Date.now()
  if (!Number.isFinite(issued) || now - issued > (expect.maxAgeMs ?? 10 * 60_000) || issued - now > 60_000) throw new BackupOwnerError('EXPIRED', 'That proof is too old. Sign again.')
  if (proof.kind === 'passkey') {
    // #496: the proxy of the key the proof names (the account's verifiers), and that key signed this text.
    if (!(await verifyPasskeyProof({ ...proof, address: backup }))) throw new BackupOwnerError('BAD_SIGNATURE', 'The passkey signature does not check out.')
    return { kind: proof.kind, address: backup, verified: true }
  }
  let signer: Address
  try {
    signer = await recoverMessageAddress({ message: proof.message, signature: proof.signature })
  } catch {
    throw new BackupOwnerError('BAD_SIGNATURE', 'The signature does not check out.')
  }
  if (!isAddressEqual(signer, backup)) throw new BackupOwnerError('BAD_SIGNATURE', 'The signature is not from this address.')
  return { kind: proof.kind, address: backup, verified: true }
}

const RESERVED = [zeroAddress, SENTINEL]
function isReserved(a: Address): boolean {
  return RESERVED.some((r) => isAddressEqual(r, a))
}

// ---- #493: the plan --------------------------------------------------------------------------------------------------

/** What one chain needs. */
export type BackupStep =
  /** Deployed, the passkey can sign: one Safe transaction to the Safe itself. `expectedOwners` is what getOwners returns after it (Safe puts a new owner first). */
  | { kind: 'add'; target: SafeTarget; tx: SafeTx; safeTxHash: Hex; expectedOwners: Address[] }
  /** The backup is already an owner here. */
  | { kind: 'present'; target: SafeTarget }
  /** Not deployed: nothing to sign now. Its deployment must add `intendedOwners` (#494), unless it already follows the home (`'current'`). */
  | { kind: 'record'; target: SafeTarget; intendedOwners: Address[]; followsHome: boolean }
  /** Nothing is sent here, and why. */
  | { kind: 'blocked'; target: SafeTarget; reason: 'NOT_READ' | 'GUARD_SET' | 'NO_PASSKEY_OWNER' | 'THRESHOLD_NOT_ONE' | 'BACKUP_IS_THIS_SAFE' }

export type BackupPlan = { backup: VerifiedBackup | FollowerBackup; steps: BackupStep[] }

/** The Safe transaction that adds `backup` as an owner and keeps the threshold at 1. A plain call from the Safe to itself. */
export function addOwnerTx(safe: Address, backup: Address, nonce: bigint): SafeTx {
  return { to: safe, value: 0n, data: encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [backup, 1n] }), operation: 0, nonce }
}

/**
 * #507: true only for the Safe transaction `addOwnerWithThreshold(backup, 1)` from `safe` to itself: a plain call, no
 * value, no refund, exactly that calldata and nothing after it. The relay (Worker and operator) sends nothing else on the
 * owner's behalf for a backup, so every other owner change, module, guard or transfer is refused by construction.
 */
export function isAddOwnerOnly(tx: SafeTx, safe: Address, backup: Address): boolean {
  if (!isAddressEqual(tx.to, safe) || tx.value !== 0n || tx.operation !== 0 || tx.refund !== undefined) return false
  const want = encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [getAddress(backup), 1n] })
  return tx.data.toLowerCase() === want.toLowerCase()
}

/** The owner set an add gives: Safe's OwnerManager puts a new owner first. */
export function ownersAfterAdd(owners: readonly Address[], backup: Address): Address[] {
  return [getAddress(backup), ...owners.map((o) => getAddress(o))]
}

/**
 * otto/mamoru#508: the owners a Safe holding `current` must add, in call order (`addOwnerWithThreshold(o, 1)` each), to
 * end with `target` in `target`'s order. Safe puts a new owner first, so the missing leading owners are added last-first.
 * Null when that cannot be reached by adding owners alone (`current` is not the tail of `target`).
 */
export function ownerAddsFor(target: readonly Address[], current: readonly Address[]): Address[] | null {
  const extra = target.length - current.length
  if (extra < 0 || !same(target.slice(extra), current)) return null
  return target.slice(0, extra).map((o) => getAddress(o) as Address).reverse()
}

// ---- #508: the account's other Safes follow the home ------------------------------------------------------------------

/**
 * Where a Safe of the account on another chain stands against the home's owners now (`home`, in `getOwners` order).
 * `behind`: exactly one owner add (`adds[0]`, the home's newest owner) gives it the home's set in the home's order. One
 * owner change at a time: a Safe further behind, or holding owners the home does not, is `diverged` and nothing is
 * relayed to it (fail closed).
 */
export type FollowerState =
  | { state: 'in-sync' }
  | { state: 'behind'; add: Address }
  /** otto/mamoru#594: exactly one owner more than the home, and the rest in the home's order: one removal brings it in line. */
  | { state: 'behind-remove'; remove: Address }
  | { state: 'diverged' }
  | { state: 'not-deployed' }
  | { state: 'unread'; error: string }

export function followerState(read: SafeRead, home: readonly Address[]): FollowerState {
  if (read.kind === 'none') return { state: 'not-deployed' }
  if (read.kind === 'unread') return { state: 'unread', error: read.error }
  if (same(read.owners, home)) return { state: 'in-sync' }
  const adds = ownerAddsFor(home, read.owners)
  if (adds?.length === 1) return { state: 'behind', add: adds[0]! }
  const removes = ownerRemovalFor(home, read.owners)
  return removes ? { state: 'behind-remove', remove: removes } : { state: 'diverged' }
}

// ---- otto/mamoru#594: removing an owner --------------------------------------------------------------------------------

/**
 * The owner whose removal turns `current` into `target` (same order), or null when one removal does not. Safe's
 * `removeOwner` unlinks the owner and keeps the others' order, so `current` minus that owner must equal `target`.
 */
export function ownerRemovalFor(target: readonly Address[], current: readonly Address[]): Address | null {
  if (current.length !== target.length + 1) return null
  for (let i = 0; i < current.length; i++) {
    if (same([...current.slice(0, i), ...current.slice(i + 1)], target)) return getAddress(current[i]!) as Address
  }
  return null
}

/** The owner before `owner` in Safe's linked list (`removeOwner`'s `prevOwner`): SENTINEL for the first. Null: not an owner. */
export function prevOwnerOf(owners: readonly Address[], owner: Address): Address | null {
  const i = owners.findIndex((o) => isAddressEqual(o, owner))
  if (i < 0) return null
  return i === 0 ? SENTINEL : (getAddress(owners[i - 1]!) as Address)
}

/** The owner set a removal gives: the same owners in the same order, without it. */
export function ownersAfterRemove(owners: readonly Address[], owner: Address): Address[] {
  return owners.filter((o) => !isAddressEqual(o, owner)).map((o) => getAddress(o) as Address)
}

/** The Safe transaction that removes `owner` (after `prev` in the list) and keeps the threshold at 1. A plain call from the Safe to itself. */
export function removeOwnerTx(safe: Address, prev: Address, owner: Address, nonce: bigint): SafeTx {
  return { to: safe, value: 0n, data: encodeFunctionData({ abi: safeAbi, functionName: 'removeOwner', args: [getAddress(prev), getAddress(owner), 1n] }), operation: 0, nonce }
}

/**
 * otto/mamoru#594: true only for the Safe transaction `removeOwner(prev, owner, 1)` from `safe` to itself: a plain call,
 * no value, no refund, exactly that calldata. The relay's allowlist for a removal, as `isAddOwnerOnly` is for an add.
 */
export function isRemoveOwnerOnly(tx: SafeTx, safe: Address, prev: Address, owner: Address): boolean {
  if (!isAddressEqual(tx.to, safe) || tx.value !== 0n || tx.operation !== 0 || tx.refund !== undefined) return false
  const want = encodeFunctionData({ abi: safeAbi, functionName: 'removeOwner', args: [getAddress(prev), getAddress(owner), 1n] })
  return tx.data.toLowerCase() === want.toLowerCase()
}

/** One owner change: an add (Safe puts the owner first) or a removal (after `prev` in the list). */
export type OwnerChange = { op: 'add'; owner: Address } | { op: 'remove'; owner: Address; prev: Address }

/** The relay's allowlist for either change. */
export function isOwnerChangeOnly(tx: SafeTx, safe: Address, change: OwnerChange): boolean {
  return change.op === 'add' ? isAddOwnerOnly(tx, safe, change.owner) : isRemoveOwnerOnly(tx, safe, change.prev, change.owner)
}

/** The owner set a change gives on a Safe holding `owners`. */
export function ownersAfterChange(owners: readonly Address[], change: Pick<OwnerChange, 'op' | 'owner'>): Address[] {
  return change.op === 'add' ? ownersAfterAdd(owners, change.owner) : ownersAfterRemove(owners, change.owner)
}

/** The change has run on a Safe holding `owners`: the owner is there after an add, gone after a removal. */
export function changeLanded(owners: readonly Address[], change: Pick<OwnerChange, 'op' | 'owner'>): boolean {
  const has = owners.some((o) => isAddressEqual(o, change.owner))
  return change.op === 'add' ? has : !has
}

export type RemoveStep =
  | { kind: 'remove'; target: SafeTarget; tx: SafeTx; safeTxHash: Hex; prev: Address; expectedOwners: Address[] }
  | { kind: 'absent'; target: SafeTarget }
  | { kind: 'blocked'; target: SafeTarget; reason: 'NOT_READ' | 'NOT_DEPLOYED' | 'GUARD_SET' | 'THRESHOLD_NOT_ONE' | 'NO_PASSKEY_OWNER' | 'PASSKEY_SIGNER' | 'LAST_OWNER' }

/**
 * otto/mamoru#594: the removal of `owner` on one Safe, from a fresh read. Never the owner that signs it (a passkey cannot
 * remove itself), never the last owner, only at threshold 1 and with the signer still an owner after it. Whether the
 * account keeps two methods is the caller's question (it knows the guardian and the other Safes); this is the Safe.
 * otto/mamoru#613: `approver` is the owner that signs when it is not the passkey the account was created with; that
 * passkey's shared signer can then be removed like any other owner (a stolen first passkey, removed by the second).
 */
export function planRemoveOwner(target: SafeTarget, read: SafeRead, owner: Address, registry: Registry = baseRegistry, approver?: Address): RemoveStep {
  const signer = approver ?? address('SafeWebAuthnSharedSigner', registry)
  if (isAddressEqual(owner, signer)) return { kind: 'blocked', target, reason: 'PASSKEY_SIGNER' }
  if (read.kind === 'unread') return { kind: 'blocked', target, reason: 'NOT_READ' }
  if (read.kind === 'none') return { kind: 'blocked', target, reason: 'NOT_DEPLOYED' }
  const prev = prevOwnerOf(read.owners, owner)
  if (!prev) return { kind: 'absent', target }
  if (!isAddressEqual(read.guard, zeroAddress)) return { kind: 'blocked', target, reason: 'GUARD_SET' }
  if (read.threshold !== 1n) return { kind: 'blocked', target, reason: 'THRESHOLD_NOT_ONE' }
  if (!read.owners.some((o) => isAddressEqual(o, signer))) return { kind: 'blocked', target, reason: 'NO_PASSKEY_OWNER' }
  if (read.owners.length < 2) return { kind: 'blocked', target, reason: 'LAST_OWNER' }
  const tx = removeOwnerTx(target.safe, prev, owner, read.nonce)
  return { kind: 'remove', target, tx, safeTxHash: safeTxHashOf(target.safe, target.chainId, tx), prev, expectedOwners: ownersAfterRemove(read.owners, owner) }
}

/**
 * #508: the backup a following Safe adds: the first owner of `intendedOwners` (the home's set once it took the backup,
 * Safe puts a new owner first). Its proof of possession was checked when the home took it; what a follower may add is
 * bounded by the plan (`expectedOwners` must equal `intendedOwners`), never by a proof of its own.
 */
export function followerBackup(intendedOwners: readonly Address[]): FollowerBackup {
  if (intendedOwners.length < 2) throw new BackupOwnerError('PLAN_REFUSED', 'a following Safe needs the home owner set with its backup')
  const backup = getAddress(intendedOwners[0]!) as Address
  if (isReserved(backup)) throw new BackupOwnerError('PLAN_REFUSED', 'the backup cannot be a reserved address')
  return { kind: 'follow', address: backup, verified: true }
}

/** Same owners in the same order (Safe `getOwners` order). */
export function sameOwners(a: readonly Address[], b: readonly Address[]): boolean {
  return same(a, b)
}

export function safeTxHashOf(safe: Address, chainId: number, tx: SafeTx): Hex {
  return hashTypedData(safeTxTypedData(safe, chainId, tx))
}

/**
 * One step per target. A chain the reads could not answer is `blocked` (planned again later), never guessed. Refuses the
 * whole plan only for a backup that is one of the account's own Safes or the passkey signer itself.
 * otto/mamoru#613: `approver` is an owner of one Safe (the same passkey may be another owner on the next one, its shared
 * signer here and its proxy there), so with it the plan takes one target.
 */
export function planBackupOwner(targets: readonly SafeTarget[], reads: readonly SafeRead[], backup: VerifiedBackup | FollowerBackup, registry: Registry = baseRegistry, approver?: Address): BackupPlan {
  if (!backup.verified) throw new BackupOwnerError('PLAN_REFUSED', 'the backup has no checked proof')
  if (targets.length !== reads.length) throw new Error('planBackupOwner: one read per target')
  if (approver && targets.length > 1) throw new Error('planBackupOwner: one target when the owner that signs is given')
  const shared = address('SafeWebAuthnSharedSigner', registry)
  // otto/mamoru#613: the owner that signs the add (the passkey the account was created with, unless another one approves).
  const signer = approver ?? shared
  if (isAddressEqual(backup.address, shared) || isReserved(backup.address)) throw new BackupOwnerError('PLAN_REFUSED', 'the backup cannot be the passkey signer')
  const steps = targets.map((target, i): BackupStep => {
    const read = reads[i]!
    if (isAddressEqual(target.safe, backup.address)) return { kind: 'blocked', target, reason: 'BACKUP_IS_THIS_SAFE' }
    if (read.kind === 'unread') return { kind: 'blocked', target, reason: 'NOT_READ' }
    if (read.kind === 'none') {
      const planned = target.deployOwners
      const follows = planned === 'current'
      const base = planned === 'current' || !planned ? null : planned
      return { kind: 'record', target, followsHome: follows, intendedOwners: base ? (base.some((o) => isAddressEqual(o, backup.address)) ? base : [backup.address, ...base]) : [] }
    }
    if (read.owners.some((o) => isAddressEqual(o, backup.address))) return { kind: 'present', target }
    if (!isAddressEqual(read.guard, zeroAddress)) return { kind: 'blocked', target, reason: 'GUARD_SET' }
    if (read.threshold !== 1n) return { kind: 'blocked', target, reason: 'THRESHOLD_NOT_ONE' }
    if (!read.owners.some((o) => isAddressEqual(o, signer))) return { kind: 'blocked', target, reason: 'NO_PASSKEY_OWNER' }
    const tx = addOwnerTx(target.safe, backup.address, read.nonce)
    return { kind: 'add', target, tx, safeTxHash: safeTxHashOf(target.safe, target.chainId, tx), expectedOwners: [backup.address, ...read.owners] }
  })
  if (steps.some((s) => s.kind === 'record' && !s.followsHome && !s.intendedOwners.length)) {
    // A Safe not deployed and no word on what it would be deployed with: say so rather than record an empty set.
    for (const [i, s] of steps.entries()) if (s.kind === 'record' && !s.followsHome && !s.intendedOwners.length) steps[i] = { kind: 'blocked', target: s.target, reason: 'NOT_READ' }
  }
  return { backup, steps }
}

// ---- running it ------------------------------------------------------------------------------------------------------

export type BackupDeps = {
  /** The passkey's Safe signature bytes for this step's safeTxHash (browser: signOwnerTx then browserOwnerSignature). */
  sign(step: Extract<BackupStep, { kind: 'add' }>): Promise<Hex>
  /** Sends execTransaction(step.tx, signature) on the step's chain and waits for it. Returns the transaction hash. */
  submit(step: Extract<BackupStep, { kind: 'add' }>, signature: Hex): Promise<Hex>
  /** Reads the target again (`readSafe` with that chain's client). */
  reread(target: SafeTarget): Promise<SafeRead>
  /** The owner closed the passkey prompt: stop asking for the chains after this one. */
  isCancel?(e: unknown): boolean
}

export type StepOutcome = { chainId: number; safe: Address } & (
  | { state: 'done'; txHash?: Hex; owners: Address[] }
  | { state: 'present' }
  | { state: 'recorded'; intendedOwners: Address[]; followsHome: boolean }
  | { state: 'blocked'; reason: Extract<BackupStep, { kind: 'blocked' }>['reason'] }
  | { state: 'failed'; stage: 'sign' | 'submit' | 'confirm'; error: string }
  | { state: 'cancelled' | 'skipped' }
)

export type BackupResult = {
  outcomes: StepOutcome[]
  /** Every chain read again after the run. */
  report: OwnerReport
  /** Every deployed chain holds the backup and nothing was blocked: planning again would find nothing to do. */
  complete: boolean
  /** What chains not deployed yet must be deployed with (#494). Empty when there is none or they follow the home. */
  intents: { chainId: number; safe: Address; owners: Address[] }[]
}

const msg = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]! : String(e))

/**
 * Runs a plan one chain at a time, home first. Each chain's failure is recorded and the next chain still runs, so one RPC
 * or relayer failing does not hold the others back; a cancelled passkey prompt stops the chains after it (the owner said
 * no). Before calling a failure a failure, the chain is read again: a transaction that landed although its sender saw an
 * error counts as done. Nothing here retries on its own; planning again from fresh reads retries what is left.
 */
export async function runBackupPlan(plan: BackupPlan, deps: BackupDeps, registry: Registry = baseRegistry): Promise<BackupResult> {
  // Home first; otherwise the plan's order. Outcomes come back in the plan's order (one account may hold two Safes on one chain).
  const order = plan.steps.map((step, i) => ({ step, i })).sort((a, b) => (a.step.target.role === 'home' ? 0 : 1) - (b.step.target.role === 'home' ? 0 : 1) || a.i - b.i)
  const outcomes: StepOutcome[] = new Array(plan.steps.length)
  let stopped = false
  for (const { step, i } of order) {
    const at = { chainId: step.target.chainId, safe: step.target.safe }
    if (step.kind === 'present') outcomes[i] = { ...at, state: 'present' }
    else if (step.kind === 'record') outcomes[i] = { ...at, state: 'recorded', intendedOwners: step.intendedOwners, followsHome: step.followsHome }
    else if (step.kind === 'blocked') outcomes[i] = { ...at, state: 'blocked', reason: step.reason }
    else if (stopped) outcomes[i] = { ...at, state: 'skipped' }
    else {
      let stage: 'sign' | 'submit' | 'confirm' = 'sign'
      try {
        const signature = await deps.sign(step)
        stage = 'submit'
        const txHash = await deps.submit(step, signature)
        stage = 'confirm'
        const after = await deps.reread(step.target)
        if (after.kind !== 'safe' || !after.owners.some((o) => isAddressEqual(o, plan.backup.address))) throw new Error('the transaction was sent but the backup is not an owner on chain')
        outcomes[i] = { ...at, state: 'done', txHash, owners: after.owners }
      } catch (e) {
        if (stage === 'sign' && deps.isCancel?.(e)) {
          outcomes[i] = { ...at, state: 'cancelled' }
          stopped = true
          continue
        }
        // Landed anyway (a sender that timed out after broadcasting, a lost receipt): the chain says what happened.
        const after = stage === 'sign' ? null : await deps.reread(step.target).catch(() => null)
        if (after?.kind === 'safe' && after.owners.some((o) => isAddressEqual(o, plan.backup.address))) outcomes[i] = { ...at, state: 'done', owners: after.owners }
        else outcomes[i] = { ...at, state: 'failed', stage, error: msg(e) }
      }
    }
  }
  const targets = plan.steps.map((s) => s.target)
  const reads = await Promise.all(targets.map((t) => deps.reread(t).catch((e): SafeRead => ({ kind: 'unread', error: msg(e) }))))
  const report = ownerReport(targets, reads, registry)
  const complete = reads.every((r) => r.kind === 'none' || (r.kind === 'safe' && r.owners.some((o) => isAddressEqual(o, plan.backup.address)))) && !outcomes.some((o) => o.state === 'blocked')
  const intents = plan.steps.flatMap((s) => (s.kind === 'record' && !s.followsHome ? [{ chainId: s.target.chainId, safe: s.target.safe, owners: s.intendedOwners }] : []))
  return { outcomes, report, complete, intents }
}

/**
 * #494, the deployment side: the owner Safe transaction a Safe not deployed yet must run right after its deployment so it
 * gets the account's owner set. Nonce 0, so it is only valid as that Safe's first transaction; its hash is computable
 * now, so the passkey can sign it now, before anything is deployed. Returns nothing when deploying with `deployOwners`
 * already gives `owners`.
 */
export function deploymentOwnerTxs(target: SafeTarget, owners: readonly Address[]): { tx: SafeTx; safeTxHash: Hex; adds: Address }[] {
  const base = target.deployOwners
  if (base === 'current' || !base) return []
  // Safe puts each added owner first, so only a set that ends with the deployed owners can be reached in order by adds.
  if (owners.length < base.length || !same(owners.slice(owners.length - base.length), base)) throw new Error('deploymentOwnerTxs: the owner set must end with the owners the Safe is deployed with')
  const missing = owners.slice(0, owners.length - base.length)
  // Added last-first, so getOwners ends in `owners`' order.
  return [...missing].reverse().map((o, i) => {
    const tx = addOwnerTx(target.safe, o, BigInt(i))
    return { tx, safeTxHash: safeTxHashOf(target.safe, target.chainId, tx), adds: o }
  })
}
