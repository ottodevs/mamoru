// otto/mamoru#613 (spec 018 RC-10 to RC-15): the guardians on every Safe of an account.
//
// An account is one Safe on Base and, for some, others on Ethereum and Monad. A recovery method counts only when every Safe in
// Mamoru's records holds it: a file on one of two of them would bring back half of the account. Here is what one Safe holds
// (`accountSafe`, from one read of its chain) and what that makes of the account (`accountGuardians`). No reads here: each
// operator reads the Safes it runs, the home's operator joins them, and the Worker and the screens use the same counts.
import { isAddressEqual } from 'viem'
import type { Address } from '@mamoru/domain'
import { baseRegistry, type Registry } from '@mamoru/registry'
import { guardianBlock, type GuardianPlanBlock, type GuardianRead } from './index.ts'

/** home: Base. sibling: the same address on Ethereum. remote: a Safe of its own on Monad. v4-remote: one there whose address follows the home's owners. */
export type SafeRole = 'home' | 'sibling' | 'remote' | 'v4-remote'

export const SAFE_NETWORKS = { 8453: 'Base', 1: 'Ethereum', 143: 'Monad' } as const
export type SafeChainId = keyof typeof SAFE_NETWORKS

export type GuardianBlockCode =
  | GuardianPlanBlock
  /** The Safe is in Mamoru's records and has no code yet: it gets its guardians when it is created. */
  | 'NOT_CREATED'
  /** No new passkey can sign on this network yet, so a recovery could not end there. */
  | 'NO_PASSKEY_SIGNER'
  /** The home holds no guardian yet: the others follow it. */
  | 'HOME_FIRST'
  /** This file signed a recovery of this Safe that can still be sent: it goes on again only as a new file. */
  | 'FILE_USED'
  /** The team's Safe is not as it should be on this network. */
  | 'TEAM_NOT_SAFE'

const WHY: Record<GuardianBlockCode, string> = {
  NOT_READ: 'This network could not be read just now. Try again in a minute.',
  GUARD_SET: 'Your account has a guard here that Mamoru did not set.',
  NO_PASSKEY_OWNER: 'This passkey is not a signer of your account here.',
  THRESHOLD_NOT_ONE: 'Your account needs more than one signature here.',
  GUARDIAN_IS_OWNER: 'This recovery method is a signer of your account here.',
  OTHER_GUARDIANS: 'Your account has another recovery method here, which Mamoru does not change.',
  RECOVERY_PENDING: 'A recovery is waiting here.',
  MODULE_STATE: 'The recovery of your account here is set in a way Mamoru did not leave it.',
  UNKNOWN_MODULE: 'Your account has a module here that Mamoru does not know.',
  NOT_CREATED: 'Your account is not created here yet.',
  NO_PASSKEY_SIGNER: 'A new passkey cannot sign on this network yet.',
  HOME_FIRST: 'Set it up on Base first.',
  FILE_USED: 'This recovery file already signed a recovery here that can still be sent. Make a new file.',
  TEAM_NOT_SAFE: "The team's account cannot be checked here just now.",
}
export const guardianBlockOf = (code: GuardianBlockCode): { code: GuardianBlockCode; message: string } => ({ code, message: WHY[code] })

export type AccountSafeJson = {
  chainId: SafeChainId
  network: (typeof SAFE_NETWORKS)[SafeChainId]
  safe: Address
  role: SafeRole
  /** false: somebody else created a Safe at this address. Shown, never counted. */
  known: boolean
  state: 'deployed' | 'not-deployed' | 'not-read'
  /** The recovery module it has on, and its wait. Null: none on, or its wait could not be read. */
  module: Address | null
  waitSeconds: number | null
  guardians: { address: Address; kind: 'file' | 'team' | 'other' }[]
  guardianThreshold: number
  holdsFile: boolean
  holdsTeam: boolean
  /** The passkey signed its guardians already; they go on with its creation. */
  signed?: true
  /** The recovery that waits here, on whichever module: of several, the one a person is shown first. */
  request: { module: Address; newOwners: Address[]; newThreshold: string; executeAfter: string } | null
  blocked: { code: GuardianBlockCode; message: string } | null
}

