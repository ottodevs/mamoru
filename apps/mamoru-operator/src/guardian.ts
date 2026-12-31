// otto/mamoru#512: the relay of the two owner-signed Safe transactions the recovery file's guardian needs on one chain.
//
// - setup: `enableModule(SocialRecoveryModule)` (left out when already enabled) + `addGuardianWithThreshold(file, 1)`,
//   one Safe transaction (`guardianChangeTx`), signed by the live passkey. The owners do not change: the recovery file is a
//   guardian of Candide's module, never an owner, so whoever steals it only opens a recovery the passkey can cancel. An
//   account with an earlier deployment of the module on (another wait) moves to the one of new set-ups in the same
//   transaction, its guardians with it (otto/mamoru#615).
// - cancel: `cancelRecovery()` on the module (`cancelRecoveryTx`), signed by the live passkey, while a recovery waits.
// - close: the same transaction for a recovery that was signed and never landed. The relayer sends the file's request and the cancel in
//   one transaction, so what the file signed can never be used again (spec 018 RC-28). When somebody sent that request
//   first its call fails, and the cancel takes out the one that is there.
//
// Same rules as the backup-owner relay (#507): the Worker checked the file's proof of possession against a nonce it issued
// before it asks for a setup; this side never takes a transaction from the caller. It reads the Safe and the module,
// builds the one transaction, holds it under a prepare id (a setup for half an hour, a cancel or a removal for a few
// minutes), and on submit sends exactly that with the passkey's signature over its hash. Every answer about the guardian is read from chain.
import { randomBytes } from 'node:crypto'
import { getAddress, isAddress, isAddressEqual, keccak256, pad, toHex, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { address, safeAbi, type Registry } from '@mamoru/registry'
import { approvalSignature, verifyApproval, type ApprovingSigner } from '@mamoru/account/passkey-owner'
import { createSignerTx, execCall, resolveApprover, signerFactoryReady, signerSeen, UNREAD, type Approver } from './approver.ts'
import { accountSafe, type AccountSafeJson, type SafeChainId, type SafeRole } from '@mamoru/account/guardian/every-safe'
import { execTransactionData, type SafeTx } from '@mamoru/account/safe'
import { BackupOwnerError, safeTxHashOf, SENTINEL, verifyBackupProof, type BackupProof, type SafeTarget } from '@mamoru/account/backup-owner'
import {
  cancelRecoveryTx,
  GuardianError,
  guardianFollow,
  guardianStatusJson,
  guardianMethods,
  inPower,
  isCancelRecoveryOnly,
  isGuardianChangeOnly,
  isRevokeGuardianOnly,
  prevGuardianOf,
  revokeGuardianTx,
  planGuardian,
  longerModule,
  preparedModule,
  readGuardian,
  recoveryModule,
  recoveryModules,
  recoveryWaits,
  type GuardianChange,
  type GuardianClient,
  type GuardianFollow,
  type GuardianRead,
  type GuardianStatusJson,
  type GuardianStep,
  type RecoveryRequest,
} from '@mamoru/account/guardian'
import { readTeamSafe, teamKeys, teamOf, teamPeople, teamSafeAt, type TeamSafe } from '@mamoru/account/team-safe'
import { guardiansThatCount } from '@mamoru/account/security'
import type { TeamSafeReads } from './team-safe.ts'
import { within } from './recovery-witnesses.ts'
import { BackupOwnerRefusal, executed } from './backup-owner.ts'
import { logErr, shortAddress } from './metrics.ts'

/** keccak256("fallback_manager.handler.address"): where a Safe keeps its fallback handler. */
export const SAFE_FALLBACK_HANDLER_SLOT = '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5' as Hex

/** keccak256 of SafeProxy runtime code: 1.4.1, and 1.3.0 (both its factories), read from the factories on Base. */
export const SAFE_PROXY_CODEHASHES: readonly Hex[] = ['0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c', '0xb89c1b3bdf2cf8827818646bce9a8f6e372885f8c55e5c07acbd307cb133b000']
/** Safe singletons (L2 and L1) of 1.4.1 and 1.3.0 (canonical and EIP-155 deployments), with code on Base. */
export const SAFE_SINGLETONS: readonly Address[] = [
  '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762',
  '0x41675C099F32341bf84BFc5382aF534df5C7461a',
  '0x3E5c63644E683549055b9Be8653de26E0B4CD36E',
  '0xfb1bffC9d739B8D520DaF37dF666da4C687191EA',
  '0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552',
  '0x69f4D1788e39c87893C980c06EdF4b7f686e2938',
]
/** CompatibilityFallbackHandler 1.4.1 and 1.3.0 (canonical and EIP-155), with code on Base. */
export const COMPAT_FALLBACK_HANDLERS: readonly Address[] = ['0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99', '0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4', '0x017062a1dE2FE6b99BE3d9d37841FeD19F573804']

/** How long a prepared cancel or removal can be signed and sent. */
export const GUARDIAN_PREPARE_TTL_MS = 5 * 60_000
/** A setup's: the owner approves it, then downloads the recovery file and opens it again with its password, and only then is it sent. */
export const GUARDIAN_SETUP_TTL_MS = 30 * 60_000
/**
 * 200 accounts can have a setup held at once, and 200 a removal. Cancels and closes have no such limit, on purpose: nobody else's approvals keep an
 * owner from one. Each prepare looks at all that is held, which is meant for some hundreds of accounts (otto/mamoru#642).
 */
export const GUARDIAN_MAX_PREPARED = 200
/**
 * What one account can have held: setups, removals, and cancels for each recovery module. The nonce of a cancel is the Safe's as read
 * here and never what somebody asks for, so in its five minutes there are a few different ones at most.
 */
export const GUARDIAN_MAX_OWN = 8
/** How old the recovery file's proof may be when a setup prepare checks it again (the Worker's challenge lives as long). */
export const GUARDIAN_PROOF_MAX_AGE_MS = 10 * 60_000

function refuse(status: number, code: string, message: string, txHash?: Hex, undone?: true): never {
  throw new BackupOwnerRefusal(status, code, message, txHash, undone)
}

const RECOVERY_WAITS = 'a recovery is waiting on this account: cancel it first'
const NOT_KNOWN = 'that approval is not held any more: approve again'
const KEPT = 'recovery is turned off on your account, and it still keeps a guardian that Mamoru does not know: turned on, that one could start a recovery. Nothing was prepared. Contact support'
const SIGNED = 'this recovery file signed a recovery that never started, and set up again it still could: make a new recovery file'
const SIGNED_ENDED = 'a recovery that this recovery file signed was ended a short while ago, and that is not final yet: try again in half an hour, or make a new recovery file'
export const NOT_WAITING = 'nothing was cancelled: no recovery waits there, by what was read just now. If your account still shows one, cancel it again in a minute'
/** Of what a file signed before, with no record any more: only that file stopping being a guardian ends it. */
export const SIGNED_AND_NOT_KEPT = 'a recovery that this recovery file signed before may still start on this Safe, and it cannot be closed here: make a new recovery file'
export const NOTHING_TO_CLOSE = 'no signed recovery can start on this Safe now: there is nothing to close'
const ANOTHER_WAITS = 'another recovery waits on this account now: look at your account again and cancel that one'
const STALE = 'your Safe is not as it was when this was prepared: approve again'
export const NOT_OFFERED = "the team's Safe is not offered as a guardian"

/**
 * What stops a send once its approval is spent and before the Safe's transaction leaves: the same reason, without what it says to do, and
 * that the signature is no use any more. An error with no code of its own is told as a send that failed, and is in the log.
 */
function spent(e: unknown): never {
  const { status, code } = (e ?? {}) as { status?: unknown; code?: unknown }
  const known = e instanceof Error && typeof status === 'number' && typeof code === 'string'
  if (!known) console.error('[guardian] stopped after its approval was spent:', e instanceof Error ? e.message.split('\n')[0] : String(e))
  const why = known ? e.message.replace(/(?:[:;,] nothing (?:was sent|changed))?(?:[:;,] (?:then )?(?:try|approve) again(?: in a minute| later)?)?$/, '') : 'this could not be finished'
  return refuse(known ? (status as number) : 502, known ? (code as string) : 'GUARDIAN_SEND_FAILED', `${why}. This was not sent, and the approval is used up: approve again`)
}

/** What pays for a send said no before anything was signed, and says why: trying again now would only get the same. */
const refusedToPay = (e: unknown): boolean => String((e as { code?: unknown } | null)?.code).startsWith('BRIDGE_')

/** RC-26: what an owner signed to stop a recovery never left, with no refusal that says why: ops is told. Whoever refuses one tells ops itself. */
const notStopped = (safe: Address, chainId: number, what: string, e: unknown): void => logErr(`[alert] ${what} on ${shortAddress(safe)} chain ${chainId} was not sent, and its owner has to approve it again:`, e)

/** otto/mamoru#594: 'remove' revokes the recovery file on the module, signed by the passkey. */
/**
 * otto/mamoru#613: most gas a change of the guardians may take on Ethereum, with the 30 % the relayer adds to the estimate. On a fork the
 * file alone is 248k, and the file and the team's Safe with a move to another module 309k: more than an owner's there may.
 */
export const GUARDIAN_CHANGE_GAS = 500_000n

export type GuardianAction = 'setup' | 'cancel' | 'remove' | 'close'

/** What the home's operator asks of the one of another network, for the account's Safe there. */
export type GuardianPhase = 'prepare' | 'submit' | `${'remove' | 'cancel' | 'close'}${'/prepare' | ''}`

/** A recovery that the file signed and that never landed: on which module and with which of its nonces, and the call that asks for it. */
export type Closing = { /** The attempt it is of (`RecoveryRecord.challenge`): what a close was prepared for is not sent for another one. */ challenge: string; module: Address; recoveryNonce: bigint; guardian: Address; /** It goes right before the cancel. One that somebody sent first fails, and the cancel runs all the same. */ request: (guardians: readonly Address[]) => { to: Address; data: Hex; mayFail: true }; /** What is said when it cannot be closed. */ nothing: string }

/**
 * A setup prepare body (from the Worker): the file's address, its signed challenge, the nonce and time the Worker issued.
 * `team: true` (otto/mamoru#615) asks for the team's Safe, with the file or alone, by name: its address is this side's own.
 */
export type GuardianPrepareBody = { guardian?: unknown; proof?: unknown; nonce?: unknown; issuedAt?: unknown; team?: unknown; /** otto/mamoru#613: another Safe of the account, which takes the home's guardians. */ chainId?: unknown; /** Which one, where it has two (Monad). */ safe?: unknown }

/** What a setup was asked for: the recovery file (or a Safe the owner trusts), the team's Safe, or the file and the team. `proof`: what was checked of the first. */
export type GuardianAsked = { file: Address | null; team: Address | null; proof: 'file' | 'safe' | null }

export type GuardianToSign = {
  prepareId: string
  action: GuardianAction
  safe: Address
  chainId: number
  safeTxHash: Hex
  /** The whole Safe transaction, so the Worker and the browser can rebuild the hash and check what it does. */
  tx: { to: Address; value: '0'; data: Hex; operation: 0 | 1; nonce: string }
  /**
   * setup only: the file's address, every guardian the transaction adds (the file, and with `from` the ones the account
   * already has), whether it also enables the module, and the module the account leaves with it.
   */
  guardian?: Address
  guardians?: Address[]
  enables?: boolean
  from?: GuardianChange['from']
  /** The recovery module the transaction is about, and the wait it fixes, in seconds, from its code. */
  module?: Address
  waitSeconds?: number
  /** cancel only: the unix second at which the recovery it stops could end, as read for it: the owner is shown one, and it must be this. */
  executeAfter?: string
  /** remove only: the guardian before it in the module's list, and how many guardians stay. */
  prev?: Address
  remaining?: string
  expiresAt: string
}

/**
 * `status`: the Safe as read after it, `not-read` when that read failed: it is done all the same. `cancelled`: the recovery that
 * this transaction stopped, by its module and its end; absent when the chain shows none there but not that this one ended it.
 * `remaining`: how many guardians the removal left.
 */
export type GuardianDone = { state: 'done'; action: GuardianAction; chainId: number; safe: Address; status: GuardianStatusJson; txHash?: Hex; cancelled?: { module: string; executeAfter: string }; remaining?: string }

type Prepared = { prepareId: string; /** Which request it was, of all: the order is by when each was asked for. */ turn: number; action: GuardianAction; accountKey: string; safe: Address; guardian: Address | null; tx: SafeTx; safeTxHash: Hex; expires: number; /** The recovery module it is about. */ module: Address; /** A trusted Safe, checked again right before the send. */ safeGuardian?: boolean; /** setup only: what was asked for, what it does, and the guardians the Safe has once it landed. */ asked?: GuardianAsked; change?: GuardianChange; holds?: Address[]; /** remove only. */ prev?: Address; remaining?: bigint; /** cancel only: the request it stops, as read for it. */ stops?: { executeAfter: bigint; recoveryNonce: bigint }; /** close only. */ closes?: Closing }

/** otto/mamoru#613: the longest that all that is asked in a send's turn keeps every other send of the relayer waiting, whatever it reads. Past it nothing is signed. */
export const TURN_MS = 10_000

export type GuardianRelayDeps = {
  chainId: number
  registry: Registry
  client: PublicClient
  relayer: () => Address
  /** `onSigned` runs with the hash before anything leaves: a send that throws without it sent nothing. */
  send: (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex) => void, /** Asked, and waited for, once nothing else of the relayer is being sent. */ turn?: () => Promise<void>, /** It stops a recovery of that Safe, or `makes` the signer that will: what others took of the day's budget does not hold it. */ stop?: { safe: Address; makes?: true }) => Promise<{ hash: Hex; receipt: TransactionReceipt }>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** TURN_MS, shorter in a test. */
  turnMs?: number
  /** otto/mamoru#615: the team's Safe of this environment and its last reads. Absent: nobody can ask for one. */
  team?: TeamSafeReads
}

