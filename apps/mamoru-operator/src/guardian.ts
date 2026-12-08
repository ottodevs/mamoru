// otto/mamoru#512: the relay of the two owner-signed Safe transactions the recovery file's guardian needs on one chain.
//
// - setup: `enableModule(SocialRecoveryModule)` (left out when already enabled) + `addGuardianWithThreshold(file, 1)`,
//   one Safe transaction (`guardianSetupTx`), signed by the live passkey. The owners do not change: the recovery file is a
//   guardian of Candide's 7-day module, never an owner, so whoever steals it only opens a recovery the passkey can cancel.
// - cancel: `cancelRecovery()` on the module (`cancelRecoveryTx`), signed by the live passkey, while a recovery waits.
//
// Same rules as the backup-owner relay (#507): the Worker checked the file's proof of possession against a nonce it issued
// before it asks for a setup; this side never takes a transaction from the caller. It reads the Safe and the module,
// builds the one transaction, holds it for a few minutes under a prepare id, and on submit sends exactly that with the
// passkey's signature over its hash. Every answer about the guardian is read from chain.
import { randomBytes } from 'node:crypto'
import { decodeFunctionResult, getAddress, isAddress, isAddressEqual, toHex, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { address, safeAbi, type Registry } from '@mamoru/registry'
import { browserOwnerSignature, verifyOwnerSignature } from '@mamoru/account/live'
import { execTransactionData, type SafeTx } from '@mamoru/account/safe'
import { BackupOwnerError, safeTxHashOf, SENTINEL, verifyBackupProof, type BackupProof, type SafeTarget } from '@mamoru/account/backup-owner'
import {
  cancelRecoveryTx,
  guardianStatusJson,
  isCancelRecoveryOnly,
  isGuardianSetupOnly,
  planGuardian,
  readGuardian,
  recoveryModule,
  type GuardianClient,
  type GuardianRead,
  type GuardianStatusJson,
} from '@mamoru/account/guardian'
import { BackupOwnerRefusal, executed } from './backup-owner.ts'

/** keccak256("fallback_manager.handler.address"): where a Safe keeps its fallback handler. */
export const SAFE_FALLBACK_HANDLER_SLOT = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5' as Hex

/** How long a prepared guardian setup or cancel can be signed. */
export const GUARDIAN_PREPARE_TTL_MS = 5 * 60_000
/** Prepared transactions held at once, across accounts. */
export const GUARDIAN_MAX_PREPARED = 200
/** How old the recovery file's proof may be when a setup prepare checks it again (the Worker's challenge lives as long). */
export const GUARDIAN_PROOF_MAX_AGE_MS = 10 * 60_000

function refuse(status: number, code: string, message: string): never {
  throw new BackupOwnerRefusal(status, code, message)
}

export type GuardianAction = 'setup' | 'cancel'

/** A setup prepare body (from the Worker): the file's address, its signed challenge, the nonce and time the Worker issued. */
export type GuardianPrepareBody = { guardian?: unknown; proof?: unknown; nonce?: unknown; issuedAt?: unknown }

export type GuardianToSign = {
  prepareId: string
  action: GuardianAction
  safe: Address
  chainId: number
  safeTxHash: Hex
  /** The whole Safe transaction, so the Worker and the browser can rebuild the hash and check what it does. */
  tx: { to: Address; value: '0'; data: Hex; operation: 0 | 1; nonce: string }
  /** setup only: the file's address, and whether the transaction also enables the module. */
  guardian?: Address
  enables?: boolean
  expiresAt: string
}

export type GuardianDone = { state: 'done'; action: GuardianAction; chainId: number; safe: Address; status: GuardianStatusJson; txHash?: Hex }

type Prepared = { prepareId: string; action: GuardianAction; accountKey: string; safe: Address; guardian: Address | null; tx: SafeTx; safeTxHash: Hex; expires: number }

export type GuardianRelayDeps = {
  chainId: number
  registry: Registry
  client: PublicClient
  relayer: () => Address
  send: (tx: { to: Address; data: Hex }) => Promise<{ hash: Hex; receipt: TransactionReceipt }>
  now?: () => number
}

export type GuardianAccount = { accountKey: string; safe: Address; webauthn: { x: bigint; y: bigint } }

/** The guardian of a setup: a plain address that is not reserved, the Safe, the module or the passkey signer. */
export function parseGuardian(raw: unknown, safe: Address, registry: Registry): Address {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) refuse(400, 'BAD_REQUEST', 'the guardian is not an address')
  const g = getAddress(raw as string)
  const bad = ['0x0000000000000000000000000000000000000000', SENTINEL, safe, recoveryModule(registry), address('SafeWebAuthnSharedSigner', registry)] as Address[]
  if (bad.some((b) => isAddressEqual(b, g))) refuse(400, 'GUARDIAN_NOT_ALLOWED', 'this address cannot be the guardian of the account')
  return g
}