/** The guardians the account's Safes are compared with: the recovery file (the home's, a plain key) and the team's Safe. */
export type GuardianNames = { file: Address | null; team: Address | null }

export type AccountSafeInput = {
  chainId: SafeChainId
  safe: Address
  role: SafeRole
  known: boolean
  read: GuardianRead
  waitSeconds: number | null
  names: GuardianNames
  /** What stops a set-up here besides the state of the Safe itself (NO_PASSKEY_SIGNER, FILE_USED…), most important first. */
  also?: readonly GuardianBlockCode[]
  signed?: boolean
  registry?: Registry
}

/** Seen on a read that failed in part too: a recovery that waits is never hidden by another module that did not answer. */
function waits(r: GuardianRead): AccountSafeJson['request'] {
  const q = r.kind === 'none' ? undefined : r.requests?.[0]
  return q ? { module: q.module, newOwners: q.newOwners, newThreshold: q.newThreshold.toString(), executeAfter: q.executeAfter.toString() } : null
}

/**
 * One Safe. It holds the file when a recovery module is on, the file is a guardian there at threshold 1, and nobody else is but
 * the team's Safe (RC-10, RC-12): a second guardian is shown and is not counted.
 */
export function accountSafe(o: AccountSafeInput): AccountSafeJson {
  const { read: r, names } = o
  const same = (a: Address, b: Address | null) => !!b && isAddressEqual(a, b)
  const base = { chainId: o.chainId, network: SAFE_NETWORKS[o.chainId], safe: o.safe, role: o.role, known: o.known, module: null, waitSeconds: null, guardians: [], guardianThreshold: 0, holdsFile: false, holdsTeam: false, request: waits(r), ...(o.signed ? { signed: true as const } : {}) }
  const also = o.also?.[0]
  if (r.kind === 'unread') return { ...base, state: 'not-read', blocked: guardianBlockOf('NOT_READ') }
  if (r.kind === 'none') return { ...base, state: 'not-deployed', blocked: also ? guardianBlockOf(also) : o.role === 'v4-remote' ? null : guardianBlockOf('NOT_CREATED') }
  const guardians = r.guardians.map((address) => ({ address, kind: same(address, names.file) ? ('file' as const) : same(address, names.team) ? ('team' as const) : ('other' as const) }))
  const counts = r.moduleEnabled && r.recoveryModulesOn.length === 1 && r.guardianThreshold === 1n && guardians.every((g) => g.kind !== 'other') && !guardians.some((g) => r.owners.some((x) => isAddressEqual(x, g.address)))
  const holds = (kind: 'file' | 'team') => counts && guardians.some((g) => g.kind === kind)
  const want = [names.file, names.team].filter((g): g is Address => !!g)
  const block = guardianBlock(r, { want, beside: [], signer: null }, o.registry ?? baseRegistry)
  const complete = want.length > 0 && (!names.file || holds('file')) && (!names.team || holds('team'))
  // With nothing left to set up, only what puts the account or its recovery at risk is said.
  const risk = (c: GuardianBlockCode | null | undefined) => c === 'UNKNOWN_MODULE' || c === 'RECOVERY_PENDING' || c === 'NO_PASSKEY_SIGNER'
  const said = [block, also].find((c) => !!c && (!complete || risk(c))) ?? null
  return {
    ...base,
    state: 'deployed',
    module: r.moduleEnabled ? r.module : null,
    waitSeconds: r.moduleEnabled ? o.waitSeconds : null,
    guardians,
    guardianThreshold: Number(r.guardianThreshold),
    holdsFile: holds('file'),
    holdsTeam: holds('team'),
    blocked: said ? guardianBlockOf(said) : null,
  }
}

/** none: read everywhere and on no Safe. set: on every one, where a recovery can end. partial: anything else, a Safe that could not be read too. */
export type MethodState = 'none' | 'partial' | 'set'