export type GuardianAccount = {
  accountKey: string
  safe: Address
  /** The recovery file that signed for this account at Mamoru, or was in its creation: the one guardian the team's Safe may join. */
  file?: Address
  /**
   * otto/mamoru#615: whether a guardian of the account is one nobody has shown Mamoru whose it is (`foundGuardians` of a status).
   * It is never the way back that stays, and it can always be taken off. Absent: not said, and none is. On another Safe than the home
   * it is one that is no way back there (`noWayBackThere`), and `going` the one that is being taken off.
   */
  found?: (guardian: string, going?: string) => boolean
  /** Of another Safe than the home: the home could not be read, so whether one that stays there is a way back is not known, and `found` counts none. */
  homeUnread?: true
  /** otto/mamoru#648 (spec 018 RC-14): whether a guardian signed a request for this module that can still land there, as known at the time it is asked. Absent: not said, and none did. */
  signed?: (module: Address, guardian: Address) => bigint | null
  /** Spec 018 RC-28, for a close: the attempt whose request is kept for this Safe now. Throws when there is none to close. */
  kept?: () => string | undefined
  /** otto/mamoru#615: the team's Safe this account can be offered (`teamSafeFor`). Absent: none is offered or added. */
  team?: TeamSafe
  webauthn: { x: bigint; y: bigint }
  /** otto/mamoru#613: the key that approves, when the account may approve with any of its passkeys. Absent: `webauthn`, the creation passkey. */
  approver?: { x: bigint; y: bigint }
}

/** The guardian of a setup: a plain address that is not reserved, the Safe, the module or the passkey signer. */
export function parseGuardian(raw: unknown, safe: Address, registry: Registry): Address {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) refuse(400, 'BAD_REQUEST', 'the guardian is not an address')
  const g = getAddress(raw as string)
  const bad = ['0x0000000000000000000000000000000000000000', SENTINEL, safe, ...recoveryModules(registry).map((m) => m.address), address('SafeWebAuthnSharedSigner', registry)] as Address[]
  if (bad.some((b) => isAddressEqual(b, g))) refuse(400, 'GUARDIAN_NOT_ALLOWED', 'this address cannot be the guardian of the account')
  return g
}

type SafeNow = Extract<GuardianRead, { kind: 'safe' }>

/** otto/mamoru#613: what the other Safes of an account take from its home: its recovery file and the team's Safe, one of them at least. */
export type HomeGuardians = { file: Address | null; team: Address | null }
const safeOf = (r: GuardianRead) => (r.kind === 'safe' ? r : null)

/** One transaction cancels whatever waits on a module, so which request it was approved for is kept beside it. */
const stopsSame = (a: { executeAfter: bigint; recoveryNonce: bigint }, b: { executeAfter: bigint; recoveryNonce: bigint }) => a.executeAfter === b.executeAfter && a.recoveryNonce === b.recoveryNonce

const among = (a: Address, list: readonly Address[]) => list.some((x) => isAddressEqual(x, a))

/** The guardians a Safe has once `change` ran on it as it is now. */
const holdsAfter = (now: SafeNow, change: GuardianChange): Address[] => (change.from ? change.add : [...now.guardians, ...change.add])

/** The setup landed: its module is the one that is on and `holds` are the guardians, threshold 1. */
const setupHolds = (r: GuardianRead, module: Address, holds: readonly Address[]) =>
  r.kind === 'safe' && r.moduleEnabled && isAddressEqual(r.module, module) && r.recoveryModulesOn.length === 1 && r.guardianThreshold === 1n && r.guardians.length === holds.length && holds.every((g) => among(g, r.guardians))

