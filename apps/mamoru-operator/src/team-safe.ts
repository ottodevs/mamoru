// otto/mamoru#615: the team's Safe, read at the start and every quarter of an hour on the networks this operator serves. It is a
// guardian of every account that took it, so a change of its people, its threshold, a module, a guard, or a transaction that this
// configuration does not know of is an alert. Until it is as it should be on all of them, and the app has the same Safes, it is offered
// to nobody; and it counts as no way back of the accounts that have it until the first of the two. While the one of beta grows to its
// second signer it is not as expected on one side or the other, the chain or this configuration, and that is an alert too. The new
// value needs a restart, so the first good read after it closes that one in the log, with the same words. With none configured nothing
// here runs but the comparison with the app: an operator that does not know a Safe the app gives out would refuse the file of who took it.
import type { PublicClient } from 'viem'
import type { Registry } from '@mamoru/registry'
import { everyTeamSafe, readTeamSafe, teamCounts, teamSafeAt, teamSafeIds, type TeamSafe, type TeamSafeIds, type TeamSafeRead, type TeamSafes } from '@mamoru/account/team-safe'
import { logErr, shortAddress } from './metrics.ts'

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

/** `client`: null for a network that is served and that this operator has no RPC of. */
export type TeamChain = { chainId: number; client: PublicClient | null; registry: Registry }
/** `wrong`: not as it should be somewhere. `unread`: not known everywhere. */
export type TeamStanding = 'good' | 'wrong' | 'unread'
/** `state`: what it was at `block`, the last one it was read from, and `at` that block's time. Before it was ever read, null and when it was first asked. */
type Last = { state: string | null; block: bigint; at: number; told: string | null }

export class TeamSafeReads {
  private readonly last = new Map<string, Last>()
  private running: Promise<void> | null = null
  private ended = Number.NEGATIVE_INFINITY
  /** Why the app and this operator do not have the same Safes, or null; undefined before the app said. */
  private differs: string | null | undefined
  /** The last of those that was alerted. */
  private saidDiffers: string | null = null

  /** The app said which the team's Safes are, and they are these. */
  get agreed(): boolean {
    return this.differs === null
  }

  constructor(
    readonly safes: TeamSafes,
    /** The networks this operator serves: its own, and on Base also Monad and Ethereum, each when it is read here (boot.ts). */
    readonly chains: TeamChain[],
    private readonly alert: (text: string) => void = (text) => logErr('[alert]', text),
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => void setTimeout(done, ms).unref?.()),
  ) {}

  /** What it was at the last block it was read from on every network served; a good read stands for a while from that block. Before the first one it is not known. */
  standing(team: Pick<TeamSafe, 'address'>): TeamStanding {
    const each = this.chains.map((c): TeamStanding => {
      const s = this.last.get(`${c.chainId} ${team.address}`)
      if (!s || s.state === null) return 'unread'
      if (s.state !== 'ok') return 'wrong'
      return this.now() - s.at < TEAM_SAFE_GOOD_MS ? 'good' : 'unread'
    })
    return each.includes('wrong') ? 'wrong' : each.includes('unread') ? 'unread' : 'good'
  }

  good(team: Pick<TeamSafe, 'address'>): boolean {
    return this.standing(team) === 'good'
  }

  /** `guardian` is a way back into an account: any that is not the team's, and of those the one for everybody while it is good. */
  counts(guardian: string): boolean {
    return teamCounts(this.safes, guardian, (team) => this.good(team))
  }

  /** `team`, the one an account can take, when it may be given: good everywhere, and the app has the same Safes. */
  offered(team: TeamSafe | null | undefined): TeamSafe | null {
    return team && this.agreed && this.good(team) ? team : null
  }

  /** What the app says the team's Safes are, at each pull of the settings. Null: an app that does not say. */
  compare(app: TeamSafeIds | null): void {
    const differs = teamSafesDiffer(this.safes, app)
    this.differs = differs
    if (!differs) this.saidDiffers = null
    else if (differs !== this.saidDiffers && this.tell(`${differs}. The team's Safe is offered to nobody until they are the same`)) this.saidDiffers = differs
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
    const said = c.client
      ? await Promise.race([readTeamSafe(c.client, team, c.registry), this.sleep(TEAM_SAFE_ANSWER_MS).then(() => ({ kind: 'unread' as const, error: `nothing in ${TEAM_SAFE_ANSWER_MS / 1000} s` }))])
      : { kind: 'unread' as const, error: 'this operator has no RPC of that network' }
    const was: Last = this.last.get(key) ?? { state: null, block: -1n, at: this.now(), told: null }
    const r = this.heard(said, was)
    const name = `the team's Safe ${shortAddress(team.address)} on chain ${c.chainId}`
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

/**
 * Why this operator and the app do not have the same team Safes, now or before, or null. One that this operator does not know is no
 * guardian of the team to it: it would refuse to recover with the file an account that has both. The same Safe with another state
 * expected of it, or created another way, is not the same either.
 */
export function teamSafesDiffer(mine: TeamSafes | null, app: TeamSafeIds | null): string | null {
  const own = teamSafeIds(mine)
  const at = (id: string | null) => (id ? shortAddress(id.split(':')[0]!) : 'none')
  const list = (t: TeamSafeIds) => `${at(t.current)}, of beta ${at(t.beta)}, before ${t.former.map(at).join(' ') || 'none'}`
  if (!app) return mine ? "the app does not say which the team's Safes are" : null
  if (own.current === app.current && own.beta === app.beta && own.former.join() === [...app.former].sort().join()) return null
  const [here, there] = [list(own), list({ ...app, former: [...app.former].sort() })]
  return here === there ? `the team's Safes (${here}) are not expected to be the same here and in the app` : `the team's Safes are not the same here (${here}) and in the app (${there})`
}

/**
 * otto/mamoru#613: the Safes that are the guardian of an account as the team's and that this configuration does not have: from then on
 * each is a guardian nobody knows, and the account counts one way back less. One line for each.
 */
export function teamSafesLost(accounts: readonly { accountKey: string; teamGuardians?: string[] }[], mine: TeamSafes | null): string[] {
  const lost = [...new Set(accounts.flatMap((a) => a.teamGuardians ?? []))].filter((g) => !teamSafeAt(mine, g))
  return lost.map((g) => {
    const of = accounts.filter((a) => a.teamGuardians?.includes(g))
    return `${shortAddress(g)}, the team's guardian of ${of.length} account(s), is in no MAMORU_TEAM_SAFE*, and to them nobody knows it: put it in MAMORU_TEAM_SAFE_FORMER. ${of.slice(0, 5).map((a) => a.accountKey.slice(0, 8)).join(' ')}`
  })
}

/** `teamSafes` of a pull of the settings: null when it is not there or is not what it should be. */
export function teamSafeIdsOf(raw: unknown): TeamSafeIds | null {
  const t = (raw as { teamSafes?: { current?: unknown; beta?: unknown; former?: unknown } } | null)?.teamSafes
  const at = (x: unknown): x is string => typeof x === 'string' && /^0x[0-9a-f]{40}:[0-9a-f]{16}$/.test(x)
  const one = (x: unknown): x is string | null => x === null || at(x)
  return t && one(t.current) && one(t.beta) && Array.isArray(t.former) && t.former.every(at) ? { current: t.current, beta: t.beta, former: t.former } : null
}