export type AccountGuardiansJson = {
  /** Home first, then in the order they are set up. */
  safes: AccountSafeJson[]
  /** How many of them count: the ones in Mamoru's records. */
  of: number
  /** `removing`: a file taken off the home that another Safe still holds, or may hold: its removal goes on there (RC-14). */
  file: { address: Address | null; on: number; state: MethodState; removing: Address | null }
  /**
   * `address`: the one that is on a Safe, or the one offered. `counts`: it is a way back into the account; one that needs a single key, or
   * that is not as it should be now, is none even on every Safe. `keys`: how many people it takes, 1 or 2, null with no address; 1 for one
   * that is on and does not count.
   */
  team: { offered: boolean; address: Address | null; on: number; state: MethodState; keys: 1 | 2 | null; counts: boolean }
  /** The wait of the module new set-ups use on the home's network. */
  waitSeconds: number
  /** Approvals left, one per Safe (RC-11). `both`: the file and the team in the same ones. */
  prompts: { file: number; team: number; both: number }
  /** Networks this file does not cover (RC-15). */
  uncovered: { chainId: SafeChainId; network: string; reason: 'no-safe' | 'no-passkey-signer' }[]
}

const ORDER: Record<SafeRole, number> = { home: 0, sibling: 1, remote: 2, 'v4-remote': 3 }

/**
 * The account, from its Safes as read. `createdWith`: the file in the home's own set-up, which its address on Ethereum repeats,
 * so a Safe created there would hold it; any other network without a Safe is one the file does not cover (RC-15).
 */
export function accountGuardians(safes: readonly AccountSafeJson[], o: GuardianNames & { teamOffered: boolean; teamKeys: 1 | 2 | null; teamCounts: boolean; createdWith: Address | null; removing: Address | null; waitSeconds: number }): AccountGuardiansJson {
  const list = [...safes].sort((a, b) => ORDER[a.role] - ORDER[b.role])
  const known = list.filter((s) => s.known)
  const method = (holds: (s: AccountSafeJson) => boolean, address: Address | null) => {
    const on = known.filter(holds).length
    const listed = !!address && known.some((s) => s.guardians.some((g) => isAddressEqual(g.address, address)))
    const read = known.every((s) => s.state !== 'not-read')
    const ends = !known.some((s) => s.blocked?.code === 'NO_PASSKEY_SIGNER')
    const state: MethodState = known.length > 0 && on === known.length && ends ? 'set' : on || listed || !read ? 'partial' : 'none'
    return { address: state === 'none' ? null : address, on, state }
  }
  const left = (missing: (s: AccountSafeJson) => boolean) => known.filter((s) => !s.signed && !s.blocked && missing(s)).length
  const uncovered: AccountGuardiansJson['uncovered'] = []
  for (const chainId of [8453, 1, 143] as const) {
    const here = known.filter((s) => s.chainId === chainId)
    const network = SAFE_NETWORKS[chainId]
    if (here.some((s) => s.blocked?.code === 'NO_PASSKEY_SIGNER')) uncovered.push({ chainId, network, reason: 'no-passkey-signer' })
    else if (!here.length && !(chainId === 1 && o.file && o.createdWith && isAddressEqual(o.file, o.createdWith))) uncovered.push({ chainId, network, reason: 'no-safe' })
  }
  const team = method((s) => s.holdsTeam, o.team)
  const shown = team.address ?? (o.teamOffered ? o.team : null)
  return {
    safes: list,
    of: known.length,
    file: { ...method((s) => s.holdsFile, o.file), removing: o.removing },
    team: { offered: o.teamOffered, ...team, address: shown, keys: !shown ? null : team.address && !o.teamCounts ? 1 : o.teamKeys, counts: !!team.address && o.teamCounts },
    waitSeconds: o.waitSeconds,
    prompts: { file: left((s) => !s.holdsFile), team: left((s) => !s.holdsTeam), both: left((s) => !s.holdsFile || !s.holdsTeam) },
    uncovered,
  }
}