/** One chain's relay. The Operator decides first whether the account may take a guardian (`guardianGate`). */
export class GuardianRelay {
  private readonly prepared = new Map<string, Prepared>()
  /** How many approvals were asked for: each takes its number before anything is read for it. */
  private turns = 0
  private readonly wait: (module: Address) => Promise<number>
  private readonly now: () => number

  constructor(private readonly deps: GuardianRelayDeps) {
    this.now = deps.now ?? Date.now
    this.wait = recoveryWaits(deps.client as unknown as GuardianClient, deps.registry)
  }

  /** Spec 018 RC-33: the account's prepares go with the signers that asked for them. */
  forget(accountKey: string): void {
    for (const [id, p] of this.prepared) if (p.accountKey === accountKey) this.prepared.delete(id)
  }

  /** `at`: what the Safe holds on that module, whichever it has on. */
  private read(safe: Address, at?: Address): Promise<GuardianRead> {
    return readGuardian(this.deps.client as unknown as GuardianClient, safe, this.deps.registry, at)
  }

  /** The wait of the module the Safe has on, for a status: null when it is not known, which the log explains. */
  private waitOf(r: GuardianRead): Promise<number | null> {
    if (r.kind !== 'safe' || !r.moduleEnabled) return Promise.resolve(null)
    return this.wait(r.module).catch((e) => (console.error('[guardian] recovery wait not known:', e instanceof Error ? e.message.split('\n')[0] : String(e)), null))
  }

  /** The guardians of a read that are a way back into the account (`guardiansThatCount`). */
  private counted<T extends { guardians: readonly Address[]; guardianThreshold: bigint }>(r: T): T {
    return guardiansThatCount(r, (g) => !this.counts(g as Address))
  }

  /** otto/mamoru#615: a Safe of the team counts by what it is now, any other guardian always. */
  private counts(guardian: Address): boolean {
    return this.deps.team?.counts(guardian) ?? true
  }

  /** What the team's Safe is can change between two of its reads: an account it matters to is answered by one of the last minute, or by the last there is. */
  private async teamAsOfNow(guardians: readonly Address[], offered?: TeamSafe): Promise<void> {
    if (this.deps.team && (offered || guardians.some((g) => teamSafeAt(this.deps.team!.safes, g)))) await this.deps.team.fresh()
  }

  /** The account rule for a removal: a guardian that does not count can always go, and one that does needs another way in to stay. The panel's is the same (`removalVerdict`). */
  private stillRecovers(account: GuardianAccount, r: SafeNow, guardian: Address): void {
    const guardians = r.guardians.filter((g) => !isAddressEqual(g, guardian))
    const counts = (g: string) => this.counts(g as Address) && !account.found?.(g, guardian)
    if (!counts(guardian) || guardianMethods(guardiansThatCount({ ...r, guardians, guardianThreshold: guardians.length ? 1n : 0n }, (g) => !counts(g))).ok) return
    if (account.homeUnread) refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe on Base could not be read just now: nothing changed, try again in a minute')
    refuse(409, 'GUARDIAN_LAST_METHOD', 'removing the recovery file would leave one way to sign and no way to recover: add another signer first')
  }

  /** A read as a status, its methods by the guardians that count. */
  private async jsonOf(safe: Address, r: GuardianRead, offered?: TeamSafe): Promise<GuardianStatusJson> {
    if (r.kind === 'safe') await this.teamAsOfNow(r.guardians, offered)
    const json = guardianStatusJson(this.deps.chainId, safe, r, await this.waitOf(r), this.deps.registry)
    return json.state === 'deployed' && r.kind === 'safe' ? { ...json, methods: guardianMethods(this.counted(r)) } : json
  }

  /** Spec 018 RC-03, RC-05: the signer of this transaction, an owner of the Safe as just read; `create`: its proxy has no code here yet. */
  private async signerOf(account: GuardianAccount, owners: readonly Address[]): Promise<Approver> {
    const c = await resolveApprover(this.deps.client, account.webauthn, account.approver, owners, this.deps.registry)
    if (c.refusal) refuse(c.refusal.status, c.refusal.code, c.refusal.message)
    return c as Approver
  }

  /** The guardian state of the account's Safe on this chain, read now. */
  async status(account: GuardianAccount): Promise<GuardianStatusJson> {
    const read = await this.read(account.safe)
    const json = await this.jsonOf(account.safe, read, account.team)
    if (json.state !== 'deployed' || read.kind !== 'safe') return json
    const { independent, plain } = await this.guardianKinds(account.safe, read.guardians, read.owners)
    return { ...json, guardiansIndependent: independent, ...this.teamOn(account, read, plain) }
  }

  /**
   * Security panel round 2: every guardian checked live now. A plain address (the recovery file's key) is independent;
   * a contract only when it passes the trusted Safe checks against the account's owners as they are now. Any read that
   * fails says no: the gauge never counts a recovery it could not check. The team's Safe has its own reads (team-safe.ts), on
   * every network, and an account of one of its people is not independent of it. One that does not count is no way back: the others
   * decide, and with no other the answer is no.
   */
  private async guardianKinds(safe: Address, guardians: readonly Address[], owners: readonly Address[]): Promise<{ independent: boolean; plain: Address[] }> {
    let independent = !guardians.length || guardians.some((g) => this.counts(g))
    const plain: Address[] = []
    for (const g of guardians) {
      if (!this.counts(g)) continue
      const team = teamSafeAt(this.deps.team?.safes, g)
      try {
        if (team) independent &&= !teamPeople(team).some((o) => among(o, [safe, ...owners]))
        else {
          const code = await this.deps.client.getCode({ address: g })
          if (!code || code === '0x') plain.push(g)
          else await this.checkSafeGuardian(safe, g, owners)
        }
      } catch {
        independent = false
      }
    }
    return { independent, plain }
  }

  /**
   * otto/mamoru#615: the team's Safe in a status. `on`: one of this environment's, offered now or before, is a guardian here, and
   * `address` is that one, the one that needs one key first. `offered`: this account could ask for it now, and its last reads were
   * good. No read of its own.
   * `keys`: one that is on and does not count now needs one as far as anybody knows, whatever it was created with.
   */
  private teamOn(account: GuardianAccount, r: SafeNow, plain: readonly Address[]): Pick<Extract<GuardianStatusJson, { state: 'deployed' }>, 'team' | 'uncountedGuardians'> {
    if (!this.deps.team) return {}
    const { safes } = this.deps.team
    const on = teamOf(safes, inPower(r))
    const beside = r.guardians.every((g) => among(g, plain) && !!account.file && isAddressEqual(g, account.file)) && r.guardians.length <= 1
    const now = this.deps.team.offered(account.team)
    const offered = !!now && !on && beside && !r.requests.length && !teamPeople(now).some((o) => among(o, [account.safe, ...r.owners]))
    const which = on ?? account.team
    const uncounted = r.guardians.filter((g) => !this.counts(g)).map((g) => g.toLowerCase())
    return { team: { offered, address: which?.address.toLowerCase() ?? null, on: !!on, keys: which ? (on && !this.counts(on.address) ? 1 : teamKeys(which)) : null }, ...(uncounted.length ? { uncountedGuardians: uncounted } : {}) }
  }

  /**
   * Spec 018 RC-13: what leaves this Safe, as it is or as its set-up will create it, with the guardians of `home` as just read, for the same
   * transaction as something else its owner signs there. Null: nothing. `created`: the file in the account's own set-up. `made`: this Safe
   * is known to be there, so a node that finds none is behind.
   */
  async follow(safe: Address, { made, home, created }: { made: boolean; home: SafeNow | 'not-made' | 'not-read'; created: Address | null }): Promise<GuardianFollow | null> {
    const unread = (): never => refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    const read = await this.read(safe)
    let change: GuardianFollow | null
    try {
      change = guardianFollow(read.kind === 'safe' ? read : read.kind === 'none' && !made ? 'not-made' : 'not-read', home, created, this.deps.registry)
    } catch (e) {
      if (e instanceof GuardianError) return e.code === 'NOT_READ' ? unread() : refuse(409, 'GUARDIAN_BLOCKED', e.message)
      throw e
    }
    const at = typeof home === 'object' ? home : null
    const holds = at ? at.guardians : created ? [created] : []
    if (holds.length && !(await this.factoryReady().catch(unread))) refuse(409, 'GUARDIAN_NO_PASSKEY_SIGNER', 'a new passkey cannot sign on this network yet')
    for (const g of change?.add ?? []) parseGuardian(g, safe, this.deps.registry)
    await this.checkTeams(holds, safe, read.kind === 'safe' ? read.owners : (at?.owners ?? []))
    // Nobody signs for a module whose code is not the pinned one, or whose wait is not known.
    if (change) await this.wait(change.module).catch(unread)
    return change
  }

  /** The Safe and its recovery, read now. */
  look(safe: Address): Promise<GuardianRead> {
    return this.read(safe)
  }

