// otto/mamoru#615: the team's Safe, read at the start and every quarter of an hour on the networks this operator reads. It is a
// guardian of every account that took it, so a change of its people, its threshold, a module, a guard, or a transaction that this
// configuration does not know of is an alert. Until it is as it should be on all of them it is offered to nobody, and it counts as no
// way back of the accounts that have it. While the one of beta grows to its second signer it is not as expected on one side or the
// other, the chain or this configuration, and that is an alert too. The new value needs a restart, so the first good read after it
// closes that one in the log, with the same words. With none configured nothing here runs.
import type { PublicClient } from 'viem'
import type { Registry } from '@mamoru/registry'
import { everyTeamSafe, readTeamSafe, teamCounts, type TeamSafe, type TeamSafeRead, type TeamSafes } from '@mamoru/account/team-safe'
import { logErr } from './metrics.ts'

export const TEAM_SAFE_READ_MS = 15 * 60_000
/**
 * How long a good read counts, from the time of the block it was made at, while the ones after it say nothing newer, and when that is an
 * alert: one that does not answer is not a Safe that changed. By the block and not by when it was asked, a node that stays at an old one
 * gives it no more time.
 */
export const TEAM_SAFE_GOOD_MS = 3 * TEAM_SAFE_READ_MS
/** What an account is told of it is from a pass at most this old. One a minute whoever asks, and only for accounts that have it or can take it. */
export const TEAM_SAFE_FRESH_MS = 60_000
/** How long whoever asks waits for that pass. Then the answer is by the last state. */
export const TEAM_SAFE_WAIT_MS = 3_000
/** How long a network has to answer about one Safe. What comes later is not taken. */
export const TEAM_SAFE_ANSWER_MS = 60_000

export type TeamChain = { chainId: number; client: PublicClient; registry: Registry }
/** `state`: what it was at `block`, the last one it was read from, and `at` that block's time. Before it was ever read, null and when it was first asked. */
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

  /** It was good at the last block it was read from on every network read here, and none of those is too old. Before the first read it was not. */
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

  /** One pass over every network, and never two at once: the one under way is everybody's. One that ended less than `fresh` ago is enough. It never fails. */
  read(fresh = 0): Promise<void> {
    if (this.running) return this.running
    if (this.now() - this.ended < fresh) return Promise.resolve()
    const each = this.chains.flatMap((c) => everyTeamSafe(this.safes).map((team) => this.readOne(c, team).catch((e) => logErr('[team-safe] a read did not end:', e))))
    this.running = Promise.all(each)
      .then(() => void (this.ended = this.now()))
      .finally(() => void (this.running = null))
    return this.running
  }

  /** What is known of it as of the last minute, for whoever waits for an answer: it is not kept for longer than TEAM_SAFE_WAIT_MS. */
  fresh(): Promise<void> {
    return Promise.race([this.read(TEAM_SAFE_FRESH_MS), this.sleep(TEAM_SAFE_WAIT_MS)])
  }

  /** An alert that fails was not given, so the next read gives it again. What was read is kept all the same. */
  private tell(text: string): boolean {
    try {
      this.alert(text)
      return true
    } catch (e) {
      logErr('[team-safe] an alert was not given:', e)
      return false
    }
  }

  /**
   * What was read, or why it says nothing of now: a node behind the one that answered before, or one whose newest block is too old to say
   * that it is good. Of the same block, the answer that finds it wrong stands: with two that differ it is not known to be good.
   */
  private heard(said: TeamSafeRead, was: Last): TeamSafeRead {
    const no = (error: string) => ({ kind: 'unread' as const, error })
    if (said.kind === 'unread') return said
    if (said.block < was.block) return no(`it answered of block ${said.block}, before block ${was.block}`)
    // A block of the future is one of now, and the same block again is as old as it was: a clock that is behind gives no read more time.
    const at = Math.min(said.at, this.now(), said.block === was.block ? was.at : said.at)
    if (said.kind !== 'ok') return { ...said, at }
    if (said.block === was.block && was.state !== 'ok') return no(`it answered of block ${said.block} again, at which it was not as it should be`)
    return this.now() - at < TEAM_SAFE_GOOD_MS ? { ...said, at } : no(`the newest block there is ${said.block}, of ${Math.round((this.now() - at) / 60_000)} minutes ago`)
  }

  private async readOne(c: TeamChain, team: TeamSafe): Promise<void> {
    const key = `${c.chainId} ${team.address}`
    const said = await Promise.race([readTeamSafe(c.client, team, c.registry), this.sleep(TEAM_SAFE_ANSWER_MS).then(() => ({ kind: 'unread' as const, error: `nothing in ${TEAM_SAFE_ANSWER_MS / 1000} s` }))])
    const was: Last = this.last.get(key) ?? { state: null, block: -1n, at: this.now(), told: null }
    const r = this.heard(said, was)
    const name = `the team's Safe ${team.address} on chain ${c.chainId}`
    const until = this.safes.former.includes(team) ? '' : `. Until it is as it should be it is offered to nobody${team === this.safes.current ? ', and no account that has it counts it as a way back' : ''}`
    let { told } = was
    if (r.kind === 'unread') {
      // Said once, and not of one that was already said to be wrong.
      const minutes = Math.round((this.now() - was.at) / 60_000)
      if (told === null && this.now() - was.at >= TEAM_SAFE_GOOD_MS && this.tell(`${name} has not answered for ${minutes} minutes: ${r.error}${until}`)) told = 'unread'
      this.last.set(key, { ...was, told })
      return
    }
    const state = r.kind === 'other' ? r.why : r.kind === 'none' ? 'nothing is there' : 'ok'
    const well = `${name} is as it should be`
    if (state !== 'ok') {
      if (told !== state && this.tell(`${name}: ${state}. It is a guardian of the accounts that took it${until}`)) told = state
    } else if (told !== null) {
      if (this.tell(`${well} again`)) told = null
    } else if (was.state === null) console.log(`[team-safe] ${well}: ${team.threshold} of ${team.owners.length}, its own owners, no module, no guard, ${team.nonce} transaction(s) sent`)
    this.last.set(key, { state, block: r.block, at: r.at, told })
  }
}
