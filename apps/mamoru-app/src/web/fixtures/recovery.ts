// otto/mamoru#497, dev only: the recovery screens without a server, a chain or a passkey. `?recover=<case>`: the state the
// attempt is in (`flow`: it starts and waits). The password "wrong" does not open the file, "other" is another account's
// file (known only by the server), "behind" asks about a network that stays behind; the passkey prompt is closed the first time with `&nopasskey`.
import type { Address } from '@mamoru/domain'
import type { RecoveryClient, RecoveryProgress, RecoveryTarget } from '../lib/recovery-flow.ts'
import { FIXTURE_ADDRESS } from './empty-account.ts'

export const RECOVERY_CASES = ['flow', 'staging', 'unsettled', 'waiting', 'day9', 'home_ready', 'split', 'held', 'bound', 'ended', 'taken', 'dropped', 'gone', 'unread'] as const
export type RecoveryCase = (typeof RECOVERY_CASES)[number]

const DAY = 86_400_000
const DAYS = 14
const failed = (code: string, message = code) => Object.assign(new Error(message), { code })

export function progressFixture(state: Exclude<RecoveryCase, 'gone' | 'unread'>, now = Date.now()): RecoveryProgress {
  const gone = state === 'day9' ? 8.4 * DAY : ['home_ready', 'split', 'held', 'bound'].includes(state) ? DAYS * DAY : state === 'ended' ? 5 * DAY : 60_000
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
  const of = { flow: all('waiting'), waiting: all('waiting'), day9: all('waiting'), staging: all('sending', 'staged', 'staged'), unsettled: all('unsettled'), home_ready: all('done', 'waiting', 'waiting'), split: all('done', 'done', 'left-behind'), held: [...all('done').slice(0, 2), { ...target(143, 'Monad', 24, 'waiting'), held: 'home-changed' as const }], bound: all('done'), ended: all('cancelled', 'waiting', 'open'), taken: all('taken', 'taken', 'taken'), dropped: all('staged') }[state]
  const last = Math.max(...of.map((t) => Number(t.executeAfter ?? 0)))
  return { state: state === 'flow' || state === 'day9' ? 'waiting' : state === 'held' ? 'split' : state, startedAt: new Date(startedAt).toISOString(), readyAt: state === 'staging' || state === 'unsettled' || state === 'dropped' ? null : String(last), targets: of, leftOut: [] }
}

export function recoveryFixture(which: RecoveryCase, delay: <T>(v: T) => Promise<T>, closedOnce = false): RecoveryClient {
  let closed = !closedOnce
  let state = which
  let alone: RecoveryProgress | null = null
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const open = async (password: string) => {
    await wait(700)
    if (password === 'wrong') throw failed('wrong-password')
    if (password === 'other') throw failed('RECOVERY_NOT_OFFERED')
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
      return { credentialId: 'Zml4dHVyZS1uZXctcGFzc2tleQ', x: `0x${'11'.repeat(32)}`, y: `0x${'22'.repeat(32)}` }
    },
    start: async ({ password, leaveOut }) => {
      await open(password)
      if (password === 'behind' && !(await leaveOut([{ chainId: 143, network: 'Monad', safe: FIXTURE_ADDRESS as Address, reason: 'no-passkey-signer', hasMoney: true }]))) throw failed('RECOVERY_LEFT_OUT')
      state = 'waiting'
      return { attempt: 'fixture', progress: progressFixture('waiting') }
    },
    one: async ({ password, owners }) => {
      if (!(await owners({ owners: [FIXTURE_ADDRESS as Address], threshold: 1 }))) throw failed('RECOVERY_LEFT_OUT')
      await open(password)
      // The first recovery with its own dates, still split while the last network waits.
      const first = progressFixture('split')
      alone = { ...first, targets: [...first.targets.slice(0, 2), progressFixture('waiting').targets[2]!] }
      return { attempt: 'fixture', progress: alone }
    },
    progress: () => (state === 'unread' ? Promise.reject(failed('RECOVERY_UNAVAILABLE')) : delay(alone ?? (state === 'gone' ? null : progressFixture(state)))),
  }
}
