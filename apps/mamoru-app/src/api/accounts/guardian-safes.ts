import { getAddress, isAddress, isAddressEqual, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { guardianMethods, guardianSetupMismatch, isCancelRecoveryOnly, isRevokeGuardianOnly, preparedModule, prevGuardianOf, type GuardianStatusJson, type ModuleHolds, type PreparedGuardians } from '@mamoru/account/guardian'
import { noWayBackThere, type AccountGuardiansJson } from '@mamoru/account/guardian/every-safe'
import { teamCounts, teamKeys, teamSafeAt, type TeamSafes } from '@mamoru/account/team-safe'
import type { SafeTx } from '@mamoru/account/safe'
import { registryFor } from '@mamoru/registry'
import type { Db, TeamsKnown } from '../env.ts'
import { defaultRemoteRegistry, type RemoteRegistry } from '../remote.ts'
import { designCRow, ETHEREUM, MONAD, NETWORK } from './backup-owner.ts'
import { isFollower } from './follower.ts'
import type { WaysInAnswer } from './safe-owners.ts'
import type { AccountRow } from './store.ts'

// otto/mamoru#613 (spec 018 RC-10 to RC-14): what this side checks of an approval on one of the account's Safes other than its home.
//
// The home's operator prepares all of them, and the one of Monad is reached through it. So what decides here is never read from
// their answer: which Safe is the account's there comes from the row and its keys, and who may be a guardian of it from the home and
// from that Safe, each as two providers of its own network say.

/** The networks where the account can have a Safe besides its home. */
export type ChainThere = typeof ETHEREUM | typeof MONAD
export const isChainThere = (chainId: unknown): chainId is ChainThere => chainId === ETHEREUM || chainId === MONAD

export type Prepared = { safe?: unknown; chainId?: unknown; safeTxHash?: unknown; action?: unknown; tx?: { to?: unknown; value?: unknown; data?: unknown; operation?: unknown; nonce?: unknown } } & PreparedGuardians
/** Why not, when it is for another nonce than the Safe's: the two providers can be a block behind the operator, so this one is asked again. */
export const ANOTHER_NONCE = 'another nonce'
type PreparedThere = Prepared & { offer?: { chainId?: unknown; address?: unknown; spec?: unknown; owners?: unknown } | null }

const at = (v: unknown): Address | null => (typeof v === 'string' && isAddress(v, { strict: false }) ? (getAddress(v) as Address) : null)
const among = (a: string, list: readonly string[]) => list.some((x) => isAddressEqual(x as Address, a as Address))

/** The transaction of a prepare as it travels, or null when it is none. */
export function preparedTx(t: Prepared['tx']): SafeTx | null {
  if (!t || !at(t.to) || t.value !== '0' || (t.operation !== 0 && t.operation !== 1) || typeof t.data !== 'string' || typeof t.nonce !== 'string' || !/^[0-9]{1,30}$/.test(t.nonce)) return null
  return { to: at(t.to)!, value: 0n, data: t.data as Hex, operation: t.operation, nonce: BigInt(t.nonce) }
}

/**
 * The Safe of the account on `chainId` that a prepare is about: Ethereum's is at the home's address; on Monad it is the one with a row
 * of its own, or the one that follows the home, which the account's keys give with what the answer says it was made of (`isFollower`).
 * Null: it is none of them.
 */
export async function safeThere(db: Db, home: AccountRow, chainId: ChainThere, body: unknown, registryOf: RemoteRegistry = defaultRemoteRegistry): Promise<Address | null> {
  const b = (body ?? {}) as PreparedThere
  const said = at(b.safe)
  if (!said || b.chainId !== chainId) return null
  if (chainId === ETHEREUM) return isAddressEqual(said, home.address) ? said : null
  const own = await designCRow(db, home)
  if (own && isAddressEqual(said, own.address)) return said
  const o = b.offer
  if (!o || o.chainId !== chainId || !at(o.address) || !isAddressEqual(at(o.address)!, said) || typeof o.spec !== 'object' || o.spec === null) return null
  return (await isFollower(db, home, { chainId, address: said, spec: o.spec, owners: o.owners }, registryOf)) ? said : null
}

/**
 * The guardians the account's other Safes take from its home, or why there are none to take: one module on, each enough alone, no
 * recovery waiting, and at most one that is not the team's. `team`: the team's Safe this account can be offered now; another one of
 * the team stays where it is.
 */
export function guardiansToTake(home: readonly ModuleHolds[], team: Address | null, teams: TeamSafes | null): Address[] | string {
  const on = home.filter((h) => h.on)
  if (home.some((h) => h.waits)) return 'a recovery waits on the home'
  if (on.length !== 1 || !on[0]!.guardians.length || on[0]!.threshold !== 1n) return 'the home holds no guardian as Mamoru leaves it'
  const keys = on[0]!.guardians.filter((g) => !teamSafeAt(teams, g))
  if (keys.length > 1) return 'the home has a guardian nobody knows'
  const want = [...keys, ...(team && among(team, on[0]!.guardians) ? [team] : [])]
  return want.length ? want : 'the home holds no guardian this account can take'
}

/** Why the last way back into a Safe on another network stays, with what would count there: that is not what counts at home. `methods`: whether a recovery method can. */
export const lastMethodThere = (chainId: ChainThere, methods = true) =>
  `Your account on ${NETWORK[chainId]} would be left with one way in. What counts there is a wallet or a passkey that can approve on ${NETWORK[chainId]}${methods ? ', or a recovery method that your account on Base has too' : ''}. Add one there first, then remove this one.`
/** The same once Base let the signer go: until this Safe is as Base the account takes no new signer, so nobody is told to add one. */
export const heldThere = (chainId: ChainThere) =>
  `Your account on ${NETWORK[chainId]} keeps this signer, because without it that account would be left with one way in. Nothing was changed there. Contact support before you change anything else.`

/**
 * One Safe of the account as its rules read it (`removalVerdict`), from what two providers of its network say; the home's comes from its
 * operator. A guardian there is a way back only while the home holds it (`noWayBackThere`): a file that was taken off because it was
 * lost still opens this Safe, and so does the team. One of the team's keeps its name: it does not count, and it is nobody unknown.
 * `onHome` null: the home has two recovery modules on, and its operator reads one of them. As there, no guardian that stays counts then,
 * and the one that is `going` does.
 */
export function statusThere(o: { safe: Address; chainId: ChainThere; read: WaysInAnswer; onHome: readonly Address[] | null; teams: TeamSafes | null; going?: Address }): GuardianStatusJson {
  const { read } = o
  const on = read.modules.filter((h) => h.on)
  const isTeam = (g: Address) => !!teamSafeAt(o.teams, g)
  const none = o.onHome ? noWayBackThere(o.onHome, isTeam) : (g: Address, going?: Address) => !going || !isAddressEqual(g, going)
  const guardians = on.length === 1 ? on[0]!.guardians : []
  const guardianThreshold = on.length === 1 ? on[0]!.threshold : 0n
  const lower = (a: readonly Address[]) => a.map((x) => x.toLowerCase())
  return {
    state: 'deployed',
    chainId: o.chainId,
    safe: o.safe.toLowerCase(),
    owners: lower(read.owners),
    threshold: read.threshold.toString(),
    nonce: read.nonce.toString(),
    // What the rules do not ask, and nobody is shown.
    recoveryNonce: '0',
    moduleEnabled: on.length === 1,
    module: on.length === 1 ? on[0]!.module.toLowerCase() : null,
    guardians: lower(guardians),
    guardianThreshold: guardianThreshold.toString(),
    request: read.modules.some((h) => h.waits) ? { newOwners: [], newThreshold: '0', approvals: '0', executeAfter: '0' } : null,
    methods: guardianMethods({ owners: read.owners, threshold: read.threshold, guardians: [...guardians], guardianThreshold, moduleEnabled: on.length === 1 }),
    guardiansIndependent: true,
    foundGuardians: lower(guardians.filter((g) => !isTeam(g) && none(g, o.going))),
    uncountedGuardians: lower(guardians.filter((g) => isTeam(g) && none(g, o.going))),
  }
}

/**
 * RC-26, RC-28: what a prepare that stops a recovery on `safe` must be: `cancelRecovery()` on a recovery module of that network, and
 * nothing else. `module`: the one of the request the owner was shown; null, any of them. Nothing is read for it: a node that is down
 * never stands between an owner and their cancel. Null when it is exactly that; otherwise why not.
 */
export function stopMismatch(o: { safe: Address; chainId: ChainThere; body: unknown; action: 'cancel' | 'close'; module: Address | null }): string | null {
  const b = (o.body ?? {}) as Prepared
  if (b.chainId !== o.chainId || !at(b.safe) || !isAddressEqual(at(b.safe)!, o.safe)) return 'another Safe'
  if (b.action !== o.action) return 'another action'
  const tx = preparedTx(b.tx)
  if (!tx) return 'malformed tx'
  const module = preparedModule(b.module, registryFor(o.chainId))
  if (!module || (o.module && !isAddressEqual(module, o.module))) return 'another recovery module'
  if (!isCancelRecoveryOnly(tx, module)) return 'not the cancel alone'
  return typeof b.safeTxHash === 'string' && safeTxHashOf(o.safe, o.chainId, tx).toLowerCase() === b.safeTxHash.toLowerCase() ? null : 'safeTxHash'
}

/**
 * What a prepare for `safe` on `chainId` must be. A set-up adds what `take` says and is not there, and nothing else, and nobody the home
 * does not have is left beside them; a removal is the revoke of `guardian` alone, from the module that Safe has on. `there`: what each recovery module
 * holds for it, and `nonce` the one its next transaction spends: an approval of a later one would be good after others have run, and
 * could bring back what they took off. Null when it is exactly that; otherwise why not.
 */
export function mismatchThere(o: { safe: Address; chainId: ChainThere; body: unknown; there: readonly ModuleHolds[]; nonce: bigint } & ({ action: 'setup'; take: readonly Address[]; onHome: readonly Address[] } | { action: 'remove'; guardian: Address })): string | null {
  const b = (o.body ?? {}) as Prepared
  const registry = registryFor(o.chainId)
  if (b.chainId !== o.chainId || !at(b.safe) || !isAddressEqual(at(b.safe)!, o.safe)) return 'another Safe'
  if (b.action !== o.action) return 'another action'
  const tx = preparedTx(b.tx)
  if (!tx) return 'malformed tx'
  if (tx.nonce !== o.nonce) return ANOTHER_NONCE
  const on = o.there.filter((h) => h.on)
  if (o.action === 'setup') {
    if (on.some((h) => h.guardians.some((g) => !among(g, o.onHome)))) return 'that Safe has a guardian the home does not have'
    const missing = o.take.filter((g) => !among(g, on.flatMap((h) => h.guardians)))
    const why = missing.length ? guardianSetupMismatch(tx, o.safe, b, { want: missing, holds: o.there }, registry) : 'that Safe holds them already'
    if (why) return why
  } else {
    const held = on[0]
    if (on.length !== 1 || !held) return 'no recovery module, or more than one, is on there'
    const prev = prevGuardianOf(held.guardians, o.guardian)
    if (!prev || !at(b.guardian) || !isAddressEqual(at(b.guardian)!, o.guardian)) return 'not a guardian there'
    if (o.there.some((h) => h.waits)) return 'a recovery waits there'
    if (tx.operation !== 0 || !isRevokeGuardianOnly(tx, prev, o.guardian, BigInt(held.guardians.length - 1), held.module)) return 'not the removal alone'
  }
  return typeof b.safeTxHash === 'string' && safeTxHashOf(o.safe, o.chainId, tx).toLowerCase() === b.safeTxHash.toLowerCase() ? null : 'safeTxHash'
}

/**
 * otto/mamoru#615: the account's Safes as the operator read them, with what this side knows of the team's: offered only when both offer
 * the same one (`now`), and one that is on counts, and needs two people, only when both say so.
 */
export function withTeamThere(b: AccountGuardiansJson, teams: TeamsKnown, now: Address | null): AccountGuardiansJson {
  const own = teams === 'unread' ? null : teams
  const { team } = b
  const on = team.on > 0 || team.state === 'partial'
  const address = team.address && (on || (now && isAddressEqual(team.address, now))) ? team.address : null
  const mine = address ? teamSafeAt(own, address) : undefined
  const counts = team.counts && !!mine && teamCounts(own, address!, () => true)
  return { ...b, team: { ...team, address, offered: team.offered && !!now && !!team.address && isAddressEqual(team.address, now), counts, keys: !address ? null : mine && teamKeys(mine) === 2 && team.keys === 2 && (counts || !on) ? 2 : 1 } }
}
