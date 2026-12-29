// otto/mamoru#615: the team's Safe, read at the start and every quarter of an hour on the networks this operator reads. It is a
// guardian of every account that took it, so a change of its two people, its threshold, a module or a guard is an alert, and it is
// offered to nobody until its last read was good on all of them. With none configured nothing here runs.
import type { PublicClient } from 'viem'
import type { Registry } from '@mamoru/registry'
import { readTeamSafe, type TeamSafe, type TeamSafeClient, type TeamSafes } from '@mamoru/account/team-safe'
import { logErr } from './metrics.ts'

export const TEAM_SAFE_READ_MS = 15 * 60_000
/** Reads in a row that fail before it is an alert: one that does not answer is not a Safe that changed. */
export const TEAM_SAFE_UNREAD_ALERT = 3

export type TeamChain = { chainId: number; client: PublicClient; registry: Registry }

export class TeamSafeReads {
  /** What each Safe was on each network at its last read, how many reads in a row did not answer, and what was alerted of it. */
  private readonly last = new Map<string, { state: string; unread: number; told: string | null }>()

  constructor(
    readonly safes: TeamSafes,
    /** The networks this operator reads: its own, and Ethereum once the one on Base has a client of it. */
    readonly chains: TeamChain[],
    private readonly alert: (text: string) => void = (text) => logErr('[alert]', text),
  ) {}

  /** Its last read was good on every network read here. Before the first one it was not. */
  good(team: Pick<TeamSafe, 'address'>): boolean {
    return this.chains.every((c) => this.last.get(`${c.chainId} ${team.address}`)?.state === 'ok')
  }

  async read(): Promise<void> {
    const { current, former } = this.safes
    for (const c of this.chains) {
      for (const team of [...(current ? [current] : []), ...former]) {
        const key = `${c.chainId} ${team.address}`
        const was = this.last.get(key)
        const r = await readTeamSafe(c.client as unknown as TeamSafeClient, team, c.registry)
        const state = r.kind === 'other' ? r.why : r.kind === 'none' ? 'nothing is there' : r.kind
        const unread = r.kind === 'unread' ? (was?.unread ?? 0) + 1 : 0
        let told = was?.told ?? null
        const name = `the team's Safe ${team.address} on chain ${c.chainId}`
        const offer = team === current ? '. It is offered to nobody until it is as it should be' : ''
        if (r.kind === 'unread') {
          if (unread === TEAM_SAFE_UNREAD_ALERT) this.alert(`${name} did not answer ${unread} times in a row: ${r.error}${offer}`)
          if (unread >= TEAM_SAFE_UNREAD_ALERT) told = state
        } else if (r.kind !== 'ok') {
          if (told !== state) this.alert(`${name}: ${state}. It is a guardian of the accounts that took it${offer}`)
          told = state
        } else {
          if (told !== null) this.alert(`${name} is as it should be again`)
          else if (!was) console.log(`[team-safe] ${name}: 2 of 2, its two owners, no module, no guard`)
          told = null
        }
        this.last.set(key, { state, unread, told })
      }
    }
  }
}
