// otto/mamoru#615: the team's Safe, read at the start and every quarter of an hour on the networks this operator reads. It is a
// guardian of every account that took it, so a change of its people, its threshold, a module, a guard, or a transaction that this
// configuration does not know of is an alert. Until it is as it should be on all of them it is offered to nobody, and it counts as no
// way back of the accounts that have it. While the one of beta grows to its second signer it is not as expected on one side or the
// other, the chain or this configuration, and that is an alert too. The new value needs a restart, so the first good read after it
// closes that one in the log, with the same words. With none configured nothing here runs.
import type { PublicClient } from 'viem'
import type { Registry } from '@mamoru/registry'
import { everyTeamSafe, readTeamSafe, teamCounts, type TeamSafe, type TeamSafeClient, type TeamSafes } from '@mamoru/account/team-safe'
import { logErr } from './metrics.ts'

export const TEAM_SAFE_READ_MS = 15 * 60_000
/** How long a good read counts while the ones after it do not answer, and when that is an alert: one that does not answer is not a Safe that changed. */
export const TEAM_SAFE_GOOD_MS = 3 * TEAM_SAFE_READ_MS
/** What an account is told of it is from a pass at most this old. One a minute whoever asks, and only for accounts that have it or can take it. */
export const TEAM_SAFE_FRESH_MS = 60_000
/** How long whoever asks waits for that pass. Then the answer is by the last state. */
export const TEAM_SAFE_WAIT_MS = 3_000
/** How long a network has to answer about one Safe. What comes later is not taken. */
export const TEAM_SAFE_ANSWER_MS = 60_000

export type TeamChain = { chainId: number; client: PublicClient; registry: Registry }
/** `state`: what it was when it last answered, from `block`, and `at` when that was; before it ever did, null and when it was first asked. */
type Last = { state: string | null; block: bigint; at: number; told: string | null }

export class TeamSafeReads {
  private readonly last = new Map<string, Last>()
  private running: Promise<void> | null = null
  private ended = Number.NEGATIVE_INFINITY

  constructor(
    readonly safes: TeamSafes,
    /** The networks this operator reads: its own, and Ethereum once the one on Base has a client of it. */
    readonly chains: TeamChain[],
    private readonly alert: (text: string) => void = (text) => logErr('[alert]', text),
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => void setTimeout(done, ms).unref?.()),
  ) {}

  /** It was good on every network read here when each last answered, and none of those is too long ago. Before the first read it was not. */
  good(team: Pick<TeamSafe, 'address'>): boolean {
    return this.chains.every((c) => {
      const s = this.last.get(`${c.chainId} ${team.address}`)
      return s?.state === 'ok' && this.now() - s.at < TEAM_SAFE_GOOD_MS
    })
  }

  /** `guardian` is a way back into an account: any that is not the team's, and of those the one for everybody while it is good. */
  counts(guardian: string): boolean {
    return teamCounts(this.safes, guardian, (team) => this.good(team))
  }

  /** One pass over every network, and never two at once: the one under way is everybody's. One that ended less than `fresh` ago is enough. */
  read(fresh = 0): Promise<void> {
    if (this.running) return this.running
    if (this.now() - this.ended < fresh) return Promise.resolve()
    this.running = Promise.all(this.chains.flatMap((c) => everyTeamSafe(this.safes).map((team) => this.readOne(c, team)))).then(() => {
      this.running = null
      this.ended = this.now()
    })
    return this.running
  }

  /** What is known of it as of the last minute, for whoever waits for an answer: it is not kept for longer than TEAM_SAFE_WAIT_MS. */
  fresh(): Promise<void> {
    return Promise.race([this.read(TEAM_SAFE_FRESH_MS), this.sleep(TEAM_SAFE_WAIT_MS)])
  }

  private async readOne(c: TeamChain, team: TeamSafe): Promise<void> {
    const key = `${c.chainId} ${team.address}`
    const said = await Promise.race([readTeamSafe(c.client as unknown as TeamSafeClient, team, c.registry), this.sleep(TEAM_SAFE_ANSWER_MS).then(() => ({ kind: 'unread' as const, error: `nothing in ${TEAM_SAFE_ANSWER_MS / 1000} s` }))])
    const was: Last = this.last.get(key) ?? { state: null, block: -1n, at: this.now(), told: null }
    // A node behind the one that answered before says nothing of now.
    const r = said.kind !== 'unread' && said.block < was.block ? { kind: 'unread' as const, error: `it answered of block ${said.block}, before block ${was.block}` } : said
    const name = `the team's Safe ${team.address} on chain ${c.chainId}`
    const until = this.safes.former.includes(team) ? '' : `. Until it is as it should be it is offered to nobody${team === this.safes.current ? ', and no account that has it counts it as a way back' : ''}`
    if (r.kind === 'unread') {
      // Said once, and not of one that was already said to be wrong.
      const say = was.told === null && this.now() - was.at >= TEAM_SAFE_GOOD_MS
      if (say) this.alert(`${name} has not answered for ${Math.round((this.now() - was.at) / 60_000)} minutes: ${r.error}${until}`)
      this.last.set(key, { ...was, told: say ? 'unread' : was.told })
      return
    }
    const state = r.kind === 'other' ? r.why : r.kind === 'none' ? 'nothing is there' : 'ok'
    const well = `${name} is as it should be`
    if (state !== 'ok' && was.told !== state) this.alert(`${name}: ${state}. It is a guardian of the accounts that took it${until}`)
    if (state === 'ok' && was.told !== null) this.alert(`${well} again`)
    else if (state === 'ok' && was.state === null) console.log(`[team-safe] ${well}: ${team.threshold} of ${team.owners.length}, its own owners, no module, no guard, ${team.nonce} transaction(s) sent`)
    this.last.set(key, { state, block: r.block, at: this.now(), told: state === 'ok' ? null : state })
  }
}
