// otto/mamoru#497, dev only: the recovery screens without a server, a chain or a passkey. `?recover=<case>`: the state the
// attempt is in (`flow`: it starts and waits). The password "wrong" does not open the file, "other" is another account's
// file (known only by the server), "behind" asks about two networks that stay behind and "unchecked" about one that did not answer, with "differ" one says otherwise than Mamoru, "signer" and "refused" are of a passkey that cannot be used;
// the passkey prompt is closed the first time with `&nopasskey`. One network alone will have two signers with `&two`.
import type { Address } from '@mamoru/domain'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { stillOut, type LeftOutSafe, type RecoveryClient, type RecoveryProgress, type RecoveryTarget } from '../lib/recovery-flow.ts'
import { FIXTURE_ADDRESS } from './empty-account.ts'

export const RECOVERY_CASES = ['flow', 'staging', 'unsettled', 'waiting', 'day9', 'home_ready', 'split', 'held', 'closed', 'bound', 'ended', 'taken', 'dropped', 'gone', 'unread'] as const
export type RecoveryCase = (typeof RECOVERY_CASES)[number]

/** The passkey that is made here. Its key is the base point of the curve, so nobody's. */
export const FIXTURE_PASSKEY = { credentialId: 'Zml4dHVyZS1uZXctcGFzc2tleQ', x: '0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296', y: '0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5' } as const
const DAY = 86_400_000
const DAYS = 14
/** One with nothing that Mamoru reads, and one with money. */
const LEFT_OUT: LeftOutSafe[] = [
  { chainId: 1, network: 'Ethereum', safe: FIXTURE_ADDRESS as Address, reason: 'other-guardians', hasMoney: false },
  { chainId: 143, network: 'Monad', safe: FIXTURE_ADDRESS as Address, reason: 'no-passkey-signer', hasMoney: true, moneyRead: true },
]
const failed = (code: string, message = code) => Object.assign(new Error(message), { code })

export function progressFixture(state: Exclude<RecoveryCase, 'gone' | 'unread'>, now = Date.now()): RecoveryProgress {
  const gone = state === 'day9' ? 8.4 * DAY : ['home_ready', 'split', 'held', 'closed', 'bound'].includes(state) ? DAYS * DAY : state === 'ended' ? 5 * DAY : 60_000
  const startedAt = now - gone
  const target = (chainId: number, network: string, minutes: number, s: RecoveryTarget['state']): RecoveryTarget => ({
    chainId,
    network,
    safe: FIXTURE_ADDRESS as Address,
    state: s,
    executeAfter: ['staged', 'sending', 'unsettled', 'open'].includes(s) ? null : String(Math.floor((startedAt + DAYS * DAY + minutes * 60_000) / 1000)),
    waitSeconds: DAYS * 86_400,
  })
  const all = (a: RecoveryTarget['state'], b = a, c = a) => [target(8453, 'Base', 0, a), target(1, 'Ethereum', 1, b), target(143, 'Monad', 24, c)]
  const of = { flow: all('waiting'), waiting: all('waiting'), day9: all('waiting'), staging: all('sending', 'staged', 'staged'), unsettled: all('unsettled'), home_ready: all('done', 'waiting', 'waiting'), split: all('done', 'done', 'left-behind'), held: [...all('done').slice(0, 2), { ...target(143, 'Monad', 24, 'waiting'), held: 'home-changed' as const }], closed: [...all('done').slice(0, 2), { ...target(143, 'Monad', 24, 'waiting'), held: 'closed' as const }], bound: all('done'), ended: all('cancelled', 'waiting', 'open'), taken: all('taken', 'taken', 'taken'), dropped: all('staged') }[state]
  const last = Math.max(...of.map((t) => Number(t.executeAfter ?? 0)))
  return { state: state === 'flow' || state === 'day9' ? 'waiting' : state === 'held' || state === 'closed' ? 'split' : state, startedAt: new Date(startedAt).toISOString(), readyAt: state === 'staging' || state === 'unsettled' || state === 'dropped' ? null : String(last), targets: of, leftOut: [] }
}

export function recoveryFixture(which: RecoveryCase, delay: <T>(v: T) => Promise<T>, closedOnce = false, two = false): RecoveryClient {
  let closed = !closedOnce
  let state = which
  let alone: RecoveryProgress | null = null
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const open = async (password: string) => {
    await wait(700)
    if (password === 'wrong') throw failed('wrong-password')
    if (password === 'other') throw failed('RECOVERY_NOT_OFFERED')
    if (password === 'signer') throw failed('RECOVERY_ALREADY_OWNER')
    // The same, with a request of before that can still arrive.
    if (password === 'signer-out') throw stillOut(failed('RECOVERY_ALREADY_OWNER'))
    if (password === 'refused') throw failed('RECOVERY_PASSKEY_REFUSED')
    if (password === 'differ') throw failed('RECOVERY_NETWORKS_DIFFER')
  }
  return {
    check: async ({ password }) => {
      await wait(300)
      if (password === 'wrong') throw failed('wrong-password')
    },
    createPasskey: async () => {
      await wait(500)
      if (!closed) {
        closed = true
        throw failed('PASSKEY_CANCELLED')
      }
      return FIXTURE_PASSKEY
    },
    start: async ({ password, leaveOut }) => {
      await open(password)
      const asks: Record<string, LeftOutSafe[]> = { behind: LEFT_OUT, unchecked: [{ ...LEFT_OUT[1]!, reason: 'not-deployed', hasMoney: false, unread: true }] }
      if (asks[password] && !(await leaveOut(asks[password]))) throw failed('RECOVERY_LEFT_OUT')
      state = 'waiting'
      return { attempt: 'fixture', progress: progressFixture('waiting') }
    },
    one: async ({ password, owners }) => {
      const signers = [recoveryPasskeyOwner(BigInt(FIXTURE_PASSKEY.x), BigInt(FIXTURE_PASSKEY.y)).address, ...(two ? ['0x5a7E00000000000000000000000000000000c0De' as Address] : [])]
      if (!(await owners({ owners: signers, threshold: signers.length }))) throw failed('RECOVERY_LEFT_OUT')
      await open(password)
      // The first recovery with its own dates, still split while the last network waits.
      const first = progressFixture('split')
      alone = { ...first, targets: [...first.targets.slice(0, 2), progressFixture('waiting').targets[2]!] }
      return { attempt: 'fixture', progress: alone }
    },
    progress: () => (state === 'unread' ? Promise.reject(failed('RECOVERY_UNAVAILABLE')) : delay(alone ?? (state === 'gone' ? null : progressFixture(state)))),
  }
}
