import type { OpView } from '@mamoru/domain'
import { useSyncExternalStore } from 'react'
import { ApiRequestError } from '../api/client.ts'
import { usd } from './money.ts'
import { clockTime } from './time.ts'

// otto/mamoru#680: a signed action left this browser and its answer was lost (api/client.ts `send`, or the Worker's
// SEND_UNKNOWN). The operator keeps an approval's operation before it sends it, so the account's own history says whether it
// arrived. Until that is known nothing says that it was not sent, and nothing asks for another approval.

/** The operator's view of an approval that was sent; a Stop is an `exit`, the sale before leaving Monad a `reduce`. */
type SentKind = 'activate' | 'transfer' | 'exit' | 'renew' | 'reduce'
/** What Home says of a lost send. `gone`: it is known that it never arrived. */
export type LostSend = { kind: Exclude<SentKind, 'reduce'>; at: number; amountUsdc?: string; gone: boolean }

const amountOf = (raw: string | undefined): string => (raw ? `${usd(raw)} USDC` : 'money')
export const lostCopy = {
  busy: 'Checking',
  checking: {
    transfer: 'Mamoru is checking your withdrawal.',
    activate: 'Mamoru is checking that it started.',
    exit: 'Mamoru is checking that it stopped.',
    renew: 'Mamoru is checking your renewal.',
  } satisfies Record<LostSend['kind'], string>,
  gone: {
    transfer: (amount?: string) => `Your withdrawal was not sent. Your ${amountOf(amount)} ${amount ? 'are' : 'is'} still in your account.`,
    activate: () => 'Mamoru did not start. Nothing changed.',
    exit: () => 'Mamoru did not stop. It is still working.',
    renew: () => 'Your renewal was not sent. Nothing changed.',
  } satisfies Record<LostSend['kind'], (amount?: string) => string>,
  goneMove: 'It was not sent. Nothing moved.',
  /** How much and since when, beside the line. */
  meta: (l: Pick<LostSend, 'at' | 'amountUsdc'>): string => [l.amountUsdc ? `${usd(l.amountUsdc)} USDC` : null, clockTime(new Date(l.at).toISOString())].filter(Boolean).join(' · '),
}

/** Nobody knows yet what came of it. */
export const answerLost = (e: unknown): boolean => e instanceof ApiRequestError && e.code === 'SEND_UNKNOWN'
/** It is known that it never arrived; the message says so. */
export class NotSent extends Error {}

const LOOK_MS = 4_000
/** The operator takes an approval for five minutes after it prepared it, and keeps what it took within seconds. */
const TAKEN_MS = 5 * 60_000 + 60_000

// A sign-out ends every search.
let epoch = 0

/**
 * Sends an approval once. When its answer is lost it looks for the operation until it is there, which is then the answer, or
 * until a read begun after the approval ran out does not have it (NotSent, with `gone`). `find`: null, not there; it throws when
 * the account could not be read, which says nothing. `preparedAt`: when this device got what was signed, by its own clock.
 */
export async function sendOrFind<T>(d: {
  send: () => Promise<T>
  find: () => Promise<T | null>
  preparedAt: number
  gone: string
  onLost?: () => void
  now?: () => number
  wait?: (ms: number) => Promise<void>
}): Promise<T> {
  const now = d.now ?? Date.now
  const wait = d.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const mine = epoch
  try {
    return await d.send()
  } catch (lost) {
    if (!answerLost(lost)) throw lost
    d.onLost?.()
    while (mine === epoch) {
      const began = now()
      const read = await d.find().then(
        (found) => ({ found }),
        () => null,
      )
      if (read?.found) return read.found
      if (read && began > d.preparedAt + TAKEN_MS) throw new NotSent(d.gone)
      // An account that cannot be read for this long (signed out elsewhere, Mamoru down) is asked less often.
      await wait(began > d.preparedAt + 2 * TAKEN_MS ? 30_000 : LOOK_MS)
    }
    throw lost
  }
}

/** The operations already there before an approval is sent; null when the history was never read. */
export const knownOps = (ops: readonly Pick<OpView, 'opId'>[] | undefined): ReadonlySet<string> | null => (ops ? new Set(ops.map((o) => o.opId)) : null)
/** How far this device's clock may be from the operator's. */
const SKEW_MS = 2 * 60_000

/** The owner's operation that an approval became: of its kind, and not there before it was sent. */
export function landed(ops: readonly OpView[], sent: { kind: SentKind; known: ReadonlySet<string> | null; since: number; to?: string }): OpView | null {
  const to = sent.to?.toLowerCase()
  return (
    ops.find(
      (o) =>
        o.kind === sent.kind &&
        !/^(eng|dep)-/.test(o.opId) &&
        (sent.known ? !sent.known.has(o.opId) : Date.parse(o.updatedAt) > sent.since - SKEW_MS) &&
        (!to || !o.to || o.to.toLowerCase() === to),
    ) ?? null
  )
}

const NONE: readonly LostSend[] = []
const lost = new Map<string, readonly LostSend[]>()
const listeners = new Set<() => void>()
const write = (accountKey: string, next: readonly LostSend[]): void => {
  if (next.length) lost.set(accountKey, next)
  else lost.delete(accountKey)
  for (const l of listeners) l()
}
/** By account, for as long as the page lives: one of each kind, since nothing of that kind is approved meanwhile. */
export const lostSends = {
  get: (accountKey: string): readonly LostSend[] => lost.get(accountKey) ?? NONE,
  put: (accountKey: string, l: LostSend): void => write(accountKey, [...lostSends.get(accountKey).filter((x) => x.kind !== l.kind), l]),
  drop: (accountKey: string, kind: LostSend['kind']): void => {
    if (lostSends.get(accountKey).some((x) => x.kind === kind)) write(accountKey, lostSends.get(accountKey).filter((x) => x.kind !== kind))
  },
  /** Signed out: the searches end and nothing of them is kept. */
  forget: (): void => {
    epoch++
    lost.clear()
    for (const l of listeners) l()
  },
  subscribe: (l: () => void): (() => void) => {
    listeners.add(l)
    return () => void listeners.delete(l)
  },
}
export function useLostSends(accountKey: string): readonly LostSend[] {
  const read = () => lostSends.get(accountKey)
  return useSyncExternalStore(lostSends.subscribe, read, read)
}