  /**
   * What this Safe holds, read now, for the account's list (RC-10). `file`: the account's recovery file. `team`: the Safe of the team its
   * home has or can be offered; without one, the one that is here.
   */
  async safeNow(safe: Address, at: { role: SafeRole; known: boolean; file: Address | null; team: Address | null; /** Whether this Safe, at that nonce, has had the file (RC-14). */ had?: (file: Address, nonce: bigint) => boolean }, seen?: GuardianRead): Promise<AccountSafeJson> {
    const [read, passkeys] = await Promise.all([seen ?? this.read(safe), this.factoryReady().catch(() => null)])
    if (read.kind === 'safe') await this.teamAsOfNow(read.guardians)
    const team = at.team ?? (read.kind === 'safe' ? (teamOf(this.deps.team?.safes, read.guardians)?.address ?? null) : null)
    const fileLeft = !!at.file && read.kind === 'safe' && !among(at.file, inPower(read)) && !!at.had?.(at.file, read.nonce)
    return accountSafe({ chainId: this.deps.chainId as SafeChainId, safe, role: at.role, known: at.known, read, waitSeconds: await this.waitOf(read), names: { file: at.file, team }, passkeys, fileLeft, registry: this.deps.registry })
  }

  /** A new passkey can be an owner on this chain, so a recovery can end here. */
  private factoryReady(): Promise<boolean> {
    return signerFactoryReady(this.deps.client)
  }

  async prepareSetup(account: GuardianAccount, body: GuardianPrepareBody): Promise<GuardianToSign> {
    const turn = ++this.turns
    const safeGuardian = (body?.proof as { kind?: unknown } | undefined)?.kind === 'safe'
    const asked = this.askedOf(body, account, safeGuardian)
    if (asked.team) await this.teamStands(account.team!, true)
    const now = await this.toSetUp(account.safe)
    const { signer } = await this.signerOf(account, now.owners)
    if (asked.file) await this.checkProof(account.safe, asked.file, body, now.owners)
    if (asked.file && asked.team && [asked.file, asked.team].some((g) => among(g, now.guardians))) refuse(409, 'GUARDIAN_PRESENT', 'one of the two is already a guardian here: ask for the other alone')
    return this.holdSetup(turn, account, now, asked, signer, safeGuardian)
  }

