// otto/mamoru#508: a V4 home whose owners changed (a backup owner added on Base) moves its Monad remote to the new owner set.
//
// V4 binds the remote to the home's owners hash: the remote's address is salted with it, and the home burns to the remote
// only while the hash it was registered for is the home's current one. After an owner change the registered remote is
// never ready again; a new registration gives a new Safe, deployed with the new owners. The old remote still sends its
// funds home (a remote's burn names only its home, never an owners hash), and its owner (the passkey) can always withdraw
// from it directly.
//
// The move, one step per pass, each step read from the chain first (so a restart at any point resumes it):
//   draining      the old remote sends everything it holds home (a release of its value, the #278 return leg: freed by
//                 its own engine under its V4 session, burned to the home, minted here), until what is left there is dust
//                 and nothing is in flight either way
//   registering   V4.registerRemote from the home's session: V4 derives the new remote from the owners it reads now
//   provisioning  the new remote deployed and run by the Monad operator, then proven ready to Base (announceReady), as
//                 for any first remote
// and only when Base's V4 holds the new remote ready for exactly these owners is the move done: the account's owner set
// is recorded, and its engine bridges to the new remote again. Until then no new money crosses to Monad (the engine's
// remote leg reads the old remote, not ready). Funds go home rather than straight to the new remote: a remote's V4
// session can only send funds home (a transfer on Monad would need the passkey on a second chain), the old remote has one
// owner method while the home has two, and the way home is the release leg the operator already runs and settles.

import { getAddress, isAddressEqual } from 'viem'
import type { Address } from '@mamoru/domain'

/** What is left on the old remote that is not asked home (raw USDC units, 6 decimals): one dollar. */
export const OWNER_MOVE_DUST = 1_000_000n

export type OwnerMove = {
  /** The home's owners on chain this move binds the remote to, in `getOwners` order. */
  owners: Address[]
  /** The remote registered for the previous owner set; absent when there was none (nothing to bring home). */
  from?: { address: Address; accountKey: string; sessionKey: Address; capUsd: string }
  /** The new remote once V4 registered it for `owners`. */
  to?: { address: Address; accountKey: string }
  step: 'draining' | 'registering' | 'provisioning'
  /** What the move waits on now, for /ops. */
  note?: string
  at: string
  updatedAt: string
}

/** V4's registration of the home's remote, as read this pass (one_auth's readV4Remote). */
export type Registration = { remote: Address; ready: boolean; sessionKey: Address; capUsd: bigint }

export type OwnerMovePorts = {
  /** The old remote now (raw USDC, valued as the engine values it): on the Safe, and burned towards it not minted yet; null unreadable. */
  fromValue(from: NonNullable<OwnerMove['from']>): Promise<{ value: bigint; inFlight: bigint } | null>
  /** A return of the account is open (asked and not minted, or not cancelled). */
  returnOpen(): boolean
  /** Ask the old remote to send `amount` home (ReturnHome.request). */
  askReturn(from: NonNullable<OwnerMove['from']>, amount: bigint): Promise<void>
  /** The session key the new remote is registered with. */
  sessionKey(): Promise<Address>
  /** The remote the account's keys give for `owners`, this session key and C (V4's derivation), and its Monad account key. */
  target(owners: readonly Address[], sessionKey: Address, capUsd: bigint): { address: Address; accountKey: string } | null
  /** V4.registerRemote from the home's session; false when nothing was sent this pass (throttled, lane busy). */
  register(sessionKey: Address): Promise<boolean>
  /** The Monad operator deploys and runs the new remote; true once it answers it running. */
  provision(to: NonNullable<OwnerMove['to']>, sessionKey: Address, capUsd: bigint): Promise<boolean>
  now(): string
}

export type OwnerMoveStep = {
  move: OwnerMove
  /** Base's V4 holds `move.to` ready for these owners: the move is done. */
  done: boolean
  /** The new remote runs and is not ready yet: the caller runs the readiness flow for it. */
  readiness: boolean
  changed: boolean
}

const sameOwners = (a: readonly Address[], b: readonly Address[]) => a.length === b.length && a.every((o, i) => isAddressEqual(o, b[i]!))

/** A new move for owners `owners`, from the remote registered now (if any). */
export function startOwnerMove(owners: readonly Address[], from: OwnerMove['from'], at: string): OwnerMove {
  return { owners: owners.map((o) => getAddress(o) as Address), ...(from ? { from } : {}), step: from ? 'draining' : 'registering', note: from ? 'bringing the Monad funds home' : 'registering the remote for the new owners', at, updatedAt: at }
}

/**
 * One pass of the move. `owners`: the home's owners on chain now; `reg`: V4's registration now; `capUsd`: the home's C.
 * Pure but for the ports; the caller persists the result when `changed`.
 */
export async function stepOwnerMove(prev: OwnerMove, owners: readonly Address[], reg: Registration, capUsd: bigint, ports: OwnerMovePorts): Promise<OwnerMoveStep> {
  let move: OwnerMove = { ...prev }
  let changed = false
  const set = (patch: Partial<OwnerMove>) => {
    move = { ...move, ...patch, updatedAt: ports.now() }
    changed = true
  }
  const note = (n: string) => {
    if (move.note !== n) set({ note: n })
  }
  // The owners changed again under the move (another change on Base): the move follows them. Nothing was bridged to a new
  // remote meanwhile, so retargeting loses nothing.
  if (!sameOwners(move.owners, owners)) {
    const { to: _old, ...rest } = move
    move = rest
    set({ owners: owners.map((o) => getAddress(o) as Address), step: move.from ? 'draining' : 'registering' })
  }
  if (move.step === 'draining') {
    const from = move.from
    if (!from) set({ step: 'registering' })
    else {
      if (ports.returnOpen()) {
        note('a return from Monad is on its way home')
        return { move, done: false, readiness: false, changed }
      }
      const v = await ports.fromValue(from)
      if (!v) {
        note('the old Safe on Monad could not be read')
        return { move, done: false, readiness: false, changed }
      }
      if (v.inFlight > 0n) {
        note('a bridge to the old Safe on Monad is still in flight')
        return { move, done: false, readiness: false, changed }
      }
      if (v.value > OWNER_MOVE_DUST) {
        await ports.askReturn(from, v.value)
        set({ note: `asked the old Safe on Monad to send ${v.value} home` })
        return { move, done: false, readiness: false, changed }
      }
      set({ step: 'registering', note: 'registering the remote for the new owners' })
    }
  }
  const sessionKey = move.from?.sessionKey ?? (BigInt(reg.remote) !== 0n ? reg.sessionKey : await ports.sessionKey())
  const target = ports.target(move.owners, sessionKey, capUsd)
  if (!target) {
    note('the new remote could not be derived')
    return { move, done: false, readiness: false, changed }
  }
  const registered = BigInt(reg.remote) !== 0n && isAddressEqual(reg.remote, target.address)
  if (!registered) {
    if (move.step !== 'registering') set({ step: 'registering' })
    const sent = await ports.register(sessionKey)
    note(sent ? 'registerRemote sent for the new owners' : 'registerRemote waits for its turn')
    return { move, done: false, readiness: false, changed }
  }
  if (move.step !== 'provisioning' || !move.to || !isAddressEqual(move.to.address, target.address)) set({ step: 'provisioning', to: target, note: 'creating the new Safe on Monad' })
  if (reg.ready) return { move, done: true, readiness: false, changed: true }
  const running = await ports.provision(move.to!, sessionKey, capUsd)
  note(running ? 'proving the new Safe on Monad ready to Base' : 'creating the new Safe on Monad')
  return { move, done: false, readiness: running, changed }
}