const safeOf = (r: GuardianRead) => (r.kind === 'safe' ? r : null)

/** The setup landed: the module is on and the file is the one guardian, threshold 1. */
const setupHolds = (r: GuardianRead, guardian: Address) => r.kind === 'safe' && r.moduleEnabled && r.guardianThreshold === 1n && r.guardians.length === 1 && isAddressEqual(r.guardians[0]!, guardian)

/** One chain's relay. The Operator decides first whether the account may take a guardian (`guardianGate`). */
export class GuardianRelay {
  private readonly prepared = new Map<string, Prepared>()
  private readonly now: () => number

  constructor(private readonly deps: GuardianRelayDeps) {
    this.now = deps.now ?? Date.now
  }

  private read(safe: Address): Promise<GuardianRead> {
    return readGuardian(this.deps.client as unknown as GuardianClient, safe, this.deps.registry)
  }

  /** The guardian state of the account's Safe on this chain, read now. */
  async status(account: GuardianAccount): Promise<GuardianStatusJson> {
    return guardianStatusJson(this.deps.chainId, account.safe, await this.read(account.safe))
  }

  async prepareSetup(account: GuardianAccount, body: GuardianPrepareBody): Promise<GuardianToSign> {
    const guardian = parseGuardian(body?.guardian, account.safe, this.deps.registry)
    const read = await this.read(account.safe)
    if (read.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    if (read.kind === 'none') refuse(409, 'GUARDIAN_SAFE_NOT_DEPLOYED', 'this Safe is not created yet: nothing to sign here')
    await this.checkProof(account.safe, guardian, body)
    const target: SafeTarget = { chainId: this.deps.chainId, safe: account.safe, role: 'home' }
    const [step] = planGuardian([target], [read], guardian, this.deps.registry)
    if (!step || step.kind === 'present') refuse(409, 'GUARDIAN_PRESENT', 'this recovery file is already the guardian here')
    if (step!.kind === 'blocked') refuse(409, 'GUARDIAN_BLOCKED', `nothing can be set up here (${step!.reason})`)
    if (step!.kind !== 'setup') refuse(409, 'GUARDIAN_BLOCKED', 'nothing can be set up here')
    const setup = step as Extract<typeof step, { kind: 'setup' }>
    if (!isGuardianSetupOnly(setup.tx, account.safe, guardian, this.deps.registry)) throw new Error('guardian: the planned transaction is not the setup alone')
    return this.hold(account, 'setup', guardian, setup.tx, setup.safeTxHash, { guardian, enables: setup.enables })
  }

  async prepareCancel(account: GuardianAccount): Promise<GuardianToSign> {
    const read = await this.read(account.safe)
    if (read.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    const r = safeOf(read)
    if (!r || !r.request) refuse(409, 'NO_RECOVERY_PENDING', 'no recovery is waiting on this account')
    const tx = cancelRecoveryTx(r!.nonce, this.deps.registry)
    return this.hold(account, 'cancel', null, tx, safeTxHashOf(account.safe, this.deps.chainId, tx), {})
  }

  private hold(account: GuardianAccount, action: GuardianAction, guardian: Address | null, tx: SafeTx, safeTxHash: Hex, extra: Pick<GuardianToSign, 'guardian' | 'enables'>): GuardianToSign {
    this.sweep()
    if (this.prepared.size >= GUARDIAN_MAX_PREPARED) refuse(503, 'GUARDIAN_BUSY', 'too many approvals are waiting, try again in a minute')
    // One open prepare per account: a new one replaces the old (same Safe nonce, the old signature would be stale anyway).
    for (const [id, p] of this.prepared) if (p.accountKey === account.accountKey) this.prepared.delete(id)
    const prepareId = toHex(randomBytes(16)).slice(2)
    const expires = this.now() + GUARDIAN_PREPARE_TTL_MS
    this.prepared.set(prepareId, { prepareId, action, accountKey: account.accountKey, safe: account.safe, guardian, tx, safeTxHash, expires })
    return {
      prepareId,
      action,
      safe: account.safe,
      chainId: this.deps.chainId,
      safeTxHash,
      tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
      ...extra,
      expiresAt: new Date(expires).toISOString(),
    }
  }

  /** Sends the held transaction of `action` with the passkey's signature over its hash. */
  /**
   * `onSend` runs right before the transaction is broadcast, with the guardian and the Safe nonce it spends: from that
   * moment the setup may land whatever the send answers, so the caller records it (fail closed) before it can.
   */
  async submit(account: GuardianAccount, action: GuardianAction, body: OwnerSignature, onSend?: (p: { guardian: Address | null; nonce: bigint }) => void): Promise<GuardianDone> {
    const p = body && typeof body.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
    if (!p || p.accountKey !== account.accountKey || p.action !== action || !isAddressEqual(p.safe, account.safe)) refuse(404, 'PREPARE_NOT_FOUND', 'that approval is not known, tap again')
    const held = p!
    // Single use: whatever happens next, this prepare is gone.
    this.prepared.delete(held.prepareId)
    if (held.expires < this.now()) refuse(410, 'PREPARE_EXPIRED', 'that approval expired, tap again')
    const same = action === 'setup' ? isGuardianSetupOnly(held.tx, account.safe, held.guardian!, this.deps.registry) : isCancelRecoveryOnly(held.tx, this.deps.registry)
    if (!same || safeTxHashOf(account.safe, this.deps.chainId, held.tx) !== held.safeTxHash) throw new Error('guardian: the held transaction changed')
    let signature: Hex
    try {
      signature = browserOwnerSignature(body, held.safeTxHash, this.deps.registry)
    } catch {
      refuse(400, 'BAD_SIGNATURE', 'the passkey signature could not be read')
    }
    // The passkey's own check must say yes, or nothing is sent.
    if (!(await verifyOwnerSignature(signature!, held.safeTxHash, account.webauthn, this.deps.registry))) refuse(400, 'BAD_SIGNATURE', 'the passkey signature does not match this account and transaction')
    const before = safeOf(await this.read(account.safe))
    if (!before) refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was sent, try again in a minute')
    if (action === 'setup' && setupHolds(before!, held.guardian!)) return this.done(action, account, before!)
    if (action === 'cancel' && !before!.request) return this.done(action, account, before!)
    if (before!.nonce !== held.tx.nonce) refuse(409, 'GUARDIAN_STALE', 'your Safe changed since this was prepared, tap again')
    const exec = execTransactionData(held.tx, signature!)
    await this.simulate(account.safe, exec)
    let sent: { hash: Hex; receipt: TransactionReceipt } | null = null
    onSend?.({ guardian: held.guardian, nonce: held.tx.nonce })
    try {
      sent = await this.deps.send({ to: account.safe, data: exec })
    } catch (e) {
      // A send that errored may still have landed: the chain decides.
      console.error(`[guardian] ${account.accountKey.slice(0, 8)} ${action} send:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
    }
    const after = await this.read(account.safe)
    const r = safeOf(after)
    // A cancel landed when no request waits, or when its receipt shows the Safe ran this exact hash (a new request may have
    // started right after it: that one is the next to cancel, and the status below shows it).
    const ran = !!sent && executed(sent.receipt, account.safe, held.safeTxHash)
    const landed = !!r && (action === 'setup' ? setupHolds(r, held.guardian!) : !r.request || ran)
    if (!landed) refuse(502, 'GUARDIAN_SEND_FAILED', action === 'setup' ? 'setting up your recovery file did not go through; nothing changed, try again' : 'the cancel did not go through; the recovery still waits, try again now')
    if (sent && !ran) console.error(`[guardian] ${account.accountKey.slice(0, 8)} ${action} state on chain but no ExecutionSuccess for ${held.safeTxHash} in ${sent.hash}`)
    return this.done(action, account, r!, sent?.hash)
  }

  private done(action: GuardianAction, account: GuardianAccount, r: GuardianRead, txHash?: Hex): GuardianDone {
    return { state: 'done', action, chainId: this.deps.chainId, safe: account.safe, status: guardianStatusJson(this.deps.chainId, account.safe, r), ...(txHash ? { txHash } : {}) }
  }

  /**
   * A Safe guardian, read from chain here: it has code, answers getOwners/getThreshold as a Safe (threshold at least 1,
   * at most its owners), the account's own Safe is not one of its owners (the account would guard itself), and a fallback
   * handler is set (Safe v1.3+ answers ERC-1271 `isValidSignature` only through its CompatibilityFallbackHandler; the
   * module checks a contract guardian's signature with OpenZeppelin SignatureChecker, which needs it).
   */
  private async checkSafeGuardian(safe: Address, guardian: Address): Promise<void> {
    const client = this.deps.client
    let code: Hex | undefined
    let owners: readonly Address[]
    let threshold: bigint
    let handler: Hex | undefined
    try {
      code = await client.getCode({ address: guardian })
    } catch {
      refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'that address could not be read just now: nothing was prepared, try again in a minute')
    }
    if (!code || code === '0x') refuse(400, 'GUARDIAN_NOT_A_SAFE', 'that address is not a Safe on Base: there is no contract there')
    try {
      ;[owners, threshold] = await Promise.all([
        client.readContract({ address: guardian, abi: safeAbi, functionName: 'getOwners' }) as Promise<readonly Address[]>,
        client.readContract({ address: guardian, abi: safeAbi, functionName: 'getThreshold' }) as Promise<bigint>,
      ])
    } catch {
      refuse(400, 'GUARDIAN_NOT_A_SAFE', 'that address is not a Safe on Base: it does not answer as one')
    }
    if (owners!.length === 0 || threshold! < 1n || threshold! > BigInt(owners!.length)) refuse(400, 'GUARDIAN_NOT_A_SAFE', 'that Safe has no usable owners and threshold')
    if (owners!.some((o) => isAddressEqual(o, safe))) refuse(400, 'GUARDIAN_NOT_ALLOWED', 'your own account cannot sign for its guardian')
    try {
      handler = await client.getStorageAt({ address: guardian, slot: SAFE_FALLBACK_HANDLER_SLOT })
    } catch {
      refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'that address could not be read just now: nothing was prepared, try again in a minute')
    }
    if (!handler || BigInt(handler) === 0n) refuse(400, 'GUARDIAN_NO_ERC1271', 'that Safe cannot confirm signatures (no fallback handler): set one in the Safe, or use another Safe')
  }

  /** The file's proof again: the exact challenge for this Safe, recent, signed by the file's key. A wallet is an owner, never this. */
  private async checkProof(safe: Address, guardian: Address, body: GuardianPrepareBody): Promise<void> {
    const p = body?.proof as BackupProof | { kind?: unknown } | undefined
    // Security panel round 2: a Safe the owner trusts (a multisig of people they choose) as guardian. It cannot sign a
    // challenge in minutes, so instead its contract is checked on this chain: a Safe that can answer ERC-1271.
    if (p && typeof p === 'object' && p.kind === 'safe') return this.checkSafeGuardian(safe, guardian)
    if (!p || typeof p !== 'object' || !('message' in p) || typeof body.nonce !== 'string' || typeof body.issuedAt !== 'string' || typeof p.message !== 'string' || typeof p.signature !== 'string' || typeof p.address !== 'string') {
      refuse(400, 'GUARDIAN_PROOF_MISSING', 'the recovery file has no proof')
    }
    if (!isAddress(p.address, { strict: false }) || !isAddressEqual(getAddress(p.address), guardian) || p.kind !== 'recovery-file') refuse(400, 'GUARDIAN_PROOF_MISMATCH', 'the proof is not for this recovery file')
    try {
      await verifyBackupProof(p, { account: safe, nonce: body.nonce as string, issuedAt: body.issuedAt as string, now: this.now(), maxAgeMs: GUARDIAN_PROOF_MAX_AGE_MS })
    } catch (e) {
      if (e instanceof BackupOwnerError) refuse(400, `GUARDIAN_PROOF_${e.code}`, e.message)
      refuse(400, 'GUARDIAN_PROOF_MISMATCH', 'the proof does not check out')
    }
  }

  /** execTransaction must return true when the relayer calls it now; a revert or false refuses before anything is paid. */
  private async simulate(safe: Address, data: Hex): Promise<void> {
    let ok = false
    try {
      const r = await this.deps.client.call({ account: this.deps.relayer(), to: safe, data })
      ok = !!r.data && (decodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', data: r.data }) as boolean) === true
    } catch {
      ok = false
    }
    if (!ok) refuse(400, 'GUARDIAN_SIMULATION_FAILED', 'your Safe would not accept this signature now: nothing was sent')
  }

  private sweep(): void {
    const t = this.now()
    for (const [id, p] of this.prepared) if (p.expires < t) this.prepared.delete(id)
  }

  /** Test hook: how many prepares are held. */
  held(): number {
    return this.prepared.size
  }
}
