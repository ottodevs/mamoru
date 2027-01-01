import { Hono, type Context } from 'hono'
import { getAddress, isAddress, isAddressEqual, zeroAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { backupOwnerChallenge, BackupOwnerError, safeTxHashOf, SENTINEL, verifyBackupProof, type BackupProof } from '@mamoru/account/backup-owner'
import { guardianSetupMismatch, isCancelRecoveryOnly, isGuardianSetupOnly, isRevokeGuardianOnly, preparedModule, prevGuardianOf, recoveryModule, recoveryModules, type ModuleHolds } from '@mamoru/account/guardian'
import { address, baseRegistry, monadRegistry, registryFor } from '@mamoru/registry'
import { teamCounts, teamKeys, teamOf, teamSafeAt, teamSafeFor, type TeamSafe } from '@mamoru/account/team-safe'
import { v4RemoteGuardianHash, v4RemoteGuardianTx } from '@mamoru/account/guardian/remote'
import type { RemoteSpec } from '@mamoru/domain'
import type { AccountGuardiansJson } from '@mamoru/account/guardian/every-safe'
import { verifyRemote, type RemoteRegistry, defaultRemoteRegistry } from '../remote.ts'
import type { AppEnv } from '../context.ts'
import { liveFunds, operatorUrlFor, teamSafes, type Db, type Env, type TeamsKnown } from '../env.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { SLEEVE_KEY } from '../onboarding/account.ts'
import { BASE, ownedSleeve } from '../sleeves.ts'
import { ownersOf, type AccountRow } from './store.ts'
import { ANOTHER_NONCE, guardiansToTake, isChainThere, lastMethodThere, mismatchThere, preparedTx, safeThere, statusThere, stopMismatch, withTeamThere, type ChainThere, type Prepared } from './guardian-safes.ts'
import { ownerSetRow } from './owner-set.ts'
import { CREDENTIAL_ID, knownSecondPasskeys, provenSigners } from './passkeys.ts'
import { approvalSignature, approvingSigner, passkeyOwner, proofKey } from '@mamoru/account/passkey-owner'
import { answerWithCredentials, approvalsOf, approvingThere, approverNamed, approvingPasskeys, credentialElsewhere, credentialsOnRemote, hintedOwner, prepareFor, secondPasskeyLive, takenElsewhere, type AccountPasskey, type Approvals, type ApproverKey } from './approver.ts'
import { settleRemoval } from './owner-removal.ts'
import { ownerRpcUrls, readGuardiansAtNonceTwice, readGuardiansTwice, readOwnersTwice, readWaysInTwice, type OwnersRead, type WaysInAnswer } from './safe-owners.ts'
import { heldOf, sessionsUnder, type Held } from './session-owners.ts'
import { BACKUP_CHALLENGE_TTL_MS, BACKUP_OPEN_CHALLENGES, designCRow, ETHEREUM, MONAD } from './backup-owner.ts'
import { accountFlagsFor } from '../ops-flags.ts'
import { removalVerdict, type PasskeysOnSafe, type SecurityStatus } from '@mamoru/account/security'
import { claimCancelled, pendingRecoveriesOfUser, watchedAsOf } from '../recovery-watch.ts'
import { accountContext, base64url, MAX_BODY_BYTES, OPERATOR_TIMEOUT_MS, operatorSignature, type OperatorFetch } from './operator.ts'

// otto/mamoru#512: the recovery file as guardian of the SocialRecoveryModule on an existing account's Safe, relayed.
// The same three steps as the backup owner (#507), with the file in place of a backup owner:
//
// 1. challenge: the owner names the recovery file's address; the Worker issues a single-use nonce bound to this account
//    and this address (backup_owner_challenges, kind 'recovery-file', which the backup-owner route no longer takes).
// 2. prepare: the file's signature over that exact text. The nonce is spent first, then the proof is checked; only then
//    the operator is asked to build the setup. Its answer is rebuilt here: `enableModule` (when off) and
//    `addGuardianWithThreshold(file, 1)` from the account's Safe, nothing else, with the hash the passkey will sign.
// 3. submit: the passkey's assertion, passed to the operator, which sends exactly what it prepared.
//
// Plus the passkey's cancel of a recovery that waits (prepare + submit, rebuilt here as `cancelRecovery()` alone), and the
// status, read from chain by the operator. The owners never change. Base home accounts only; the operator refuses an
// account with a Safe on another network (that Safe would hold no guardian), and one created with its guardian.

type ChallengeRow = { nonce: string; account_key: string; backup: string; kind: 'recovery-file' | 'wallet'; issued_at: string; expires_at: number; used_at: number | null }

function randomNonce(): string {
  const b = new Uint8Array(32)
  crypto.getRandomValues(b)
  let bin = ''
  for (const x of b) bin += String.fromCharCode(x)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** A guardian the account may take: a plain address, not reserved, not the account, the module or the passkey signer. */
function guardianAddress(raw: unknown, safe: Address): Address | null {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) return null
  const g = getAddress(raw)
  if ([zeroAddress, SENTINEL, safe, ...recoveryModules(baseRegistry).map((m) => m.address), address('SafeWebAuthnSharedSigner', baseRegistry)].some((x) => isAddressEqual(x as Address, g))) return null
  return g
}

const NOT_READ = 'Mamoru could not read your account just now. Nothing was prepared. Try again in a minute.'

/**
 * otto/mamoru#512 (review): a recovery file is set up only where Mamoru runs its recovery (guardian_recovery) and warns
 * the owner of one in the app (recovery_alert_banner); otherwise the file would be a promise Mamoru cannot keep. Checked
 * at the challenge, the prepare and the send.
 */
async function fileOffered(db: Parameters<typeof accountFlagsFor>[0], row: { account_key: string; address: string; env?: string | null }): Promise<boolean> {
  const f = await accountFlagsFor(db, ['guardian_recovery', 'recovery_alert_banner'], { accountKey: row.account_key, address: row.address, env: row.env })
  return f.guardian_recovery === true && f.recovery_alert_banner === true
}

/**
 * otto/mamoru#615: the team's Safe this account can be offered now, asked at the status, the prepare and the send. It has a switch of its
 * own (`team_guardian`), and is offered only where a recovery file is. The one that one signer created only when /ops names this very
 * account too (`team_safe_trial`) and its row is of beta. None while a value cannot be read.
 */
async function teamOffered(db: Parameters<typeof accountFlagsFor>[0], teams: TeamsKnown, row: { account_key: string; address: string; env?: string | null }): Promise<TeamSafe | null> {
  if (!teams || teams === 'unread') return null
  const beta = row.env === 'beta'
  const f = await accountFlagsFor(db, ['team_guardian', 'team_safe_trial'], { accountKey: row.account_key, address: row.address, env: row.env })
  if (f.team_guardian !== true || !(await fileOffered(db, row))) return null
  return teamSafeFor(teams, { beta, named: beta && f.team_safe_trial === true })
}

/**
 * What the account has, for the check of a prepare. `holds`, of a setup: what every recovery module holds for the Safe, as two
 * providers say. `module`, of a cancel: the one of the request the owner was shown, or 'any' when their page knew it by its end
 * alone, which it then compares itself, and of a close, which nobody is shown; of a removal, the one the Safe has on, and `guardians`, the ones on it, in its order. `nonce`, of
 * a setup and of a removal: the one the Safe's next transaction spends, as two providers say. An approval of a later one would still be
 * good after others have run, and could bring back what they took off.
 */
export type SeenOnAccount = { holds?: readonly ModuleHolds[]; module?: Address | 'any'; guardians?: readonly Address[]; nonce?: bigint }

/**
 * What the operator's prepare must be, rebuilt here. Null when it is exactly that; otherwise why not. `beside`: of a setup, what
 * was asked for with `guardian` (the team's Safe, otto/mamoru#615).
 */
export function preparedGuardianMismatch(row: Pick<AccountRow, 'address' | 'chain_id'>, action: 'setup' | 'cancel' | 'close' | 'remove', guardian: Address | null, body: unknown, seen: SeenOnAccount, beside: readonly Address[] = []): string | null {
  if (typeof body !== 'object' || body === null) return 'no body'
  const b = body as Prepared
  if (typeof b.safe !== 'string' || !isAddress(b.safe, { strict: false }) || !isAddressEqual(b.safe, row.address)) return 'another Safe'
  if (b.chainId !== row.chain_id) return 'another chain'
  if (b.action !== action) return 'another action'
  const tx = preparedTx(b.tx)
  if (!tx) return 'malformed tx'
  // Nothing that a read says stops the cancel of a recovery, nor the close of one, so their nonce is not compared.
  if (action !== 'cancel' && action !== 'close' && tx.nonce !== seen.nonce) return ANOTHER_NONCE
  const module = preparedModule(b.module, baseRegistry)
  if (!module) return 'not a recovery module'
  const want = seen.module !== 'any' ? seen.module : action === 'cancel' || action === 'close' ? module : undefined
  if (action !== 'setup' && !(want && isAddressEqual(module, want))) return 'another recovery module'
  if (action === 'setup') {
    if (!guardian || typeof b.guardian !== 'string' || !isAddress(b.guardian, { strict: false }) || !isAddressEqual(b.guardian, guardian)) return 'another guardian'
    const why = guardianSetupMismatch(tx, row.address, b, { want: [guardian, ...beside], holds: seen.holds ?? [] }, baseRegistry)
    if (why) return why
  } else if (action === 'remove') {
    // otto/mamoru#594: exactly the revoke of this guardian, after the one before it in the list the status read.
    if (!guardian || typeof b.guardian !== 'string' || !isAddress(b.guardian, { strict: false }) || !isAddressEqual(b.guardian, guardian)) return 'another guardian'
    const prev = seen.guardians && prevGuardianOf(seen.guardians, guardian)
    if (!prev) return 'not a guardian'
    if (tx.operation !== 0 || !isRevokeGuardianOnly(tx, prev, guardian, BigInt(seen.guardians!.length - 1), module)) return 'not the removal alone'
  } else if (!isCancelRecoveryOnly(tx, module)) return 'not the cancel alone'
  if (typeof b.safeTxHash !== 'string' || safeTxHashOf(row.address, row.chain_id, tx).toLowerCase() !== b.safeTxHash.toLowerCase()) return 'safeTxHash'
  return null
}

/** The guardians a prepare of the V4 remote names, or null when any of them is no address, or the one it names by itself is not among them. */
function guardiansNamed(b: PreparedRemote): Address[] | null {
  const said = Array.isArray(b.guardians) ? (b.guardians as unknown[]) : [b.guardian]
  if (![b.guardian, ...said].every((g) => typeof g === 'string' && isAddress(g, { strict: false }))) return null
  const all = said.map((g) => getAddress(g as string) as Address)
  return all.some((g) => isAddressEqual(g, b.guardian as Address)) ? all : null
}

type PreparedRemote = Prepared & { remote?: unknown; step?: unknown; offer?: { chainId?: unknown; address?: unknown; spec?: unknown } }

/**
 * otto/mamoru#508: what the operator's prepare of the V4 remote's guardian must be, rebuilt here. The remote is the one
 * the row's own keys give (verifyRemote: V4's derivation, home = this account) over `owners`, the account's current
 * confirmed owner set (account_owner_sets, else the row's: V4 derives the remote from the home's owners, so after a
 * confirmed owner change it is the new set's remote); its guardians are exactly the ones it takes from the home now (`take`,
 * otto/mamoru#613: guardiansToTake), or of those the file the account was created with, alone, which is all that an operator
 * names until every Safe is recovered; the transaction is exactly the guardian setup of that remote (nonce 0 before it exists,
 * else at its nonce) with its hash. `present` and `blocked` carry nothing to sign, and they are all that passes while the home
 * was not read (`take` null). Null when it checks out; otherwise why not.
 */
export function preparedRemoteGuardianMismatch(row: Pick<AccountRow, 'address' | 'chain_id' | 'guardian'> & Parameters<typeof accountContext>[0], body: unknown, take: readonly Address[] | null, registryOf: RemoteRegistry = defaultRemoteRegistry, owners?: readonly Address[]): string | null {
  if (typeof body !== 'object' || body === null) return 'no body'
  const b = body as PreparedRemote
  if (take === null && b.step !== 'present' && b.step !== 'blocked') return 'a transaction for guardians that were not read'
  if (take?.length === 0) return 'no guardian'
  const guardians = guardiansNamed(b)
  const exactly = (want: readonly Address[]) => guardians?.length === want.length && want.every((g) => guardians.some((x) => isAddressEqual(x, g)))
  if (take && !exactly(take) && !(row.guardian && take.some((g) => isAddressEqual(g, row.guardian as Address)) && exactly([row.guardian as Address]))) return 'another guardian'
  const o = b.offer
  if (!o || typeof o.address !== 'string' || !isAddress(o.address, { strict: false }) || typeof o.chainId !== 'number' || typeof o.spec !== 'object' || o.spec === null) return 'no remote'
  const ctx = { ...accountContext(row), ...(owners?.length ? { owners: owners.map((o) => getAddress(o)) } : {}) }
  try {
    verifyRemote(ctx, { chainId: o.chainId, address: getAddress(o.address), spec: o.spec as RemoteSpec }, registryOf)
  } catch {
    return 'not the remote of these keys'
  }
  const remote = getAddress(o.address)
  if (typeof b.remote !== 'string' || !isAddress(b.remote, { strict: false }) || !isAddressEqual(b.remote, remote) || b.chainId !== o.chainId) return 'another remote'
  const reg = registryOf(o.chainId)
  if (b.step === 'present' || b.step === 'blocked') return b.tx === undefined && b.safeTxHash === undefined ? null : 'a transaction where none is signed'
  if (!guardians || (b.step !== 'presign' && b.step !== 'setup')) return 'another step'
  const tx = preparedTx(b.tx)
  if (!tx) return 'malformed tx'
  if (typeof b.safeTxHash !== 'string') return 'safeTxHash'
  if (b.step === 'presign') {
    const want = v4RemoteGuardianTx({ address: remote }, ctx.owners as Address[], guardians, reg)
    if (tx.nonce !== 0n || !isAddressEqual(tx.to, want.to) || tx.operation !== want.operation || tx.data.toLowerCase() !== want.data.toLowerCase()) return 'not the remote guardian setup alone'
    if (v4RemoteGuardianHash({ address: remote, chainId: o.chainId }, ctx.owners as Address[], guardians, reg).toLowerCase() !== b.safeTxHash.toLowerCase()) return 'safeTxHash'
    return null
  }
  if (guardians.length !== 1 || !isGuardianSetupOnly(tx, remote, guardians[0]!, reg)) return 'not the remote guardian setup alone'
  if (safeTxHashOf(remote, o.chainId, tx).toLowerCase() !== b.safeTxHash.toLowerCase()) return 'safeTxHash'
  return null
}

/** An answer to a send that says nothing of what became of it: a failure of the operator that is not one of its refusals, or a gateway's. */
function uncertain(r: { status: number; text: string }): boolean {
  if (r.status < 500) return false
  if (r.status === 500) return true
  try {
    return typeof (JSON.parse(r.text) as { code?: unknown } | null)?.code !== 'string'
  } catch {
    return true
  }
}

/** The owners the account was created with, or none when the stored list does not parse. */
function knownOwners(row: Pick<AccountRow, 'owners_json'>): string[] {
  try {
    const v = JSON.parse(row.owners_json) as unknown
    return Array.isArray(v) ? v.filter((o): o is string => typeof o === 'string' && isAddress(o, { strict: false })) : []
  } catch {
    return []
  }
}

/**
 * otto/mamoru#493: a deployed status gets `unusableOwners`: owners of the Safe Mamoru cannot sign with, so the app never
 * counts them as a signing method: any owner Mamoru does not know how to sign with. A second passkey (#496) is one until it
 * can approve on every Safe of the account (`counted`, otto/mamoru#613, approver.ts approvingPasskeys).
 * Anything that does not parse passes through untouched.
 */
export async function withUnusableOwners(db: Db, row: Pick<AccountRow, 'account_key' | 'owners_json'>, r: { status: number; text: string; type: string }, counted: ReadonlySet<string> = new Set()): Promise<{ status: number; text: string; type: string }> {
  if (r.status !== 200) return r
  let body: unknown
  try {
    body = JSON.parse(r.text)
  } catch {
    return r
  }
  if (typeof body !== 'object' || body === null || (body as { state?: unknown }).state !== 'deployed') return r
  // Fail closed (Security panel round 2, review): an owner on the Safe counts as a signing method only when Mamoru knows
  // how it signs: the account's passkey (the shared WebAuthn signer), an owner the account was created with, or a
  // wallet its owner proved to hold, or a passkey it knows that can approve on every Safe of the account. Anything else on
  // chain (a second passkey the app cannot approve with yet, or a WebAuthn owner added outside Mamoru) is listed as
  // unusable: shown, never counted.
  const set = await db.prepare('SELECT backup, backup_kind FROM account_owner_sets WHERE account_key = ?').bind(row.account_key).first<{ backup: string; backup_kind: string }>()
  // otto/mamoru#636: that record names the last signer added, so the ones before it are read from their own.
  const proven = await provenSigners(db, row.account_key)
  const wallets = [...proven].filter(([, kind]) => kind === 'wallet').map(([signer]) => signer)
  const known = new Set<string>([address('SafeWebAuthnSharedSigner', baseRegistry), ...knownOwners(row), ...(set && set.backup_kind === 'wallet' ? [set.backup] : []), ...wallets, ...counted].map((a) => a.toLowerCase()))
  const owners = Array.isArray((body as { owners?: unknown }).owners) ? ((body as { owners: unknown[] }).owners.filter((o) => typeof o === 'string') as string[]).map((o) => o.toLowerCase()) : []
  const unusableOwners = owners.filter((o) => !known.has(o))
  // otto/mamoru#594: what Mamoru knows of each owner it added, for the signers list (labels only, never a count).
  const ownerKinds: Record<string, 'wallet' | 'passkey'> = {}
  for (const [signer, kind] of proven) if (owners.includes(signer)) ownerKinds[signer] = kind
  if (set && (set.backup_kind === 'wallet' || set.backup_kind === 'passkey') && owners.includes(set.backup.toLowerCase())) ownerKinds[set.backup.toLowerCase()] = set.backup_kind
  // `counted` are passkeys too: the one a recovery installed has no other record here (otto/mamoru#613).
  for (const p of [...(await knownSecondPasskeys(db, row.account_key)), ...counted]) if (owners.includes(p)) ownerKinds[p] = 'passkey'
  return { ...r, text: JSON.stringify({ ...(body as Record<string, unknown>), unusableOwners, ownerKinds }) }
}

/**
 * otto/mamoru#615: the operator's status as the rules of this side read it, for whatever asks how many ways in an account has. Its
 * owners by what Mamoru knows of them here (`withUnusableOwners`), and its guardians by `withTeamsKnown`. Null when it is not a status,
 * or could not be told.
 */
export async function statusForRules(env: Env, row: Pick<AccountRow, 'account_key' | 'owners_json'>, r: { status: number; text: string; type: string }, counted?: ReadonlySet<string>): Promise<SecurityStatus | null> {
  if (r.status !== 200) return null
  try {
    const status = JSON.parse((await withUnusableOwners(env.DB, row, r, counted)).text) as SecurityStatus | null
    return status?.state === 'deployed' ? withTeamsKnown(teamSafes(env), status) : status
  } catch (e) {
    console.error('guardian status not read', e instanceof Error ? e.message : String(e))
    return null
  }
}

/**
 * otto/mamoru#613 (spec 018 RC-14), #671: a Safe of the account on another network as the rules read it (`statusThere`), from what two
 * providers of each network say of it and of the home now, with the owners Mamoru cannot sign with there left out of the count. `there`:
 * what was read of it, its nonce too. `going`: the guardian that is being taken off. `letGo`: a signer that the home let go already, so this
 * Safe ends with the owners that the home has, and its second passkeys count with their flag off since (#671). That is never more than the
 * home counted: one it did not count, with the flag off then too, was beside a wallet that it did, and that wallet is an owner here as well.
 * `last`: what is said when nothing would be left there. Null: not read, or whose its guardians are cannot be told.
 */
export async function waysInThere(c: Context<AppEnv>, row: AccountRow, at: { chainId: ChainThere; safe: Address }, { going, letGo = false }: { going?: Address; letGo?: boolean } = {}): Promise<{ status: DeployedStatus; there: WaysInAnswer; last: string } | null> {
  const teams = teamSafes(c.env)
  if (teams === 'unread') return null
  const [home, read] = await Promise.all([readGuardiansTwice(c.var.chainFetch, ownerRpcUrls(c.env, BASE), BASE, row.address), readWaysInTwice(c.var.chainFetch, ownerRpcUrls(c.env, at.chainId), at.chainId, at.safe)])
  if (home.kind !== 'safe' || read.kind !== 'safe') return null
  const counted = await approvingThere(c.env.DB, row, read, letGo)
  if (!counted) return null
  const onHome = home.modules.filter((m) => m.on).length > 1 ? null : home.guardians
  const said = statusThere({ safe: at.safe, chainId: at.chainId, read, onHome, teams, ...(going ? { going } : {}) })
  const status = await statusForRules(c.env, row, { status: 200, type: 'application/json', text: JSON.stringify(said) }, counted)
  return status?.state === 'deployed' ? { status, there: read, last: lastMethodThere(at.chainId, !!onHome) } : null
}

/**
 * otto/mamoru#615: a deployed status with what is known of the team's Safes among its guardians; none is offered here. The operator has
 * its own configuration and has read those Safes, this side has the environment's: whichever of the two trusts a guardian less is right
 * about it, so one that needs a single key for either needs one, and one that does not count for either does not, and needs one too. When
 * a value of this side cannot be read any guardian may be one of those, and none is a way back to count on. What the operator says does
 * not count can still go.
 */
function withTeamsKnown(teams: TeamsKnown, status: DeployedStatus): DeployedStatus {
  const own = teams === 'unread' ? null : teams
  const on = status.moduleEnabled ? status.guardians.map((g) => g.toLowerCase()) : []
  const [mine, theirs] = [teamOf(own, on), status.team?.on ? on.find((g) => g === status.team!.address?.toLowerCase()) : undefined]
  const team = [...(mine ? [{ address: mine.address.toLowerCase(), keys: teamKeys(mine) }] : []), ...(theirs ? [{ address: theirs, keys: status.team!.keys === 2 ? (2 as const) : (1 as const) }] : [])].sort((a, b) => a.keys - b.keys)[0]
  const said = (status.uncountedGuardians ?? []).map((g) => g.toLowerCase())
  const uncounted = on.filter((g) => said.includes(g) || !teamCounts(own, g, () => true))
  return { ...status, team: { offered: false, address: team?.address ?? null, on: !!team, keys: team ? (uncounted.includes(team.address) ? 1 : team.keys) : null }, ...(uncounted.length ? { uncountedGuardians: uncounted } : {}), ...(teams === 'unread' && on.length ? { guardiansIndependent: false } : {}) }
}
type DeployedStatus = Extract<SecurityStatus, { state: 'deployed' }>

/** RC-07: the status with the passkeys that approve on each Safe now; a status that is not a deployed Safe's passes as it came. */
function withPasskeysOn(r: { status: number; text: string; type: string }, passkeysOn: PasskeysOnSafe[] | null): { status: number; text: string; type: string } {
  if (!passkeysOn) return r
  try {
    const body = JSON.parse(r.text) as { state?: unknown }
    return body?.state === 'deployed' ? { ...r, text: JSON.stringify({ ...body, passkeysOn }) } : r
  } catch {
    return r
  }
}

/**
 * otto/mamoru#613: the home's owners as two providers say now, with the ones its sessions were issued under (read first,
 * accounts/session-owners.ts). Null while second_passkey_live is off, or when that could not be read.
 */
async function homeSeen(c: Context<AppEnv>, row: AccountRow): Promise<{ held: Held; read: OwnersRead } | null> {
  try {
    if (!(await secondPasskeyLive(c.env.DB))) return null
    const held = await heldOf(c.env.DB, row.account_key)
    return held && { held, read: await readOwnersTwice(c.var.chainFetch, ownerRpcUrls(c.env, row.chain_id), row.chain_id, row.address, held.session_owners_block ?? 0) }
  } catch (e) {
    console.error('home owners not read', e instanceof Error ? e.message : String(e))
    return null
  }
}

export function guardianRoutes(operatorFetch: OperatorFetch, remoteRegistry: RemoteRegistry = defaultRemoteRegistry) {
  const routes = new Hono<AppEnv>()

  /** The signed-in owner's Base home row for the path's key, or a response that says why not. */
  const homeRow = async (c: Context<AppEnv>): Promise<AccountRow | Response> => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
    const accountKey = c.req.param('accountKey') ?? ''
    if (!SLEEVE_KEY.test(accountKey)) return accountNotFound(c)
    const row = await ownedSleeve(c, session.userId, accountKey)
    if (!row) return accountNotFound(c)
    c.set('accountKey', row.account_key)
    if (row.chain_id !== BASE || row.remote_json) return apiError(c, 409, 'Set up the recovery file from your account on Base.', 'GUARDIAN_NOT_OFFERED')
    return row
  }

  /**
   * The cancel and the status: the owner's Base account and nothing else. Never refused for what else the account holds:
   * a recovery that waits must always be visible and cancellable.
   */
  const ownBaseRow = async (c: Context<AppEnv>): Promise<AccountRow | Response> => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
    const accountKey = c.req.param('accountKey') ?? ''
    if (!SLEEVE_KEY.test(accountKey)) return accountNotFound(c)
    const row = await ownedSleeve(c, session.userId, accountKey)
    if (!row) return accountNotFound(c)
    c.set('accountKey', row.account_key)
    if (row.chain_id !== BASE) return apiError(c, 409, 'Your recovery file is on your account on Base.', 'GUARDIAN_NOT_OFFERED')
    return row
  }

  const readJson = async (c: Context<AppEnv>): Promise<Record<string, unknown> | Response> => {
    const declared = Number(c.req.header('content-length') ?? '0')
    if (declared > MAX_BODY_BYTES) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    const text = await c.req.text()
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    try {
      const v = JSON.parse(text || '{}') as unknown
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    } catch {
      return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    }
  }

  /** Of a send whose answer did not come: the transaction may be on its way, so never "nothing was sent". */
  const unknownSend = (c: Context<AppEnv>) => apiError(c, 504, 'No answer arrived, and this may have gone through. Look at your account again in a minute before you try once more.', 'GUARDIAN_UNKNOWN')

  /** A signed request of `/api/accounts/<key>/<what>` at the operator of the row's chain. `sends`: it may put a transaction on its way. */
  const operatorCall = async (c: Context<AppEnv>, row: AccountRow, method: 'GET' | 'POST', what: string, body = '', always = false, approver?: ApproverKey, sends = false): Promise<{ status: number; text: string; type: string } | Response> => {
    const env = c.env
    const operatorUrl = operatorUrlFor(env, row.chain_id)
    // The cancel and the status do not wait for live funds: an owner can always see and stop a recovery.
    if ((!always && !liveFunds(env)) || !env.OPERATOR_SECRET || !operatorUrl) return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    const path = `/api/accounts/${row.account_key}/${what}`
    const header = base64url(JSON.stringify(accountContext(row, approver)))
    const ts = Math.floor(Date.now() / 1000).toString()
    const sig = await operatorSignature(env.OPERATOR_SECRET, method, path, header, body, ts)
    try {
      const res = await operatorFetch(operatorUrl + path, {
        method,
        headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, accept: 'application/json', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(method === 'POST' ? { body } : {}),
        signal: AbortSignal.timeout(OPERATOR_TIMEOUT_MS),
      })
      return { status: res.status, text: await res.text(), type: res.headers.get('content-type') ?? 'application/json' }
    } catch (e) {
      console.error('operator unreachable', e instanceof Error ? e.message : String(e))
      if (sends) return unknownSend(c)
      return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    }
  }

  const pass = (r: { status: number; text: string; type: string }) => new Response(r.text, { status: r.status, headers: { 'content-type': r.type, 'cache-control': 'no-store' } })

  type PreparedAs = { a: Approvals | null; r: { status: number; text: string; type: string } | Response; by: AccountPasskey | null }
  /**
   * otto/mamoru#613 (spec 018 RC-02, RC-07): a prepare for the passkey that will approve it (approver.ts prepareFor), and the
   * send of the approval the body names. A cancel is any approving passkey's; the rest also needs approve_any_passkey.
   * `owners`: the ones of the Safe it runs on, when they are known.
   */
  const operatorPrepare = async (c: Context<AppEnv>, row: AccountRow, what: string, body: string, op: 'cancel' | 'owner' = 'owner', owners?: readonly Address[]): Promise<PreparedAs> => {
    const a = await approvalsOf(c, row, op)
    return { a, ...(await prepareFor(a, (approver) => operatorCall(c, row, 'POST', what, body, op === 'cancel', approver), owners)) }
  }
  const operatorSend = async (c: Context<AppEnv>, row: AccountRow, what: string, body: string, credentialId: unknown, op: 'cancel' | 'owner' = 'owner') => {
    const approver = approverNamed(c, await approvalsOf(c, row, op), credentialId)
    if (approver instanceof Response) return approver
    const r = await operatorCall(c, row, 'POST', what, body, op === 'cancel', approver, true)
    return !(r instanceof Response) && uncertain(r) ? unknownSend(c) : r
  }

  /**
   * otto/mamoru#615: the team's Safe in a deployed status. `on`: one that this environment's configuration or the operator's says is or
   * was the team's (`withTeamsKnown`). `offered` only when recovery and the team are on for the account and the operator, which reads that
   * Safe and knows whether this account can take it, offers the same one as this side. With none configured, or when any of it could not be
   * told, not offered, whatever the operator says.
   */
  const withTeam = async (c: Context<AppEnv>, row: AccountRow, r: { status: number; text: string; type: string }) => {
    if (r.status !== 200) return r
    let body: SecurityStatus
    try {
      body = JSON.parse(r.text) as SecurityStatus
    } catch {
      return r
    }
    // Of a Safe that is not there, or was not read, nobody can say it.
    if (body?.state !== 'deployed') return body && 'team' in body ? { ...r, text: JSON.stringify({ ...body, team: undefined }) } : r
    let told: DeployedStatus = { ...body, team: { offered: false, address: null, on: false, keys: null } }
    try {
      const teams = teamSafes(c.env)
      told = withTeamsKnown(teams, body)
      if (!told.team!.on && teams && body.team?.offered === true) {
        const now = await teamOffered(c.env.DB, teams, row)
        if (now && body.team.address?.toLowerCase() === now.address.toLowerCase()) told.team = { offered: true, address: now.address.toLowerCase(), on: false, keys: teamKeys(now) }
      }
    } catch (e) {
      console.error('team Safe not told', e instanceof Error ? e.message : String(e))
    }
    return { ...r, text: JSON.stringify(told) }
  }

  /** The answer to a prepare that is not what was asked for: nothing of it passes. For the nonce alone, `anotherNonce` says why it can be asked again. */
  const unconfirmed = (c: Context<AppEnv>, row: AccountRow, what: string, why: string) => {
    const again = why === ANOTHER_NONCE
    console.error(`${again ? '[alert] ' : ''}guardian ${what} refused for ${row.account_key}: ${why}`)
    return apiError(c, 502, `Mamoru could not confirm what you are about to approve. Nothing was signed.${again ? ' Try again in a minute.' : ''}`, 'BUILD_MISMATCH')
  }

  /**
   * A 200 prepare passes only when it is exactly what was asked for. What a setup rests on (which module is on, who is on each,
   * whether a recovery waits), and the nonce of a setup and of a removal, is read here by two providers: the operator that says so is the
   * one being checked. A Safe that has something
   * to sign is there: providers that find none are behind, and that is "not read", as everywhere below.
   */
  const checked = async (c: Context<AppEnv>, row: AccountRow, action: 'setup' | 'cancel' | 'close' | 'remove', guardian: Address | null, p: PreparedAs, seen: SeenOnAccount = {}, beside: readonly Address[] = []) => {
    const { r } = p
    if (r instanceof Response) return r
    if (r.status !== 200) return pass(r)
    let parsed: unknown
    try {
      parsed = JSON.parse(r.text)
    } catch {
      parsed = null
    }
    let known = seen
    if (action !== 'cancel' && action !== 'close') {
      const read = await readGuardiansAtNonceTwice(c.var.chainFetch, ownerRpcUrls(c.env, row.chain_id), row.chain_id, row.address)
      if (read.kind !== 'safe') return apiError(c, 503, NOT_READ, 'CHAIN_UNREADABLE')
      known = action === 'setup' ? { holds: read.modules, nonce: read.nonce } : { ...seen, nonce: read.nonce }
    }
    const why = preparedGuardianMismatch(row, action, guardian, parsed, known, beside)
    return why ? unconfirmed(c, row, `${action} prepare`, why) : pass(await answerWithCredentials(c, p.a, p.by, r))
  }

  /**
   * Whether `guardian` can go from one Safe of the account: `removalVerdict`, the one rule, on the home as its operator reads it and on
   * another Safe as two providers of its network do (`statusThere`), with the owners Mamoru cannot sign with there left out of the
   * count. The operators ask too, and count every owner: whose key each one is, only this side knows. `asks`: nothing is prepared yet, or
   * it is about to be sent. A refusal, or the Safe it read; `there`, what another Safe's modules hold and its nonce, of that same read.
   */
  const removalRule = async (c: Context<AppEnv>, row: AccountRow, at: 'home' | { chainId: ChainThere; safe: unknown }, guardian: Address, asks: 'prepared' | 'sent'): Promise<Response | { safe: Address; status: DeployedStatus; owners: Address[]; there: WaysInAnswer | null }> => {
    const unread = () => apiError(c, 503, `Mamoru could not read your account just now. Nothing was ${asks}. Try again in a minute.`, 'SIGNER_NOT_READ')
    let status: SecurityStatus | null
    let there: WaysInAnswer | null = null
    let last: string | null = null
    if (at === 'home') {
      const st = await operatorCall(c, row, 'GET', 'guardian', '', true)
      if (st instanceof Response) return st
      status = await statusForRules(c.env, row, st, (await approvingPasskeys(c, row))?.counted)
    } else {
      const named = typeof at.safe === 'string' && isAddress(at.safe, { strict: false }) ? (getAddress(at.safe) as Address) : null
      const safe = named ?? ((at.chainId === ETHEREUM ? row.address : (await designCRow(c.env.DB, row))?.address) as Address | undefined)
      if (!safe || (at.chainId === ETHEREUM && !isAddressEqual(safe, row.address))) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
      const read = await waysInThere(c, row, { chainId: at.chainId, safe }, { going: guardian })
      if (!read) return unread()
      ;({ status, there, last } = read)
    }
    if (!status || status.state !== 'deployed') return unread()
    const owners = status.owners.map((o) => getAddress(o) as Address)
    const signer = hintedOwner(await approvalsOf(c, row, 'owner'), owners) ?? address('SafeWebAuthnSharedSigner', baseRegistry)
    const verdict = removalVerdict(status, signer, { kind: 'recovery-file', address: guardian }, false)
    if (verdict.ok) return { safe: getAddress(status.safe) as Address, status, owners, there }
    return apiError(c, 409, last && verdict.code === 'SIGNER_LAST_METHOD' ? last : verdict.message, verdict.code)
  }

  /** The Safe that a stop names on another network, when it is the account's: by the owners it was made with, or as the watch found it (otto/mamoru#652). */
  const stopThere = async (c: Context<AppEnv>, row: AccountRow, chainId: ChainThere, said: unknown): Promise<Address | null> => {
    const there = await safeThere(c.env.DB, row, chainId, said, remoteRegistry)
    const { safe, chainId: on } = (said ?? {}) as { safe?: unknown; chainId?: unknown }
    if (there || on !== chainId || typeof safe !== 'string' || !isAddress(safe, { strict: false })) return there
    return (await watchedAsOf(c.env.DB, row, chainId, safe)) ? (getAddress(safe) as Address) : null
  }

  /** What the operator prepared for a Safe on another network: which one of the account's it is, or the answer when it is none, or no prepare. */
  const aboutThere = async (c: Context<AppEnv>, row: AccountRow, action: string, chainId: ChainThere, p: PreparedAs) => {
    if (p.r instanceof Response) return p.r
    if (p.r.status !== 200) return pass(p.r)
    let parsed: unknown
    try {
      parsed = JSON.parse(p.r.text)
    } catch {
      parsed = null
    }
    const refuse = (why: string) => unconfirmed(c, row, `${action} on ${chainId}`, why)
    // A stop is for every Safe the owner was shown a recovery of too.
    const there = action === 'cancel' || action === 'close' ? await stopThere(c, row, chainId, parsed) : await safeThere(c.env.DB, row, chainId, parsed, remoteRegistry)
    if (there) return { r: p.r, parsed, refuse, there }
    // The operator says it is the account's, and nothing this side knows does: one of the two is wrong, and the owner cannot do anything about it.
    if (chainId === MONAD) console.error(`[alert] guardian ${action} on ${chainId} for ${row.account_key}: the Safe that the operator names is of no owners this account has or had`)
    return refuse('not a Safe of the account')
  }

  /**
   * RC-26, RC-28: where a recovery is stopped: the home when no network is named; on another one, the Safe the owner was shown. `module`:
   * the one of the request they were shown (otto/mamoru#615), so that with two the one they cancel is that one; absent, their page knows
   * it by its end alone, which it compares. Null: it is not one of those, or a Safe on Base or Ethereum that is not at the account's address.
   */
  const stopAt = (row: AccountRow, body: Record<string, unknown>): { chainId: typeof BASE | ChainThere; safe?: Address; module?: Address } | null => {
    const chainId = body.chainId === undefined || body.chainId === BASE ? BASE : isChainThere(body.chainId) ? body.chainId : null
    const safe = typeof body.safe === 'string' && isAddress(body.safe, { strict: false }) ? (getAddress(body.safe) as Address) : undefined
    if (chainId === null || (safe === undefined && (body.safe !== undefined || chainId !== BASE))) return null
    if (safe && chainId !== MONAD && !isAddressEqual(safe, row.address)) return null
    const module = body.module === undefined ? undefined : preparedModule(body.module, registryFor(chainId))
    return module === null ? null : { chainId, ...(safe ? { safe } : {}), ...(module ? { module } : {}) }
  }

  /**
   * RC-26, RC-28: the prepare that stops a recovery on one Safe of the account: `cancel`, the request that waits there; `close`, the one
   * its file signed that never got there. The owner signs the same for both, a cancel, and it is passed on only when it is that alone.
   */
  const prepareStop = async (c: Context<AppEnv>, action: 'cancel' | 'close') => {
    const row = await ownBaseRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const on = stopAt(row, body)
    if (!on) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const { chainId, safe, module } = on
    const asked = { ...(chainId === BASE ? {} : { chainId }), ...(safe ? { safe } : {}), ...(module ? { module } : {}) }
    const p = await operatorPrepare(c, row, `guardian/${action}/prepare`, JSON.stringify(asked), 'cancel')
    if (chainId === BASE) return checked(c, row, action, null, p, { module: module ?? 'any' })
    const a = await aboutThere(c, row, action, chainId, p)
    if (a instanceof Response) return a
    const why = isAddressEqual(a.there, safe!) ? stopMismatch({ safe: a.there, chainId, body: a.parsed, action, module: module ?? null }) : 'another Safe than the one that was named'
    return why ? a.refuse(why) : pass(await answerWithCredentials(c, p.a, p.by, a.r))
  }

  /** Its approval, sent. The request that a cancel stopped goes from Home at once: advisory, only the watch's next read of the chain ends it, or shows it again. */
  const sendStop = async (c: Context<AppEnv>, action: 'cancel' | 'close') => {
    const row = await ownBaseRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const on = stopAt(row, body)
    if (!on) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    // The one on Monad has to be the account's too before anything is sent. One that follows the home is told by its prepare (`offer`), given back.
    const { offer, chainId: _, ...approval } = body
    if (on.chainId === MONAD && !(await stopThere(c, row, MONAD, { chainId: MONAD, safe: on.safe, offer }))) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const r = await operatorSend(c, row, `guardian/${action}`, JSON.stringify({ ...approval, ...(on.chainId === BASE ? {} : { chainId: on.chainId }) }), body.credentialId, 'cancel')
    if (r instanceof Response) return r
    if (r.status === 200 && action === 'cancel') {
      try {
        await claimCancelled(c.env.DB, JSON.parse(r.text), { chainId: on.chainId, safe: on.safe ?? row.address }, c.var.now())
      } catch (e) {
        console.error('recovery requests not updated after the cancel', e instanceof Error ? e.message : String(e))
      }
    }
    return pass(r)
  }

  /**
   * otto/mamoru#613 (spec 018 RC-11, RC-14): a set-up or a removal on the account's Safe on another network. Asked of the home's
   * operator, and passed on only when it is exactly what two providers of each network say it has to be. A set-up names nobody: the
   * guardians are the home's.
   */
  const preparedThere = async (c: Context<AppEnv>, row: AccountRow, action: 'setup' | 'remove', body: Record<string, unknown>) => {
    const { chainId } = body
    const guardian = action === 'remove' && typeof body.guardian === 'string' && isAddress(body.guardian, { strict: false }) ? (getAddress(body.guardian) as Address) : null
    if (!isChainThere(chainId) || (body.safe !== undefined && (typeof body.safe !== 'string' || !isAddress(body.safe, { strict: false }))) || (action === 'remove' && !guardian)) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    // A removal answers to the rule of the account before anything is prepared, on the Safe that was named; that it is the account's is
    // checked with the answer, as for a set-up.
    const rule = guardian ? await removalRule(c, row, { chainId, safe: body.safe }, guardian, 'prepared') : null
    if (rule instanceof Response) return rule
    const safe = rule?.safe ?? body.safe
    const asked = { chainId, ...(safe !== undefined ? { safe } : {}), ...(guardian ? { guardian } : {}) }
    const p = await operatorPrepare(c, row, action === 'setup' ? 'guardian/prepare' : 'guardian/remove/prepare', JSON.stringify(asked), 'owner', rule?.owners)
    const a = await aboutThere(c, row, action, chainId, p)
    if (a instanceof Response) return a
    const { r, parsed, refuse, there } = a
    if (safe !== undefined && !isAddressEqual(safe as Address, there)) return refuse('another Safe than the one that was named')
    const about = { safe: there, chainId, body: parsed }
    let why: string | null
    if (guardian && rule?.there) why = mismatchThere({ ...about, there: rule.there.modules, nonce: rule.there.nonce, action: 'remove', guardian })
    else {
      const teams = teamSafes(c.env)
      if (teams === 'unread') return apiError(c, 503, NOT_READ, 'CHAIN_UNREADABLE')
      const [home, held] = await Promise.all([readGuardiansTwice(c.var.chainFetch, ownerRpcUrls(c.env, BASE), BASE, row.address), readGuardiansAtNonceTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, there)])
      if (home.kind !== 'safe' || held.kind !== 'safe') return apiError(c, 503, NOT_READ, 'CHAIN_UNREADABLE')
      const take = guardiansToTake(home.modules, (await teamOffered(c.env.DB, teams, row))?.address ?? null, teams)
      why = typeof take === 'string' ? take : mismatchThere({ ...about, there: held.modules, nonce: held.nonce, action: 'setup', take, onHome: home.guardians })
    }
    return why ? refuse(why) : pass(await answerWithCredentials(c, p.a, p.by, r))
  }

  // Security panel round 2 (#496): the key and credential id of a second passkey on the account's Safe, kept to sign in and
  // approve with it (otto/mamoru#613; until it can, it is never counted: withUnusableOwners). Bound by the key alone:
  // its proxy address must be the account's confirmed passkey backup, or, when that record is missing (its write failed
  // after the add landed), an owner of the Safe as read from chain now. The credential id is what a sign-in finds the
  // account by, so it is never one another account, a pending sign-up or a recovery names, whatever the flag says: such an id
  // would sign in to neither (RC-09). While second passkeys do not sign in (second_passkey_live off) a later call still
  // replaces it, and the change is logged; once they do it is never replaced (a wrong one goes with its passkey: removed and
  // added again).
  routes.post('/:accountKey/second-passkey', async (c) => {
    const row = await ownBaseRow(c)
    if (row instanceof Response) return row
    const b = await readJson(c)
    if (b instanceof Response) return b
    const key = proofKey({ x: b.x, y: b.y })
    const credentialId = b.credentialId
    if (!key || typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId)) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    let proxy: Address
    try {
      proxy = passkeyOwner(key.x, key.y, baseRegistry).address
    } catch {
      return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    }
    const db = c.env.DB
    const live = await secondPasskeyLive(db)
    const set = await db.prepare("SELECT backup FROM account_owner_sets WHERE account_key = ? AND backup_kind = 'passkey'").bind(row.account_key).first<{ backup: string }>()
    let bound = !!set && isAddress(set.backup, { strict: false }) && isAddressEqual(set.backup as Address, proxy)
    if (!bound) {
      const r = await operatorCall(c, row, 'GET', 'guardian', '', true)
      if (r instanceof Response) return r
      try {
        const st = JSON.parse(r.text) as { state?: unknown; owners?: unknown }
        bound = r.status === 200 && st.state === 'deployed' && Array.isArray(st.owners) && st.owners.some((o) => typeof o === 'string' && o.toLowerCase() === proxy.toLowerCase())
      } catch {
        bound = false
      }
    }
    if (!bound) return apiError(c, 409, 'That passkey is not a signer of this account.', 'SECOND_PASSKEY_NOT_CONFIRMED')
    const before = await db.prepare('SELECT credential_id FROM second_passkeys WHERE account_key = ? AND proxy = ?').bind(row.account_key, proxy.toLowerCase()).first<{ credential_id: string }>()
    if (before && before.credential_id !== credentialId) {
      if (live) return apiError(c, 409, 'That passkey is already recorded.', 'SECOND_PASSKEY_NOT_CONFIRMED')
      console.log(`second passkey ${row.account_key.slice(0, 8)} ${proxy}: credential id replaced`)
    }
    // The passkey the account was created with, added as its own owner: the account names it already, and once is enough.
    const first = proofKey({ x: row.passkey_x, y: row.passkey_y })
    if (credentialId === row.passkey_credential_id && first?.x === key.x && first.y === key.y) return c.json({ ok: true as const, proxy }, 200, { 'cache-control': 'no-store' })
    // The same answer as a passkey that is no signer here: whose it is is not told.
    const elsewhere = () => {
      console.warn(`second passkey ${row.account_key.slice(0, 8)} ${proxy}: its credential id is named elsewhere, refused`)
      return apiError(c, 409, 'That passkey is not a signer of this account.', 'SECOND_PASSKEY_NOT_CONFIRMED')
    }
    if (await credentialElsewhere(db, row.account_key, proxy, credentialId)) return elsewhere()
    const hex = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}`
    try {
      await db
        .prepare('INSERT INTO second_passkeys (account_key, proxy, credential_id, x, y, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(account_key, proxy) DO UPDATE SET credential_id = excluded.credential_id')
        .bind(row.account_key, proxy.toLowerCase(), credentialId, hex(key.x), hex(key.y), c.var.now().toISOString())
        .run()
    } catch (e) {
      // Taken since it was looked up: D1 refuses it (migration 0056).
      if (!takenElsewhere(e)) throw e
      return elsewhere()
    }
    return c.json({ ok: true as const, proxy }, 200, { 'cache-control': 'no-store' })
  })

  routes.get('/:accountKey/guardian', async (c) => {
    const row = await ownBaseRow(c)
    if (row instanceof Response) return row
    const r = await operatorCall(c, row, 'GET', 'guardian', '', true)
    if (r instanceof Response) return r
    // Never from an /ops view, which only reads and is not told credential ids.
    const seen = r.status === 200 && !c.var.opsView ? await homeSeen(c, row) : null
    const passkeys = r.status === 200 ? await approvingPasskeys(c, row, seen?.read) : null
    const out = await withTeam(c, row, await withUnusableOwners(c.env.DB, row, r, passkeys?.counted))
    if (!passkeys || c.var.opsView) return pass(out)
    // otto/mamoru#613 (spec 018 RC-09): a removal whose answer was lost is settled here, and one made outside Mamoru is seen
    // here, so the removed signer's sessions end. Neither is what was asked: a failure leaves it to the next reader, and one
    // that fails does not keep the other from running.
    try {
      await settleRemoval(c.env, c.var.chainFetch, row, c.var.now().toISOString())
    } catch (e) {
      console.error('removal of a signer not settled', e instanceof Error ? e.message : String(e))
    }
    try {
      if (seen?.read.kind === 'safe') await sessionsUnder(c.env.DB, seen.held, seen.read, false)
    } catch (e) {
      console.error('signers of the home not compared', e instanceof Error ? e.message : String(e))
    }
    return pass(withPasskeysOn(out, passkeys.perSafe))
  })

  // otto/mamoru#613 (spec 018 RC-10): the guardians on every Safe of the account, read from each network when it is asked: for the
  // panel as it opens and after each approval, never on a timer. No flag hides it, as the status of the home.
  routes.get('/:accountKey/guardian/safes', async (c) => {
    const row = await ownBaseRow(c)
    if (row instanceof Response) return row
    const r = await operatorCall(c, row, 'GET', 'guardian/safes', '', true)
    if (r instanceof Response) return r
    if (r.status !== 200) return pass(r)
    try {
      const teams = teamSafes(c.env)
      const now = await teamOffered(c.env.DB, teams, row).catch((e: unknown) => (console.error('team Safe not told', e instanceof Error ? e.message : String(e)), null))
      return pass({ ...r, text: JSON.stringify(withTeamThere(JSON.parse(r.text) as AccountGuardiansJson, teams, now?.address ?? null)) })
    } catch (e) {
      console.error('guardians of every Safe not read', e instanceof Error ? e.message : String(e))
      return apiError(c, 503, 'Mamoru could not read your account just now. Try again in a minute.', 'CHAIN_UNREADABLE')
    }
  })

  // otto/mamoru#512, behind the /ops flag recovery_alert_banner (not guardian_recovery: the warning never waits for the flag
  // that lets an account start a recovery): the recovery requests pending on the Safes of the signed-in
  // owner's accounts (every chain), as the operators' watch reported them (recovery-watch.ts). Home shows a banner for each.
  routes.get('/:accountKey/recovery-requests', async (c) => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
    const accountKey = c.req.param('accountKey') ?? ''
    if (!SLEEVE_KEY.test(accountKey)) return accountNotFound(c)
    const row = await ownedSleeve(c, session.userId, accountKey)
    if (!row) return accountNotFound(c)
    c.set('accountKey', row.account_key)
    const flags = await accountFlagsFor(c.env.DB, ['recovery_alert_banner'], { accountKey: row.account_key, address: row.address, env: row.env })
    if (!flags.recovery_alert_banner) return apiError(c, 404, 'Not found.', 'RECOVERY_NOT_OFFERED')
    try {
      return c.json({ requests: await pendingRecoveriesOfUser(c.env.DB, session.userId) }, 200, { 'cache-control': 'no-store' })
    } catch (e) {
      console.error('recovery requests read failed', e instanceof Error ? e.message : String(e))
      return apiError(c, 503, 'Could not read your account just now.', 'RECOVERY_REQUESTS_UNAVAILABLE')
    }
  })

  /**
   * otto/mamoru#613 (spec 018 RC-14): an account created with its recovery file has one while its home holds it, as two providers say; once
   * it was taken off, another one can be set up. The refusal, or null for none. Nothing is read for an account created with none, nor
   * where no file is offered. That Safe was made with the file, so any read of the Safe without it is of after it was taken off, and
   * no block has to be asked for: an old one can only show the file and refuse. That rests on one thing, that the Safe was made with that
   * file, as `guardianFollow` does. One that is not made yet will have it. Not known is no refusal for good: later.
   */
  const holdsCreationFile = async (c: Context<AppEnv>, row: AccountRow): Promise<Response | null> => {
    const { guardian } = row
    if (!guardian) return null
    const home = (await fileOffered(c.env.DB, row)) ? await readGuardiansTwice(c.var.chainFetch, ownerRpcUrls(c.env, BASE), BASE, row.address) : null
    if (home?.kind === 'unread') return apiError(c, 503, NOT_READ, 'CHAIN_UNREADABLE')
    if (home?.kind === 'safe' && !home.guardians.some((g) => isAddressEqual(g, guardian as Address))) return null
    return apiError(c, 409, 'Your account already has a recovery file.', 'GUARDIAN_PRESENT')
  }

  routes.post('/:accountKey/guardian/challenge', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const has = await holdsCreationFile(c, row)
    if (has) return has
    // otto/mamoru#512 (review): a recovery file is set up only where Mamoru can run its recovery (guardian_recovery) and
    // warns the owner of one in the app (recovery_alert_banner); otherwise the file would be a promise Mamoru cannot keep.
    if (!(await fileOffered(c.env.DB, row))) return apiError(c, 409, 'A recovery file cannot be set up for this account yet.', 'GUARDIAN_NOT_OFFERED')
    const body = await readJson(c)
    if (body instanceof Response) return body
    const guardian = guardianAddress(body.address, row.address)
    if (!guardian) return apiError(c, 400, 'That address cannot be the recovery file of this account.', 'BAD_REQUEST')
    const now = c.var.now().getTime()
    const db = c.env.DB
    await db.prepare('DELETE FROM backup_owner_challenges WHERE account_key = ? AND expires_at < ?').bind(row.account_key, now - BACKUP_CHALLENGE_TTL_MS).run()
    const open = await db.prepare('SELECT COUNT(*) AS n FROM backup_owner_challenges WHERE account_key = ? AND used_at IS NULL AND expires_at >= ?').bind(row.account_key, now).first<{ n: number }>()
    if ((open?.n ?? 0) >= BACKUP_OPEN_CHALLENGES) return apiError(c, 429, 'Too many requests waiting to be signed. Wait a few minutes.', 'GUARDIAN_RATE_LIMITED')
    const nonce = randomNonce()
    const issuedAt = new Date(now).toISOString()
    const expiresAt = now + BACKUP_CHALLENGE_TTL_MS
    await db.prepare("INSERT INTO backup_owner_challenges (nonce, account_key, backup, kind, issued_at, expires_at) VALUES (?, ?, ?, 'recovery-file', ?, ?)").bind(nonce, row.account_key, guardian, issuedAt, expiresAt).run()
    return c.json({ nonce, issuedAt, expiresAt: new Date(expiresAt).toISOString(), guardian, message: backupOwnerChallenge({ account: row.address, backup: guardian, nonce, issuedAt }) }, 200, { 'cache-control': 'no-store' })
  })

  // otto/mamoru#615: `team: true` asks for the team's Safe by name, with the file or alone: its address is this side's own, and
  // an account created with its file can take it beside that one. Without it, nothing here is different.
  routes.post('/:accountKey/guardian/prepare', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    // Another Safe of the account takes the guardians its home has: no file, no team and no proof in the request (RC-11).
    if (!(body instanceof Response) && body.chainId !== undefined && body.chainId !== BASE) {
      if (!(await fileOffered(c.env.DB, row))) return apiError(c, 409, 'A recovery file cannot be set up for this account yet.', 'GUARDIAN_NOT_OFFERED')
      return preparedThere(c, row, 'setup', body)
    }
    const asksTeam = !(body instanceof Response) && body.team === true
    const teamAlone = asksTeam && body.nonce === undefined && body.proof === undefined
    const has = teamAlone ? null : await holdsCreationFile(c, row)
    if (has) return has
    if (!(await fileOffered(c.env.DB, row))) return apiError(c, 409, 'A recovery file cannot be set up for this account yet.', 'GUARDIAN_NOT_OFFERED')
    if (body instanceof Response) return body
    const team = asksTeam ? (await teamOffered(c.env.DB, teamSafes(c.env), row))?.address : undefined
    if (asksTeam && !team) return apiError(c, 409, 'The Mamoru Team cannot be added to this account yet.', 'TEAM_NOT_OFFERED')
    if (teamAlone) return checked(c, row, 'setup', team!, await operatorPrepare(c, row, 'guardian/prepare', JSON.stringify({ team: true })))
    const nonce = typeof body.nonce === 'string' ? body.nonce : ''
    const proof = body.proof as BackupProof | undefined
    if (!nonce || !proof || typeof proof !== 'object') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const now = c.var.now().getTime()
    // Spent before anything else is looked at: one answer per nonce, right or wrong; another account's is not found.
    const ch = await c.env.DB.prepare('UPDATE backup_owner_challenges SET used_at = ? WHERE nonce = ? AND account_key = ? AND used_at IS NULL RETURNING *')
      .bind(now, nonce, row.account_key)
      .first<ChallengeRow>()
    if (!ch) return apiError(c, 404, 'That request is not known or was already used. Start again.', 'GUARDIAN_CHALLENGE_NOT_FOUND')
    if (ch.expires_at < now) return apiError(c, 410, 'That request expired. Start again.', 'GUARDIAN_CHALLENGE_EXPIRED')
    if (ch.kind !== 'recovery-file') return apiError(c, 400, 'That request was not for a recovery file.', 'GUARDIAN_PROOF_REFUSED')
    const guardian = getAddress(ch.backup)
    if (proof.kind !== 'recovery-file' || typeof proof.address !== 'string' || !isAddress(proof.address, { strict: false }) || !isAddressEqual(proof.address, guardian)) {
      return apiError(c, 400, 'The signature is not from the recovery file you named.', 'GUARDIAN_PROOF_REFUSED')
    }
    try {
      await verifyBackupProof(proof, { account: row.address, nonce: ch.nonce, issuedAt: ch.issued_at, now, maxAgeMs: BACKUP_CHALLENGE_TTL_MS })
    } catch (e) {
      return apiError(c, 400, e instanceof BackupOwnerError ? e.message : 'The signature does not check out.', 'GUARDIAN_PROOF_REFUSED')
    }
    const forwarded = JSON.stringify({ guardian, proof: { kind: 'recovery-file', address: guardian, message: proof.message, signature: proof.signature }, nonce: ch.nonce, issuedAt: ch.issued_at, ...(team ? { team: true } : {}) })
    return checked(c, row, 'setup', guardian, await operatorPrepare(c, row, 'guardian/prepare', forwarded), {}, team ? [team] : [])
  })

  // Security panel round 2: a Safe the owner trusts (for instance a 2-of-2 of two people they choose) as the guardian, in
  // place of the recovery file. Its guardians confirm a recovery from their own Safe (the module checks a contract
  // guardian by ERC-1271). No challenge: a multisig cannot sign one in minutes. The operator reads the address on chain
  // before it prepares anything (a Safe, with the fallback handler ERC-1271 needs, the account not among its owners).
  // Same offer gate as the file; the send is the same POST /guardian, which sends only what was prepared.
  routes.post('/:accountKey/guardian/safe/prepare', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const has = await holdsCreationFile(c, row)
    if (has) return has
    if (!(await fileOffered(c.env.DB, row))) return apiError(c, 409, 'Recovery cannot be set up for this account yet.', 'GUARDIAN_NOT_OFFERED')
    const body = await readJson(c)
    if (body instanceof Response) return body
    const guardian = guardianAddress(body.address, row.address)
    // The team's Safe is asked for by name, never by address: while a value cannot be read any address may be one.
    const teams = teamSafes(c.env)
    if (teams === 'unread') return apiError(c, 409, 'Recovery cannot be set up for this account yet.', 'GUARDIAN_NOT_OFFERED')
    if (!guardian || teamSafeAt(teams, guardian) || ownersOf(row).some((o) => isAddressEqual(o as Address, guardian))) return apiError(c, 400, 'That address cannot guard this account.', 'BAD_REQUEST')
    return checked(c, row, 'setup', guardian, await operatorPrepare(c, row, 'guardian/prepare', JSON.stringify({ guardian, proof: { kind: 'safe' } })))
  })

  routes.post('/:accountKey/guardian', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    // Checked again at the send, after the body has arrived: the flags may have been withdrawn since the challenge, or
    // while the request was uploading (#512 review rounds 2 and 3).
    if (!(await fileOffered(c.env.DB, row))) return apiError(c, 409, 'A recovery file cannot be set up for this account yet.', 'GUARDIAN_NOT_OFFERED')
    // Which guardians the held setup adds only the operator knows: it is told the team's Safe this account can take now, or none.
    const team = (await teamOffered(c.env.DB, teamSafes(c.env), row))?.address ?? null
    const r = await operatorSend(c, row, 'guardian', JSON.stringify({ ...body, team }), body.credentialId)
    return r instanceof Response ? r : pass(r)
  })

  /** otto/mamoru#613: the account can take its guardians to a Safe on Monad that follows its home: it was made with its file, or can set one up. */
  const followsHome = async (c: Context<AppEnv>, row: AccountRow) => !!row.guardian || (await fileOffered(c.env.DB, row))

  // otto/mamoru#508: the guardians of the account on its V4 remote (the passkey signs on that chain), before that Safe exists: they go
  // with its creation. One that exists takes them as any other Safe does (`guardian/prepare` with its network).
  routes.post('/:accountKey/guardian/remote/prepare', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    if (!(await followsHome(c, row))) return apiError(c, 409, 'Your account has no recovery file to take to your Safe on another network.', 'GUARDIAN_NOT_OFFERED')
    // The current confirmed owner set (a backup owner added and confirmed on the home), else the one it was created with: the
    // ones the remote is derived from, and has when it is deployed.
    const owners = (await ownerSetRow(c.env.DB, row))?.recorded ?? ownersOf(row)
    const { a, r } = await operatorPrepare(c, row, 'guardian/remote/prepare', '{}', 'owner', owners)
    if (r instanceof Response) return r
    if (r.status !== 200) return pass(r)
    let parsed: unknown
    try {
      parsed = JSON.parse(r.text)
    } catch {
      parsed = null
    }
    const unread = () => apiError(c, 503, NOT_READ, 'CHAIN_UNREADABLE')
    const refuse = (why: string) => unconfirmed(c, row, 'remote prepare', why)
    // Only for something to sign: the panel asks this while nothing is left to do there too.
    let take: Address[] | string | null = null
    if ((parsed as { tx?: unknown } | null)?.tx !== undefined) {
      // V4 on Base has that Safe on its list from a call of the home itself, so the home is there: providers that find none are behind.
      const home = await readGuardiansTwice(c.var.chainFetch, ownerRpcUrls(c.env, BASE), BASE, row.address)
      if (home.kind !== 'safe') return unread()
      const created = (row.guardian ?? null) as Address | null
      const ofCreation = (list: readonly Address[] | null) => !!created && list?.length === 1 && isAddressEqual(list[0]!, created)
      // Taken off since, which is no fault of anybody's: the operator learns it with its next look.
      if (!home.guardians.length || (ofCreation(guardiansNamed(parsed as PreparedRemote)) && !home.guardians.some((g) => isAddressEqual(g, created!)))) return apiError(c, 409, 'Your recovery file is not on your account on Base any more, so it is not set up on another network. Set up a new one on Base first.', 'GUARDIAN_LEFT_HOME')
      const teams = teamSafes(c.env)
      // With the file of the creation alone on the home there is nobody to take for the team's.
      if (teams === 'unread' && !ofCreation(home.guardians)) return unread()
      take = guardiansToTake(home.modules, (await teamOffered(c.env.DB, teams, row))?.address ?? null, teams === 'unread' ? null : teams)
      if (typeof take === 'string') return refuse(take)
    }
    const why = preparedRemoteGuardianMismatch(row, parsed, take, remoteRegistry, owners)
    if (why) return refuse(why)
    // otto/mamoru#613: the operator does not look at the key here, so the Worker reads who approves on the remote itself.
    const { tx, chainId, remote, step } = parsed as PreparedRemote & { chainId: number; remote: Address }
    // One that is there: its nonce, as for any other set-up.
    if (step === 'setup') {
      const there = await readGuardiansAtNonceTwice(c.var.chainFetch, ownerRpcUrls(c.env, chainId), chainId, getAddress(remote) as Address)
      if (there.kind !== 'safe') return unread()
      if (preparedTx(tx)?.nonce !== there.nonce) return refuse(ANOTHER_NONCE)
    }
    if (!a || !tx) return pass(r)
    const credentialIds = await credentialsOnRemote(c, a, row, chainId, remote, owners)
    return credentialIds instanceof Response ? credentialIds : pass({ ...r, text: JSON.stringify({ ...(parsed as object), credentialIds }) })
  })

  /**
   * The Safe signature the V4 remote will check when it is created: as it came, or made of the browser's assertion (over `safeTxHash`) and
   * of which signer of that Safe the named passkey is, which only this side knows. A wrong one is refused by the chain. Null: neither; a
   * passkey that does not approve is told as everywhere else.
   */
  const signatureThere = async (c: Context<AppEnv>, row: AccountRow, b: Record<string, unknown>): Promise<Hex | Response | null> => {
    if (b.authenticatorData === undefined) return typeof b.signature === 'string' && /^0x[0-9a-fA-F]{130,4096}$/.test(b.signature) ? (b.signature as Hex) : null
    if (typeof b.safeTxHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(b.safeTxHash) || ![b.authenticatorData, b.clientDataJSON, b.signature].every((x) => typeof x === 'string')) return null
    const creation = proofKey({ x: row.passkey_x, y: row.passkey_y })
    const approver = approverNamed(c, await approvalsOf(c, row, 'owner'), b.credentialId)
    if (approver instanceof Response) return approver
    if (!creation) return null
    try {
      const owners = (await ownerSetRow(c.env.DB, row))?.recorded ?? ownersOf(row)
      const signer = approvingSigner(creation, approver ? proofKey(approver) : null, owners.map((o) => getAddress(o) as Address), monadRegistry)
      return approvalSignature({ authenticatorData: b.authenticatorData as string, clientDataJSON: b.clientDataJSON as string, signature: b.signature as string }, b.safeTxHash as Hex, signer, monadRegistry)
    } catch {
      return null
    }
  }

  routes.post('/:accountKey/guardian/remote', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    if (!(await followsHome(c, row))) return apiError(c, 409, 'Your account has no recovery file to take to your Safe on another network.', 'GUARDIAN_NOT_OFFERED')
    const body = await readJson(c)
    if (body instanceof Response) return body
    const signature = await signatureThere(c, row, body)
    if (signature instanceof Response) return signature
    if (!signature) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const r = await operatorSend(c, row, 'guardian/remote', JSON.stringify({ signature }), body.credentialId)
    return r instanceof Response ? r : pass(r)
  })

  // No flag, and nothing else the account holds, stands before these four: an owner can always stop a recovery (RC-26, RC-50).
  routes.post('/:accountKey/guardian/cancel/prepare', (c) => prepareStop(c, 'cancel'))
  routes.post('/:accountKey/guardian/cancel', (c) => sendStop(c, 'cancel'))
  routes.post('/:accountKey/guardian/close/prepare', (c) => prepareStop(c, 'close'))
  routes.post('/:accountKey/guardian/close', (c) => sendStop(c, 'close'))

  /**
   * otto/mamoru#594: the passkey removes the recovery file (or a trusted Safe) from the module on the Base home. Refused,
   * with the reason, when the account rule would not hold without it (removalVerdict over the operator's chain read),
   * while a recovery waits, and (at the operator) on an account with a Safe on another network.
   */
  routes.post('/:accountKey/guardian/remove/prepare', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    if (body.chainId !== undefined && body.chainId !== BASE) return preparedThere(c, row, 'remove', body)
    if (typeof body.guardian !== 'string' || !isAddress(body.guardian, { strict: false })) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const guardian = getAddress(body.guardian) as Address
    const rule = await removalRule(c, row, 'home', guardian, 'prepared')
    if (rule instanceof Response) return rule
    const { status, owners } = rule
    return checked(c, row, 'remove', guardian, await operatorPrepare(c, row, 'guardian/remove/prepare', JSON.stringify({ guardian }), 'owner', owners), { module: (status.module === null ? recoveryModule(baseRegistry) : preparedModule(status.module, baseRegistry)) ?? undefined, guardians: status.guardians.map((g) => getAddress(g) as Address) })
  })

  routes.post('/:accountKey/guardian/remove', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const { prepareId, authenticatorData, clientDataJSON, signature, chainId } = body
    // The owners can change between the prepare and the approval, so the same rule is asked again. It needs the guardian's address: the
    // operator refuses one that is not the prepared removal's. A page from before names none for the home, where the operator asks alone.
    const there = chainId !== undefined && chainId !== BASE
    let named: { safe?: Address; guardian?: Address } = {}
    if (there || body.guardian !== undefined) {
      if ((there && !isChainThere(chainId)) || typeof body.guardian !== 'string' || !isAddress(body.guardian, { strict: false })) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
      const guardian = getAddress(body.guardian) as Address
      const rule = await removalRule(c, row, isChainThere(chainId) ? { chainId, safe: body.safe } : 'home', guardian, 'sent')
      if (rule instanceof Response) return rule
      named = { guardian, ...(there ? { safe: rule.safe } : {}) }
    }
    const r = await operatorSend(c, row, 'guardian/remove', JSON.stringify({ prepareId, authenticatorData, clientDataJSON, signature, chainId, ...named }), body.credentialId)
    return r instanceof Response ? r : pass(r)
  })

  return routes
}