  /**
   * otto/mamoru#613 (spec 018 RC-11 to RC-13): the guardians of the account's home on another of its Safes. `home`: what the caller
   * read there, never what a request says, so nothing is asked but the passkey.
   */
  async prepareFollow(account: GuardianAccount, home: HomeGuardians): Promise<GuardianToSign> {
    const turn = ++this.turns
    for (const g of [home.file, home.team]) if (g) parseGuardian(g, account.safe, this.deps.registry)
    if (!(await this.factoryReady().catch(() => refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'this network could not be read just now: nothing was prepared, try again in a minute')))) refuse(409, 'GUARDIAN_NO_PASSKEY_SIGNER', 'a new passkey cannot sign on this network yet, so a recovery could not end here')
    if (home.team) await this.teamStands(account.team!, true)
    const now = await this.toSetUp(account.safe)
    const { signer } = await this.signerOf(account, now.owners)
    // One of the two is here already: the other is what is missing.
    const has = (g: Address | null) => !!g && among(g, now.guardians)
    const one = home.file && home.team && has(home.file) !== has(home.team)
    const asked: GuardianAsked = { file: one && has(home.file) ? null : home.file, team: one && has(home.team) ? null : home.team, proof: null }
    return this.holdSetup(turn, account, now, asked, signer, false)
  }

  /** The Safe as it is now, for a set-up to be planned on it. */
  private async toSetUp(safe: Address): Promise<SafeNow> {
    const read = await this.read(safe)
    if (read.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    if (read.kind === 'none') refuse(409, 'GUARDIAN_SAFE_NOT_DEPLOYED', 'this Safe is not created yet: nothing to sign here')
    return read as SafeNow
  }

  /** Plans the set-up of what was `asked` on the Safe as just read, and holds it for the passkey. */
  private async holdSetup(turn: number, account: GuardianAccount, now: SafeNow, asked: GuardianAsked, signer: ApprovingSigner, safeGuardian: boolean): Promise<GuardianToSign> {
    const guardian = (asked.file ?? asked.team)!
    const beside = await this.besideOf(account, asked, now.guardians, safeGuardian)
    const step = await this.plan(account.safe, now, asked, beside, signer)
    if (step.kind === 'present') refuse(409, 'GUARDIAN_PRESENT', asked.file ? 'this recovery file is already the guardian here' : "the team's Safe is already a guardian here")
    // Turned on with what it still keeps, it would let that one open a recovery.
    if (step.kind === 'blocked' && !now.moduleEnabled && now.guardians.some((g) => account.found?.(g))) refuse(409, 'GUARDIAN_KEPT', KEPT)
    if (step.kind === 'blocked') refuse(409, 'GUARDIAN_BLOCKED', `nothing can be set up here (${step.reason})`)
    if (step.kind !== 'setup') refuse(409, 'GUARDIAN_BLOCKED', 'nothing can be set up here')
    const setup = step as Extract<GuardianStep, { kind: 'setup' }>
    const { change } = setup
    if (!isGuardianChangeOnly(setup.tx, account.safe, change, this.deps.registry)) throw new Error('guardian: the planned transaction is not the setup alone')
    this.notSigned(account, change, now)
    // Nobody signs for a module whose code is not the pinned one, or whose wait is not known.
    const waitSeconds = await this.wait(change.module).catch((e): never => {
      console.error('[guardian] setup refused:', e instanceof Error ? e.message.split('\n')[0] : String(e))
      return refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'the recovery module could not be read just now: nothing was prepared, try again in a minute')
    })
    const holds = holdsAfter(now, change)
    await this.checkTeams(holds, account.safe, now.owners)
    return this.hold(turn, account, 'setup', guardian, setup.tx, setup.safeTxHash, change.module, { guardian, guardians: change.add, enables: setup.enables, ...(change.from ? { from: change.from } : {}), waitSeconds }, { asked, change, holds, ...(safeGuardian ? { safeGuardian } : {}) })
  }

  /**
   * Spec 018 RC-14: a file whose request can still land on a module is not put there again. A new one has a new key, for which nothing was
   * signed. Of a module that is turned on, `add` is all that it will hold: `planGuardian` blocks one that keeps anybody while it is off.
   */
  private notSigned(account: GuardianAccount, change: GuardianChange, now: SafeNow): void {
    const signed = change.add.map((g) => account.signed?.(change.module, g) ?? null).filter((n) => n !== null)
    if (!signed.length) return
    // Closed or cancelled, by what the module shows now: until two providers have that in a final block (`checkSigned`) a reorg can bring it back.
    const ended = isAddressEqual(now.module, change.module) && signed.every((n) => n < now.recoveryNonce)
    refuse(409, 'GUARDIAN_SIGNED_BEFORE', ended ? SIGNED_ENDED : SIGNED)
  }

  /** What a setup asks for. The team's Safe is asked for by name and never by address, and never with a Safe of the owner's own. */
  private askedOf(body: GuardianPrepareBody, { safe, team: offered }: GuardianAccount, safeGuardian: boolean): GuardianAsked {
    if (body?.team !== undefined && body.team !== true) refuse(400, 'BAD_REQUEST', 'the team is asked for with true')
    if (body?.team === true && safeGuardian) refuse(400, 'BAD_REQUEST', "a Safe of your own and the team's are not asked for together")
    const team = body?.team === true ? ((this.deps.team && offered?.address) || refuse(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)) : null
    const file = team && body.guardian === undefined && body.proof === undefined ? null : parseGuardian(body?.guardian, safe, this.deps.registry)
    if (file && teamSafeAt(this.deps.team?.safes, file)) refuse(400, 'GUARDIAN_NOT_ALLOWED', 'this address cannot be the guardian of the account')
    // Whose it is was shown one way or the other: the file's own signature, or a Safe that is read. Nothing else is a proof.
    const kind = (body?.proof as { kind?: unknown } | undefined)?.kind
    if (file && kind === undefined) refuse(400, 'GUARDIAN_PROOF_MISSING', 'the recovery file has no proof')
    if (file && kind !== 'safe' && kind !== 'recovery-file') refuse(400, 'GUARDIAN_PROOF_MISMATCH', 'the proof is not for this recovery file')
    return { file, team, proof: !file ? null : safeGuardian ? 'safe' : 'file' }
  }

  /**
   * otto/mamoru#615: the guardians that may stay beside what is asked for: the recovery file and the team's Safe can both be on,
   * either one enough. The file is the one that signed for this account at Mamoru, a plain key; the team's Safe is one of this
   * environment's, offered now or before. Anything else that is there is somebody else's and stops the setup (spec 018 RC-12), as a
   * Safe of the owner's own does beside the team.
   */
  private async besideOf(account: GuardianAccount, asked: GuardianAsked, has: readonly Address[], safeGuardian: boolean): Promise<Address[]> {
    const others = has.filter((g) => !among(g, [asked.file, asked.team].filter((x) => x !== null)))
    const isTeam = (g: Address) => !!teamSafeAt(this.deps.team?.safes, g)
    if (asked.team && others.some(isTeam)) refuse(409, 'GUARDIAN_PRESENT', 'an earlier Safe of the team is a guardian here: remove it first')
    if (asked.file) return !safeGuardian && others.every(isTeam) ? others : []
    if (others.length !== 1 || !account.file || !isAddressEqual(others[0]!, account.file)) return []
    const code = await this.deps.client.getCode({ address: others[0]! }).catch((): never => refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was sent, try again in a minute'))
    return !code || code === '0x' ? others : []
  }

  /** Whether the team's Safe is as it should be on this network, read now: for an approval that this relay does not hold. */
  teamHere(team: TeamSafe): Promise<void> {
    return this.teamStands(team, true)
  }

  /**
   * The team's Safe is given to nobody unless it is good on every network served, and not only on this one: a recovery it opens is
   * the same two people on all of them. `fresh`: by a pass of the last minute, or by the last state when that takes too long.
   */
  private async teamStands(team: TeamSafe, fresh = false): Promise<void> {
    const reads = this.deps.team!
    if (fresh) await reads.fresh()
    if (reads.offered(team)) return
    if (!reads.agreed) refuse(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)
    if (reads.standing(team) === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', "the team's Safe could not be read on every network just now: nothing was sent, try again in a minute")
    refuse(409, 'TEAM_NOT_SAFE', "the team's Safe is not as it should be on every network: nothing was sent")
  }

  /** Every Safe of the team among the guardians a setup leaves on, added by it or not, is now the one it should be, with nobody of the account in it. */
  private async checkTeams(holds: readonly Address[], safe: Address, accountOwners: readonly Address[]): Promise<void> {
    for (const g of holds) {
      const team = teamSafeAt(this.deps.team?.safes, g)
      if (!team) continue
      const r = await readTeamSafe(this.deps.client, team, this.deps.registry)
      if (r.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', "the team's Safe could not be read just now: nothing was sent, try again in a minute")
      const own = teamPeople(team).some((o) => among(o, [safe, ...accountOwners]))
      if (r.kind === 'ok' && !own) continue
      console.error(`[guardian] the team's Safe ${team.address} on chain ${this.deps.chainId} is refused: ${r.kind === 'other' ? r.why : r.kind === 'none' ? 'nothing there' : 'an owner of the account is or was one of its owners'}`)
      refuse(409, 'TEAM_NOT_SAFE', "the team's Safe is not as it should be on this network: nothing was sent")
    }
  }

  /** otto/mamoru#615: what the held setup was asked for, or null for one that is not known. What the send may do is decided from this. */
  askedFor(accountKey: string, prepareId: unknown): GuardianAsked | null {
    const p = typeof prepareId === 'string' ? this.prepared.get(prepareId) : undefined
    return p && p.accountKey === accountKey && p.action === 'setup' ? (p.asked ?? null) : null
  }

  /** The nonce of the Safe that a held approval spends: the Safe runs it at no other. */
  spends(accountKey: string, prepareId: unknown): bigint | undefined {
    const p = typeof prepareId === 'string' ? this.prepared.get(prepareId) : undefined
    return p?.accountKey === accountKey ? p.tx.nonce : undefined
  }

  /** The guardian that a held removal takes off, or null for one that is not known. */
  removalOf(accountKey: string, prepareId: unknown): Address | null {
    const p = typeof prepareId === 'string' ? this.prepared.get(prepareId) : undefined
    return p && p.accountKey === accountKey && p.action === 'remove' ? p.guardian : null
  }

  /** What a setup of what was `asked` is on the Safe as it is now. */
  private async plan(safe: Address, now: SafeNow, asked: GuardianAsked, beside: readonly Address[], signer: ApprovingSigner): Promise<GuardianStep> {
    const target: SafeTarget = { chainId: this.deps.chainId, safe, role: 'home' }
    // A module with a shorter wait is on: what the Safe holds on the one it moves to.
    const next = now.moduleEnabled && longerModule(now.module, this.deps.registry) ? await this.read(safe, recoveryModule(this.deps.registry)) : null
    return planGuardian([target], [now], [asked.file, asked.team].filter((g) => g !== null), this.deps.registry, { approver: signer.address, beside, ...(next ? { onSetUpModule: [next] } : {}) })[0]!
  }

  /**
   * The cancel of the request on `body.module`: the one the owner was shown. Absent: the owner was shown one by its end alone, and
   * its page could not read on which module it waits. Then it is the one that waits, when exactly one does, on whichever module;
   * with more, nothing here chooses. The answer says when the recovery it stops ends, for the page to compare.
   */
  async prepareCancel(account: GuardianAccount, body: { module?: unknown } = {}): Promise<GuardianToSign> {
    const turn = ++this.turns
    const module = body?.module === undefined ? await this.onlyOneWaiting(account.safe) : preparedModule(body.module, this.deps.registry)
    if (!module) refuse(400, 'BAD_REQUEST', 'that is not a recovery module of this network')
    const read = await this.read(account.safe, module!)
    if (read.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    const r = safeOf(read)
    if (!r || !r.request) refuse(409, 'NO_RECOVERY_PENDING', NOT_WAITING)
    await this.signerOf(account, r!.owners)
    const tx = cancelRecoveryTx(r!.nonce, module!)
    return this.hold(turn, account, 'cancel', null, tx, safeTxHashOf(account.safe, this.deps.chainId, tx), module!, { executeAfter: r!.request!.executeAfter.toString() }, { stops: { executeAfter: r!.request!.executeAfter, recoveryNonce: r!.recoveryNonce } })
  }

  /** Spec 018 RC-28: the cancel of a request that is not there yet, to be sent right after it. What the passkey signs is a cancel and nothing else. */
  async prepareClose(account: GuardianAccount, closes: Closing): Promise<GuardianToSign> {
    const turn = ++this.turns
    const read = await this.read(account.safe, closes.module)
    if (read.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    const r = safeOf(read) ?? refuse(409, 'NO_RECOVERY_TO_CLOSE', closes.nothing)
    this.canClose(r, closes)
    await this.signerOf(account, r.owners)
    const tx = cancelRecoveryTx(r.nonce, closes.module)
    return this.hold(turn, account, 'close', null, tx, safeTxHashOf(account.safe, this.deps.chainId, tx), closes.module, {}, { closes })
  }

  /** The request of the file can land on the Safe as it is now, and none is there. One that landed is cancelled as any other. */
  private canClose(r: SafeNow, { recoveryNonce, guardian, nothing }: Closing): void {
    if (r.requests.length) refuse(409, 'RECOVERY_PENDING', `${RECOVERY_WAITS}, then try again`)
    if (r.recoveryNonce !== recoveryNonce || !r.moduleEnabled || r.guardianThreshold !== 1n || !among(guardian, r.guardians)) refuse(409, 'NO_RECOVERY_TO_CLOSE', nothing)
  }

  /** The request that was shown is the one that is kept now: another start can have taken its place, or it ended. */
  private stillKept(account: GuardianAccount, { challenge }: Closing): void {
    if (account.kept?.() !== challenge) refuse(409, 'NO_RECOVERY_TO_CLOSE', 'another recovery was signed on that Safe since this was prepared: look at your account again')
  }

  /** The module of the one request seen waiting on this Safe, whatever else could not be read. */
  private async onlyOneWaiting(safe: Address): Promise<Address> {
    const read = await this.read(safe)
    const waiting = read.kind === 'none' ? [] : (read.requests ?? [])
    if (waiting.length > 1) refuse(409, 'RECOVERY_NOT_NAMED', 'more than one recovery waits on this account: open Security and cancel each one there')
    if (!waiting.length && read.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    if (!waiting.length) refuse(409, 'NO_RECOVERY_PENDING', NOT_WAITING)
    return waiting[0]!.module
  }

  /**
   * otto/mamoru#594: the passkey removes the recovery file: `revokeGuardianWithThreshold(prev, file, 0)` on the module, from
   * the Safe. Refused while a recovery waits (cancel it first: a request that waits does not end with its guardian) and
   * when the Safe would be left with one way to sign and none to recover (guardianMethods after the removal).
   */
  async prepareRemove(account: GuardianAccount, body: { guardian?: unknown }): Promise<GuardianToSign> {
    const turn = ++this.turns
    if (typeof body?.guardian !== 'string' || !isAddress(body.guardian, { strict: false })) refuse(400, 'BAD_REQUEST', 'the recovery file is not an address')
    const guardian = getAddress(body.guardian as string)
    const read = await this.read(account.safe)
    if (read.kind === 'unread') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was prepared, try again in a minute')
    const r = safeOf(read)
    if (!r) refuse(409, 'GUARDIAN_SAFE_NOT_DEPLOYED', 'this Safe is not created yet: nothing to sign here')
    await this.signerOf(account, r!.owners)
    if (r!.requests.length) refuse(409, 'RECOVERY_PENDING', `${RECOVERY_WAITS}, then try again`)
    await this.teamAsOfNow(r!.guardians)
    const { tx, prev, remaining } = this.planRemoval(account, r!, guardian)
    return this.hold(turn, account, 'remove', guardian, tx, safeTxHashOf(account.safe, this.deps.chainId, tx), r!.module, { guardian, prev, remaining: remaining.toString() }, { prev, remaining })
  }

  /** The removal of `guardian` from the Safe as it was read, by the account rule: with one way to sign, a way to recover stays. */
  private planRemoval(account: GuardianAccount, r: SafeNow, guardian: Address): { tx: SafeTx; prev: Address; remaining: bigint } {
    const prev = prevGuardianOf(r.guardians, guardian) ?? refuse(409, 'GUARDIAN_ABSENT', 'this recovery file is not on your account')
    // The module takes no guardian off a Safe that has it off.
    if (!r.moduleEnabled) refuse(409, 'GUARDIAN_KEPT', account.found?.(guardian, guardian) ? KEPT : 'recovery is turned off on your account: nothing can be removed while it is. Nothing was prepared. Contact support')
    const remaining = BigInt(r.guardians.length - 1)
    this.stillRecovers(account, r, guardian)
    const tx = revokeGuardianTx(prev, guardian, remaining, r.nonce, r.module)
    if (!isRevokeGuardianOnly(tx, prev, guardian, remaining, r.module)) throw new Error('guardian: the planned transaction is not the removal alone')
    return { tx, prev, remaining }
  }

  /**
   * Nothing that is held ends another: each is one Safe transaction, side by side with the others of its account, and the Safe as it is
   * when one is sent says whether that one can still run. No nonce decides it here, since the one a node answers can be old, or of a block
   * that is gone. The same cancel of the same recovery asked for again, from
   * another tab, is the one that is held, with its time started again.
   *
   * What ends one: its time (GUARDIAN_PREPARE_TTL_MS, or GUARDIAN_SETUP_TTL_MS for a setup) from when it was last asked for, its own send
   * (`submit` says from where on), `forget`, a restart, and more than GUARDIAN_MAX_OWN of its kind, when the one asked for longest ago goes.
   * `turn` says which was asked for before which, and not whose reads came back first: one that was slow never ends a newer one, and is
   * the one that goes when it is the oldest.
   */
  private hold(turn: number, account: GuardianAccount, action: GuardianAction, guardian: Address | null, tx: SafeTx, safeTxHash: Hex, module: Address, extra: Pick<GuardianToSign, 'guardian' | 'guardians' | 'enables' | 'from' | 'waitSeconds' | 'executeAfter' | 'prev' | 'remaining'>, own: Pick<Prepared, 'asked' | 'change' | 'closes' | 'holds' | 'safeGuardian' | 'prev' | 'remaining' | 'stops'> = {}): GuardianToSign {
    const now = this.now()
    for (const [id, p] of this.prepared) if (p.expires < now) this.prepared.delete(id)
    const all = [...this.prepared.values()]
    const cancels = action === 'cancel'
    if (!cancels && action !== 'close' && new Set(all.flatMap((p) => (p.action === action && p.accountKey !== account.accountKey ? [p.accountKey] : []))).size >= GUARDIAN_MAX_PREPARED) refuse(503, 'GUARDIAN_BUSY', 'too many approvals are waiting: try again later')
    const kind = all.filter((p) => p.accountKey === account.accountKey && p.action === action && (!cancels || isAddressEqual(p.module, module)))
    const same = cancels ? kind.find((p) => p.safeTxHash === safeTxHash && stopsSame(p.stops!, own.stops!)) : undefined
    if (!same && kind.length >= GUARDIAN_MAX_OWN) {
      const oldest = kind.reduce((a, b) => (b.turn < a.turn ? b : a))
      if (turn < oldest.turn) refuse(503, 'GUARDIAN_BUSY', 'newer approvals of your account were asked for meanwhile: try again')
      this.prepared.delete(oldest.prepareId)
    }
    const prepareId = same?.prepareId ?? toHex(randomBytes(16)).slice(2)
    const expires = now + (action === 'setup' ? GUARDIAN_SETUP_TTL_MS : GUARDIAN_PREPARE_TTL_MS)
    this.prepared.set(prepareId, { prepareId, turn: Math.max(turn, same?.turn ?? 0), action, accountKey: account.accountKey, safe: account.safe, guardian, tx, safeTxHash, expires, module, ...own })
    return {
      prepareId,
      action,
      safe: account.safe,
      chainId: this.deps.chainId,
      safeTxHash,
      tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
      module,
      ...extra,
      expiresAt: new Date(expires).toISOString(),
    }
  }

  /**
   * Sends the held transaction of `action` with the passkey's signature over its hash.
   *
   * The Safe is read to know who signs, the signature is checked, and then the Safe is read again: that second read decides, since a
   * recovery can start while the signature is checked, and it does not move the nonce. A setup or a removal is not sent when either of
   * the two shows a recovery. Until this approval is spent, right before the first transaction that is paid for, everything here only
   * reads. So whatever refuses before that leaves it held: a signature that is not good, a Safe that is not read or not as it was, a
   * recovery that waits, or none for a cancel, a check or a simulation that fails, and "done already" (seen on the Safe with its nonce
   * past the one that was signed for), where nothing was sent. The same
   * signature can be sent again while its time lasts. Once it is spent nobody can use it again, whatever becomes of the send: with a
   * passkey whose proxy has to be created first, a wrong or a missing read after that costs the approval.
   *
   * `gate` is asked right before it is spent, with nothing to wait for in between. `onSend` runs once the transaction is
   * signed and right before it is broadcast, with nothing to wait for in between, and with the guardian and the Safe nonce it spends:
   * from that moment the setup may land whatever the send answers, so the caller asks its gate again and records it (fail closed) before it can. A removal
   * asks there again, before `onSend`, whether what stays is a way back, by the Safe as it was last read and the last there is of the team's. When either
   * throws nothing leaves, and that is the answer. `turn` is waited for once nothing else of the relayer is being sent, for what has to be
   * read again as late as that. A read that has begun is not stopped when its time is over (TURN_MS) or when another one refuses, and it can
   * answer once this has, with the account free again: so a turn only reads, and writes nothing of the account. `over` is aborted then, for
   * the turn that waits for one answer before it asks the rest: it does not begin the rest.
   */
  async submit(account: GuardianAccount, action: GuardianAction, body: OwnerSignature, onSend?: (p: { guardian: Address | null; nonce: bigint; hash: Hex; module: Address }) => void, gate?: () => void, turn?: (over: AbortSignal) => Promise<void>): Promise<GuardianDone> {
    const good = (): Prepared => {
      const p = body && typeof body.prepareId === 'string' ? this.prepared.get(body.prepareId) : undefined
      if (!p || p.accountKey !== account.accountKey || p.action !== action || !isAddressEqual(p.safe, account.safe)) return refuse(404, 'PREPARE_NOT_FOUND', NOT_KNOWN)
      if (p.expires >= this.now()) return p
      this.prepared.delete(p.prepareId)
      return refuse(410, 'PREPARE_EXPIRED', 'that approval expired, tap again')
    }
    const held = good()
    // The app's rule for a removal was asked about the guardian it names: another one was prepared, and that answer says nothing of it.
    const named = (body as { guardian?: unknown }).guardian
    if (action === 'remove' && named !== undefined && !(typeof named === 'string' && isAddress(named, { strict: false }) && held.guardian && isAddressEqual(getAddress(named), held.guardian))) refuse(409, 'GUARDIAN_STALE', STALE)
    const same =
      action === 'setup'
        ? !!held.change && isGuardianChangeOnly(held.tx, account.safe, held.change, this.deps.registry)
        : action === 'remove'
          ? !!held.prev && held.remaining !== undefined && isRevokeGuardianOnly(held.tx, held.prev, held.guardian!, held.remaining, held.module)
          : isCancelRecoveryOnly(held.tx, held.module)
    if (!same || safeTxHashOf(account.safe, this.deps.chainId, held.tx) !== held.safeTxHash) throw new Error('guardian: the held transaction changed')
    // A cancel is about the request on the module it was prepared for; a setup and a removal about the one that is on, and
    // about a request on any.
    const stops = action === 'cancel' || action === 'close'
    const at = stops ? held.module : undefined
    const look = async () => safeOf(await this.read(account.safe, at)) ?? refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was sent, try again in a minute')
    // Which owner the approving passkey is depends on the Safe's owners now (spec 018 RC-03).
    const first = await look()
    const { signer, create } = await this.signerOf(account, first.owners)
    let signature: Hex
    try {
      signature = approvalSignature(body, held.safeTxHash, signer, this.deps.registry)
    } catch {
      refuse(400, 'BAD_SIGNATURE', 'the passkey signature could not be read')
    }
    // The passkey's own check must say yes, or nothing is sent.
    if (!(await verifyApproval(signature!, held.safeTxHash, signer, this.deps.registry))) refuse(400, 'BAD_SIGNATURE', 'the passkey signature does not match this account and transaction')
    let now = await look()
    const gone = (x: SafeNow) => isAddressEqual(x.module, held.module) && !x.guardians.some((g) => isAddressEqual(g, held.guardian!))
    // Of a cancel or a close nothing shows that it was this one, so it is done only when it ran.
    const there = (x: SafeNow) => (action === 'setup' ? setupHolds(x, held.module, held.holds!) : action === 'remove' && gone(x))
    // Only the Safe's own transaction changes its guardians, so it is there only with a nonce past the one that was signed for.
    const has = (x: SafeNow) => x.nonce > held.tx.nonce && there(x)
    // Seen once is enough, and before "done": the read that does not show it can be of a node that is behind.
    if (action !== 'cancel' && (first.requests.length || now.requests.length)) refuse(409, 'RECOVERY_PENDING', `${RECOVERY_WAITS}, then approve again`)
    if (has(now)) return await this.done(held, account, now)
    // As it was before the file was set up, or before another one took it off: an old block.
    if (there(now)) refuse(409, 'GUARDIAN_STALE', STALE)
    await this.stillAsHeld(account, held, now, signer)
    const exec = execTransactionData(held.tx, signature!)
    const before = () => held.closes?.request(now.guardians)
    await this.simulate(account.safe, exec, create, before())
    // Still held and in time, still allowed, and spent: with no await in between, so two good sends at once are one.
    const { prepareId } = good()
    gate?.()
    this.prepared.delete(prepareId)
    if (create) {
      try {
        await this.createSigner(create, stops ? { safe: account.safe, makes: true } : undefined)
        // Time went by: the Safe as it is now, before anything is recorded or sent.
        now = await look()
        await this.stillAsHeld(account, held, now, signer)
        await this.simulate(account.safe, exec, null, before())
      } catch (e) {
        spent(e)
      }
    }
    let sent: { hash: Hex; receipt: TransactionReceipt } | null = null
    let hash: Hex | undefined
    let signed = false
    let refused: { why: unknown } | null = null
    const over = new AbortController()
    try {
      const { to, data } = execCall(account.safe, exec, null, this.deps.registry, before())
      sent = await this.deps.send({ to, data }, (h) => {
        signed = true
        try {
          // The way back that stays is the last thing asked: the team's Safe can stop being one while this was simulated or waited for its turn.
          if (action === 'remove') this.stillRecovers(account, now, held.guardian!)
          if (action === 'setup') this.notSigned(account, held.change!, now)
          if (held.closes) this.stillKept(account, held.closes)
          onSend?.({ guardian: held.guardian, nonce: held.tx.nonce, hash: h, module: held.module })
        } catch (why) {
          refused = { why }
          throw why
        }
        hash = h
      }, turn && (() => within(this.deps.turnMs ?? TURN_MS, turn(over.signal).then(() => gate?.()), () => new BackupOwnerRefusal(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safes could not be read in time just now: nothing was sent, try again in a minute')).catch((why: unknown) => {
        over.abort()
        refused = { why }
        throw why
      })), stops ? { safe: account.safe } : undefined)
      hash = sent.hash
    } catch (e) {
      if (refused) spent((refused as { why: unknown }).why)
      if (stops && !signed && refusedToPay(e)) spent(e)
      if (stops && !signed) notStopped(account.safe, this.deps.chainId, `the ${action} of a recovery`, e)
      // A send that errored may still have landed: the chain decides.
      else console.error(`[guardian] ${account.accountKey.slice(0, 8)} ${action} send:`, e instanceof Error ? e.message.split('\n')[0] : String(e))
    }
    // On every module: of a cancel, also for the request that waits on another one.
    const read = await this.read(account.safe)
    const r = safeOf(read)
    // Its receipt shows that the Safe ran this exact hash. A cancel or a close is done then, whatever can be read after it, also with a request
    // there: a new one may have started right after it, which is the next to cancel, and the status shows it. A setup or a removal is
    // done when the Safe shows it, or when it ran and the Safe is not read.
    const ran = !!sent && executed(sent.receipt, account.safe, held.safeTxHash)
    if (!(r && !stops ? has(r) : ran)) {
      const undone = sent?.receipt.status === 'reverted'
      const what = stops ? `the ${action}` : 'this change'
      const waits = stops && read.kind !== 'none' && (read.requests ?? []).some((q) => isAddressEqual(q.module, held.module))
      // Every one of these says that the approval is used up, and what became of it: it never left, it was undone, or nobody knows yet.
      const over = !hash || undone
      const fate = hash ? `${what} was sent and did not go through, and the approval is used up` : `${what} was not sent, and the approval is used up`
      if (waits && over) refuse(502, 'GUARDIAN_SEND_FAILED', action === 'close' ? `a recovery waits on your account now: ${fate}. Cancel that recovery now` : `the recovery still waits: ${fate}. Approve again now`)
      if (r && action === 'cancel' && over) refuse(409, 'NO_RECOVERY_PENDING', `no recovery waits there, by what was read just now: ${fate}. If your account still shows one, cancel it again in a minute`)
      if (r && over) refuse(502, 'GUARDIAN_SEND_FAILED', `nothing changed on your account: ${fate}. Approve again`)
      // With the Safe not read, only what became of the send is said, and nothing of the account: somebody else may have changed it.
      const unread = 'Your account could not be read just now: look at it again before you approve once more'
      if (!hash) refuse(502, 'GUARDIAN_SEND_FAILED', `${fate}. ${unread}`)
      if (!r && undone) refuse(503, 'GUARDIAN_UNKNOWN', `${fate} (${hash}). ${unread}`, hash, true)
      // Anything else is not known, and never "nothing changed". 503 as the other changes of signers that are not confirmed yet.
      refuse(503, 'GUARDIAN_UNKNOWN', `${what} was sent (${hash}) and is not confirmed yet, and the approval is used up: look at your account again in a minute, before you approve once more`, hash)
    }
    if (sent && !ran) console.error(`[guardian] ${account.accountKey.slice(0, 8)} ${action} state on chain but no ExecutionSuccess for ${held.safeTxHash} in ${sent.hash}`)
    // The one it stopped is the one that was there right before it was sent.
    const stopped = ran && action === 'cancel' ? now.request : null
    return await this.done(held, account, read.kind === 'none' ? { kind: 'unread', error: 'a Safe that just ran it is not there' } : read, hash, stopped)
  }

  /**
   * Before each simulation: what was signed is still what there is to do on the Safe as it is now. Nothing changes under a recovery
   * that waits, on whatever module, but its own cancel, which needs one there. A removal is worked out again by the same rule, and a
   * setup is planned again, so a module turned on or a guardian added since ends it even where the Safe would run it. A Safe that is
   * to be the guardian, the owner's or the team's, is read again too: its people or its modules may have changed.
   */
  private async stillAsHeld(account: GuardianAccount, held: Prepared, now: SafeNow, signer: ApprovingSigner): Promise<void> {
    if (held.action !== 'cancel' && now.requests.length) refuse(409, 'RECOVERY_PENDING', `${RECOVERY_WAITS}, then approve again`)
    if (held.action === 'cancel' && !now.request) refuse(409, 'NO_RECOVERY_PENDING', NOT_WAITING)
    if (now.nonce !== held.tx.nonce || (held.action === 'remove' && !isAddressEqual(now.module, held.module))) refuse(409, 'GUARDIAN_STALE', STALE)
    // One that took the place of the request that was shown: two guardians together can, and that does not move the Safe's nonce.
    if (held.stops && !stopsSame(held.stops, { executeAfter: now.request!.executeAfter, recoveryNonce: now.recoveryNonce })) refuse(409, 'GUARDIAN_STALE', ANOTHER_WAITS)
    if (held.closes) {
      this.stillKept(account, held.closes)
      this.canClose(now, held.closes)
    }
    if (held.action === 'remove') {
      // What stays may have stopped being a way back with no transaction of this Safe: the team's is another one.
      await this.teamAsOfNow(now.guardians)
      if (safeTxHashOf(account.safe, this.deps.chainId, this.planRemoval(account, now, held.guardian!).tx) !== held.safeTxHash) refuse(409, 'GUARDIAN_STALE', STALE)
    }
    if (held.action !== 'setup') return
    this.notSigned(account, held.change!, now)
    // Still the one this account is offered.
    if (held.asked!.team && !(account.team && isAddressEqual(held.asked!.team, account.team.address))) refuse(409, 'TEAM_NOT_OFFERED', NOT_OFFERED)
    if (held.safeGuardian) await this.checkSafeGuardian(account.safe, held.guardian!, now.owners)
    if (held.asked!.team) await this.teamStands(account.team!)
    await this.checkTeams(held.holds!, account.safe, now.owners)
    // Who may stay beside it is asked again too: the file that is there may have a contract's code by now, or not be this account's.
    const beside = await this.besideOf(account, held.asked!, now.guardians, !!held.safeGuardian)
    const step = await this.plan(account.safe, now, held.asked!, beside, signer)
    if (step.kind === 'blocked' && step.reason === 'NOT_READ') refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now: nothing was sent, try again in a minute')
    if (step.kind !== 'setup' || step.safeTxHash !== held.safeTxHash) refuse(409, 'GUARDIAN_STALE', STALE)
    // The same transaction beside other guardians is another set-up: the one that was to stay may be gone.
    const holds = holdsAfter(now, (step as Extract<GuardianStep, { kind: 'setup' }>).change)
    if (holds.length !== held.holds!.length || !holds.every((g) => among(g, held.holds!))) refuse(409, 'GUARDIAN_STALE', STALE)
  }

  /** The answer once it is done, with the account's status as read after it. */
  private async done(held: Prepared, account: GuardianAccount, read: GuardianRead, txHash?: Hex, stopped: RecoveryRequest | null = null): Promise<GuardianDone> {
    const { action, module, remaining } = held
    return {
      state: 'done',
      action,
      chainId: this.deps.chainId,
      safe: account.safe,
      status: await this.jsonOf(account.safe, read),
      ...(txHash ? { txHash } : {}),
      ...(stopped ? { cancelled: { module: module.toLowerCase(), executeAfter: stopped.executeAfter.toString() } } : {}),
      ...(remaining !== undefined ? { remaining: remaining.toString() } : {}),
    }
  }

  /**
   * A Safe guardian, read from chain here. Only a genuine Safe is taken, so its signature is checked by its owners:
   * - its runtime code is a SafeProxy (1.3.0 or 1.4.1) and its singleton (slot 0) a Safe singleton of those versions;
   * - its fallback handler is a CompatibilityFallbackHandler (Safe answers ERC-1271 `isValidSignature` only through it;
   *   the module checks a contract guardian's signature with OpenZeppelin SignatureChecker);
   * - it answers getOwners/getThreshold (threshold at least 1, at most its owners);
   * - none of its owners is the account itself or an owner of the account: a guardian that the account's own signers
   *   control is lost with them, so it would add no way back;
   * - its owners are plain addresses (no Safe inside a Safe) and it has no module enabled (a module approves without the owners).
   */
  private async checkSafeGuardian(safe: Address, guardian: Address, accountOwners: readonly Address[]): Promise<void> {
    const client = this.deps.client
    let code: Hex | undefined
    let singleton: Hex | undefined
    let handler: Hex | undefined
    try {
      ;[code, singleton, handler] = await Promise.all([client.getCode({ address: guardian }), client.getStorageAt({ address: guardian, slot: pad('0x00', { size: 32 }) }), client.getStorageAt({ address: guardian, slot: SAFE_FALLBACK_HANDLER_SLOT })])
    } catch {
      refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'that address could not be read just now: try again in a minute')
    }
    if (!code || code === '0x') refuse(400, 'GUARDIAN_NOT_A_SAFE', 'that address is not a Safe on Base: there is no contract there')
    // A storage word holds an address in its low 20 bytes.
    const word = (w: Hex | undefined) => getAddress(`0x${(w ?? '0x').slice(2).padStart(64, '0').slice(-40)}`)
    if (!SAFE_PROXY_CODEHASHES.includes(keccak256(code!)) || !SAFE_SINGLETONS.some((a) => isAddressEqual(a, word(singleton)))) refuse(400, 'GUARDIAN_NOT_A_SAFE', 'that address is not a Safe (1.3.0 or 1.4.1) on Base')
    if (!COMPAT_FALLBACK_HANDLERS.some((a) => isAddressEqual(a, word(handler)))) refuse(400, 'GUARDIAN_NO_ERC1271', 'that Safe cannot confirm signatures (no standard fallback handler): set the default one in the Safe, or use another Safe')
    let owners: readonly Address[]
    let threshold: bigint
    try {
      ;[owners, threshold] = await Promise.all([
        client.readContract({ address: guardian, abi: safeAbi, functionName: 'getOwners' }) as Promise<readonly Address[]>,
        client.readContract({ address: guardian, abi: safeAbi, functionName: 'getThreshold' }) as Promise<bigint>,
      ])
    } catch {
      refuse(400, 'GUARDIAN_NOT_A_SAFE', 'that address is not a Safe on Base: it does not answer as one')
    }
    if (owners!.length === 0 || threshold! < 1n || threshold! > BigInt(owners!.length)) refuse(400, 'GUARDIAN_NOT_A_SAFE', 'that Safe has no usable owners and threshold')
    if (owners!.some((o) => isAddressEqual(o, safe) || accountOwners.some((a) => isAddressEqual(a, o)))) {
      refuse(400, 'GUARDIAN_NOT_INDEPENDENT', 'that Safe is controlled by your own account or one of its signers: pick a Safe of other people')
    }
    // Its owners are people's own keys: no Safe or other contract among them, so no chain of Safes can lead back to the
    // account's signers.
    let ownerCodes: (Hex | undefined)[]
    let modules: readonly Address[]
    try {
      ;[ownerCodes, modules] = await Promise.all([
        Promise.all(owners!.map((o) => client.getCode({ address: o }))),
        (client.readContract({ address: guardian, abi: safeAbi, functionName: 'getModulesPaginated', args: [SENTINEL, 10n] }) as Promise<readonly [readonly Address[], Address]>).then((r) => r[0]),
      ])
    } catch {
      refuse(503, 'GUARDIAN_READ_UNAVAILABLE', 'that Safe could not be read just now: try again in a minute')
    }
    if (ownerCodes!.some((c) => !!c && c !== '0x')) refuse(400, 'GUARDIAN_NOT_INDEPENDENT', 'one owner of that Safe is a contract: use a Safe whose owners are people\'s own wallets')
    // No module: a module could approve for the Safe without its owners.
    if (modules!.length > 0) refuse(400, 'GUARDIAN_HAS_MODULES', 'that Safe has modules enabled, which could approve without its owners: use a Safe without modules')
  }

  /** The file's proof again: the exact challenge for this Safe, recent, signed by the file's key. A wallet is an owner, never this. */
  private async checkProof(safe: Address, guardian: Address, body: GuardianPrepareBody, accountOwners: readonly Address[] = []): Promise<void> {
    const p = body?.proof as BackupProof | { kind?: unknown } | undefined
    // Security panel round 2: a Safe the owner trusts (a multisig of people they choose) as guardian. It cannot sign a
    // challenge in minutes, so instead its contract is checked on this chain: a Safe that can answer ERC-1271.
    if (p && typeof p === 'object' && p.kind === 'safe') return this.checkSafeGuardian(safe, guardian, accountOwners)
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
  private async simulate(safe: Address, data: Hex, create: ApprovingSigner | null, before?: ReturnType<Closing['request']>): Promise<void> {
    let ok = false
    try {
      const ask = execCall(safe, data, create, this.deps.registry, before)
      ok = ask.ok((await this.deps.client.call({ account: this.deps.relayer(), to: ask.to, data: ask.data })).data)
    } catch {
      ok = false
    }
    if (!ok) refuse(400, 'GUARDIAN_SIMULATION_FAILED', 'your Safe would not accept this signature now: nothing was sent, try again')
  }

  /** otto/mamoru#613: the approving passkey's proxy, before the transaction it signs. It changes nothing on the Safe. */
  private async createSigner(signer: ApprovingSigner, stop?: { safe: Address; makes: true }): Promise<void> {
    const sent = await this.deps.send(createSignerTx(signer, this.deps.registry), undefined, undefined, stop).catch((e) => {
      if (refusedToPay(e)) throw e
      if (stop) notStopped(stop.safe, this.deps.chainId, 'the signer that stops a recovery', e)
      else console.error('[guardian] createSigner:', e instanceof Error ? e.message.split('\n')[0] : String(e))
      return null
    })
    if (sent?.receipt.status !== 'success') refuse(502, 'SIGNER_CREATE_FAILED', 'your passkey could not be made ready on this network')
    if (!(await signerSeen(this.deps.client, signer, this.deps.registry, this.deps.sleep))) refuse(UNREAD.status, UNREAD.code, UNREAD.message)
  }

  /** Test hook: how many prepares are held. */
  held(): number {
    return this.prepared.size
  }
}
