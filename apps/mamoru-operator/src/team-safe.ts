// otto/mamoru#615: the team's Safe, read at the start and every quarter of an hour on the networks this operator reads. It is a
// guardian of every account that took it, so a change of its people, its threshold, a module, a guard, or a transaction that this
// configuration does not know of is an alert, and it is offered to nobody until its last read was good on all of them. While the
// one of beta grows to its second signer it is not as expected on one side or the other, the chain or this configuration, and that
// is an alert too: it ends when both say the same. With none configured nothing here runs.
import type { PublicClient } from 'viem'
import type { Registry } from '@mamoru/registry'
import { everyTeamSafe, readTeamSafe, type TeamSafe, type TeamSafeClient, type TeamSafes } from '@mamoru/account/team-safe'
import { logErr } from './metrics.ts'

export const TEAM_SAFE_READ_MS = 15 * 60_000
/** Reads in a row that fail before it is an alert: one that does not answer is not a Safe that changed. */
export const TEAM_SAFE_UNREAD_ALERT = 3
/** What an account is told of it is from a pass at most this old. One a minute whoever asks, and only for accounts that have it or can take it. */
export const TEAM_SAFE_FRESH_MS = 60_000

export type TeamChain = { chainId: number; client: PublicClient; registry: Registry }

export class TeamSafeReads {
  /** What each Safe was on each network at its last read, how many reads in a row did not answer, and what was alerted of it. */
  private readonly last = new Map<string, { state: string; unread: number; told: string | null }>()
  private pass: { at: number; done: Promise<void> } | null = null

  constructor(
    readonly safes: TeamSafes,
    /** The networks this operator reads: its own, and Ethereum once the one on Base has a client of it. */
    readonly chains: TeamChain[],
    private readonly alert: (text: string) => void = (text) => logErr('[alert]', text),
    private readonly now: () => number = Date.now,
  ) {}

  /** Its last read was good on every network read here. Before the first one it was not. */
  good(team: Pick<TeamSafe, 'address'>): boolean {
    return this.chains.every((c) => this.last.get(`${c.chainId} ${team.address}`)?.state === 'ok')
  }

  /** One pass over every network; one that started less than `fresh` ago is enough. */
  read(fresh = 0): Promise<void> {
    if (this.pass && this.now() - this.pass.at < fresh) return this.pass.done
    this.pass = { at: this.now(), done: this.readAll() }
    return this.pass.done
  }

  private async readAll(): Promise<void> {
    for (const c of this.chains) {
      for (const team of everyTeamSafe(this.safes)) {
        const key = `${c.chainId} ${team.address}`
        const was = this.last.get(key)
        const r = await readTeamSafe(c.client as unknown as TeamSafeClient, team, c.registry)
        const state = r.kind === 'other' ? r.why : r.kind === 'none' ? 'nothing is there' : r.kind
        const unread = r.kind === 'unread' ? (was?.unread ?? 0) + 1 : 0
        let told = was?.told ?? null
        const name = `the team's Safe ${team.address} on chain ${c.chainId}`
        const offer = !this.safes.former.includes(team) ? '. It is offered to nobody until it is as it should be' : ''
        if (r.kind === 'unread') {
          if (unread === TEAM_SAFE_UNREAD_ALERT) this.alert(`${name} did not answer ${unread} times in a row: ${r.error}${offer}`)
          if (unread >= TEAM_SAFE_UNREAD_ALERT) told = state
        } else if (r.kind !== 'ok') {
          if (told !== state) this.alert(`${name}: ${state}. It is a guardian of the accounts that took it${offer}`)
          told = state
        } else {
          if (told !== null) this.alert(`${name} is as it should be again`)
          else if (!was) console.log(`[team-safe] ${name}: ${team.threshold} of ${team.owners.length}, its own owners, no module, no guard, ${team.nonce} transaction(s) sent`)
          told = null
        }
        this.last.set(key, { state, unread, told })
      }
    }
  }
}
