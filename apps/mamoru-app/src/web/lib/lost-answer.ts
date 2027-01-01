import type { BridgeOutView, EthereumSiblingView, OpView } from '@mamoru/domain'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { onForeignLockChange } from './lock.ts'
import { usd } from './money.ts'
import { clockTime } from './time.ts'

// otto/mamoru#680: a signed action left this browser and its answer was lost (api/client.ts `send`, or the Worker's SEND_UNKNOWN).
// The operator writes an approval's operation down before it sends it, so the account's own history says whether it arrived. Until
// that is known nothing says that it was not sent, and nothing of its kind is approved again. What is looked for is kept in this
// browser from before it leaves, so a page that is lost on the way, a reload and a second tab know it too.

/** What was approved, and what it is in the account's history. */
export const ROW = { activate: 'activate', transfer: 'transfer', exit: 'exit', renew: 'renew', strategy: 'renew', sale: 'reduce', return: 'exit' } as const satisfies Record<string, OpView['kind']>
type OpKind = keyof typeof ROW
/** Those of Ethereum, which have no row in the history: their own status says it. */
type MoveKind = 'bridge' | 'convert' | 'sibling'
const MOVES: readonly string[] = ['bridge', 'convert', 'sibling'] satisfies MoveKind[]

export type LostSend = {
  /** The approval (OwnerTxToSign.prepareId). */
  id: string
  accountKey: string
  kind: OpKind | MoveKind
  amountUsdc?: string
  /** When this device got what was signed, when it sent it, and when it knew that the answer was lost: all by its own clock. */
  preparedAt: number
  at: number
  lostAt?: number
  /** What was there before it was sent: the number of the owner's last operation, or which move. Absent: it could not be read. */
  after?: number
  before?: string
  /** `unsent`: it is known that it never arrived. `unseen`: nobody could say, and nobody looks any more. */
  gone?: 'unsent' | 'unseen'
  goneAt?: number
}

const amountOf = (raw: string | undefined): string => (raw ? `${usd(raw)} USDC` : 'money')
const NAME: Record<OpKind, string> = { transfer: 'withdrawal', activate: 'start', exit: 'stop', renew: 'renewal', strategy: 'new strategy', sale: 'sale on Monad', return: 'move from Monad' }
export const lostCopy = {
  busy: 'Checking',
  checkingMove: 'Mamoru is checking your last approval.',
  checking: {
    transfer: 'Mamoru is checking your withdrawal.',
    activate: 'Mamoru is checking that it started.',
    exit: 'Mamoru is checking that it stopped.',
    renew: 'Mamoru is checking your renewal.',
    strategy: 'Mamoru is checking your new strategy.',
    sale: 'Mamoru is checking your sale on Monad.',
    return: 'Mamoru is checking your move from Monad.',
  } satisfies Record<OpKind, string>,
  gone: {
    transfer: (amount?: string) => `Your withdrawal was not sent. Your ${amountOf(amount)} ${amount ? 'are' : 'is'} still in your account.`,
    activate: () => 'Mamoru did not start. Nothing changed.',
    exit: () => 'Mamoru did not stop. It is still working.',
    renew: () => 'Your renewal was not sent. Nothing changed.',
    strategy: () => 'Your new strategy was not sent. Nothing changed.',
    sale: () => 'Your sale on Monad was not sent. Nothing moved.',
    return: () => 'Your move from Monad was not sent. Nothing moved.',
  } satisfies Record<OpKind, (amount?: string) => string>,
  unseen: (kind: OpKind) => `Mamoru could not find your ${NAME[kind]}. Look at History before you approve it again.`,
  goneMove: 'It was not sent. Nothing moved.',
  unseenMove: 'Mamoru could not find it. Look at your account before you approve it again.',
  close: 'Close',
  /** How much and since when, beside the line. */
  meta: (l: Pick<LostSend, 'at' | 'amountUsdc'>): string => [l.amountUsdc ? `${usd(l.amountUsdc)} USDC` : null, clockTime(new Date(l.at).toISOString())].filter(Boolean).join(' · '),
}
export const isMove = (kind: LostSend['kind']): kind is MoveKind => MOVES.includes(kind)
/** What is said of it: that it is looked for, or what came of looking. */
export function lostLine(l: Pick<LostSend, 'kind' | 'gone' | 'amountUsdc'>): string {
  if (isMove(l.kind)) return l.gone === 'unseen' ? lostCopy.unseenMove : l.gone ? lostCopy.goneMove : lostCopy.checkingMove
  return l.gone === 'unseen' ? lostCopy.unseen(l.kind) : l.gone ? lostCopy.gone[l.kind](l.amountUsdc) : lostCopy.checking[l.kind]
}

/** Nobody knows yet what came of it. */
export const answerLost = (e: unknown): boolean => e instanceof ApiRequestError && e.code === 'SEND_UNKNOWN'
/** The search ended without it; the message says what is known. */
export class NotSent extends Error {}

const MINUTE = 60_000
/** The operator takes an approval for five minutes after it prepared it, and writes down what it took within seconds. */
const TAKEN_MS = 6 * MINUTE
/** The Worker gives the operator 90 seconds (OPERATOR_TIMEOUT_MS), and may still be at it when the browser stops waiting. */
const AT_IT_MS = 90_000 + MINUTE
/** Before this nobody can say that it was not sent: the operator may still take it. */
export const unsentFrom = (l: Pick<LostSend, 'preparedAt' | 'lostAt'>): number => (l.lostAt === undefined ? Infinity : Math.max(l.preparedAt + TAKEN_MS, l.lostAt + AT_IT_MS))
/** Nothing told it apart from what was there before, and it did not show in this long after that. */
const UNSEEN_MS = 10 * MINUTE
/** One that is known not to have arrived is still looked for, in case it does. */
const AFTER_MS = 10 * MINUTE
const LOOK_MS = 4_000
/** An account that cannot be read for long (Mamoru down), and one that has been said, are asked less often. */
const SLOW_MS = 30_000
/** An answer takes a few seconds: a send of another page is not called lost before. */
const ADOPT_MS = 5_000
/** What was there before is read while the passkey is asked for; one that takes longer than this after it holds nothing up. */
const BEFORE_MS = 2_000
const DAY_MS = 24 * 60 * MINUTE
const KEEP_MS = 7 * DAY_MS

/** The send order of an owner operation ("own-12-transfer" is 12); null for an engine row or a deposit. */
export function ownSeq(opId: string): number | null {
  const m = /^own-(\d+)-/.exec(opId)
  return m ? Number(m[1]) : null
}
/** How far this device's clock may be from the operator's. */
const SKEW_MS = 2 * MINUTE
const own = (ops: readonly OpView[]): OpView[] => ops.filter((o) => o.opId.startsWith('own-'))
/** A change of strategy is a renewal that says so. */
const alike = (o: OpView, l: Pick<LostSend, 'kind'>): boolean => o.kind === ROW[l.kind as OpKind] && (l.kind === 'strategy') === !!o.strategyMove

/**
 * The owner's operation that an approval became. An operator that says which approval each one came from is believed, and no
 * other row can be it. One from before that is known by its kind, its amount and, while the page that sent it lives, its address,
 * among those that were not there before.
 */
export function landed(ops: readonly OpView[], l: Pick<LostSend, 'id' | 'kind' | 'amountUsdc' | 'after' | 'at'>, to?: string): OpView | null {
  const rows = own(ops)
  const named = rows.find((o) => o.prepareId === l.id)
  if (named) return named
  const like = (o: OpView): boolean => {
    if (o.prepareId !== undefined || !alike(o, l)) return false
    if (l.after !== undefined ? (ownSeq(o.opId) ?? 0) <= l.after : Date.parse(o.updatedAt) <= l.at - SKEW_MS) return false
    if (to && o.to && o.to.toLowerCase() !== to.toLowerCase()) return false
    // A withdrawal of everything pays Mamoru's fee out of what was asked for.
    return !l.amountUsdc || !o.amountUsdc || [0n, BigInt(o.feeUsdc ?? 0)].some((fee) => BigInt(o.amountUsdc!) + fee === BigInt(l.amountUsdc!))
  }
  return rows.find(like) ?? null
}
/** The number of the owner's last operation; 0 for none. */
const lastOwn = (ops: readonly OpView[]): number => Math.max(0, ...ops.map((o) => ownSeq(o.opId) ?? 0))
/** Whether a history without it says that it is not there: it has what was there before, or that is not known and it names its approvals. */
const tells = (ops: readonly OpView[], l: LostSend): boolean => (l.after !== undefined ? lastOwn(ops) >= l.after : own(ops).some((o) => o.prepareId !== undefined))

/** The owner did it again since, from here or from another device: what was said of the last one is over. */
export const overtaken = (ops: readonly OpView[], l: LostSend): boolean =>
  !!l.gone && own(ops).some((o) => o.state !== 'failed' && alike(o, l) && (l.after === undefined || (ownSeq(o.opId) ?? 0) > l.after) && Date.parse(o.updatedAt) > (l.goneAt ?? l.at))

type Moved = { at: string; userOpHash?: string; l1Tx?: string }
/** Which move it is, whatever its state: '' for none. Its time alone changes with each step. */
const which = (m: Moved | null | undefined): string => (m ? (m.userOpHash ?? m.l1Tx ?? m.at) : '')
const whichSibling = (v: EthereumSiblingView): string => (v.state === 'none' ? '' : `${v.state}:${v.l1Tx ?? ''}`)
/** Whether what Ethereum says now is this move, and not the one from before. Without that one, only what came after the send is. */
export function moved(view: BridgeOutView | EthereumSiblingView, l: Pick<LostSend, 'kind' | 'before' | 'at'>): boolean {
  if (l.kind === 'sibling') {
    const v = view as EthereumSiblingView
    return v.state !== 'none' && (l.before !== undefined ? whichSibling(v) !== l.before : v.state !== 'failed')
  }
  const m = l.kind === 'bridge' ? (view as BridgeOutView).route : (view as BridgeOutView).convert
  return !!m && (l.before !== undefined ? which(m) !== l.before : Date.parse(m.at) > l.at)
}

// ---- what is kept ----------------------------------------------------------------------------------------------------

const KEY = 'mamoru:lost-sends'
type Snapshot = { raw: string | null; all: readonly LostSend[]; by: Map<string, readonly LostSend[]> }
const snap = (raw: string | null, all: readonly LostSend[]): Snapshot => ({ raw, all, by: new Map() })
let held = snap(null, [])
/** Storage refused (private browsing, no room): this page alone knows it. */
let pageOnly = false

function parse(raw: string | null): LostSend[] {
  try {
    const v = JSON.parse(raw ?? '[]') as LostSend[]
    const text = (x: unknown) => typeof x === 'string'
    const time = (x: unknown) => x === undefined || Number.isFinite(x)
    return v.filter(
      (l) =>
        text(l.id) && text(l.accountKey) && Number.isFinite(l.at) && Number.isFinite(l.preparedAt) && [l.lostAt, l.goneAt, l.after].every(time) && (l.before === undefined || text(l.before)) &&
        (isMove(l.kind) || Object.hasOwn(ROW, l.kind)) && (l.amountUsdc === undefined || /^\d{1,40}$/.test(l.amountUsdc)) && [undefined, 'unsent', 'unseen'].includes(l.gone) && Date.now() - l.at < KEEP_MS,
    )
  } catch {
    return []
  }
}
function read(): Snapshot {
  if (pageOnly) return held
  try {
    if (typeof localStorage === 'undefined') return held
    const raw = localStorage.getItem(KEY)
    if (raw !== held.raw) held = snap(raw, parse(raw))
  } catch {
    pageOnly = true
  }
  return held
}
function write(change: (all: readonly LostSend[]) => readonly LostSend[]): void {
  const all = change(read().all)
  const raw = all.length ? JSON.stringify(all) : null
  held = snap(raw, all)
  if (!pageOnly && typeof localStorage !== 'undefined') {
    try {
      if (raw) localStorage.setItem(KEY, raw)
      else localStorage.removeItem(KEY)
    } catch {
      pageOnly = true
    }
  }
  tell()
}
const listeners = new Set<() => void>()
const tell = (): void => listeners.forEach((l) => l())
const heard = (e: StorageEvent): void => {
  if (e.key === KEY || e.key === null) tell()
}

// A sign-out, a lock or another account ends every search.
let epoch = 0
/** What a screen waits for, by approval: kept here as well, as another tab may find it first. `to` never leaves the page. */
type Waiter = { l: LostSend; to?: string; found: (v: unknown) => void; none: (e: unknown) => void; lost: unknown }
const waiters = new Map<string, Waiter>()
const searches = new Map<string, { wake: () => void }>()
let watching: (() => void) | undefined
/** Said by a screen that is open, so Home does not say it too. */
let onScreen: readonly string[] = []

const change = (id: string, patch: Partial<LostSend>): void => {
  const w = waiters.get(id)
  if (w) w.l = { ...w.l, ...patch }
  if (read().all.some((l) => l.id === id)) write((all) => all.map((l) => (l.id === id ? { ...l, ...patch } : l)))
}
const remove = (gone: (l: LostSend) => boolean): void => {
  if (read().all.some(gone)) write((all) => all.filter((l) => !gone(l)))
}
/** What this page is sending, with its answer still to come: its screen has it. */
const sending = new Set<string>()
const shown = (l: LostSend): boolean => !sending.has(l.id)

function stop(): void {
  epoch++
  for (const s of searches.values()) s.wake()
  searches.clear()
  const open = [...waiters.values()]
  waiters.clear()
  for (const w of open) w.none(w.lost)
}

/** What stays of an account that is closed on this device: what may still be on its way, without how much it was. */
const closed = (l: LostSend): LostSend[] => (l.gone ? [] : [{ ...l, amountUsdc: undefined }])

export const lostSends = {
  /** By account, each of those nobody has an answer to, without the ones that this page is sending. */
  get(accountKey: string): readonly LostSend[] {
    const s = read()
    let mine = s.by.get(accountKey)
    if (!mine) s.by.set(accountKey, (mine = s.all.filter((l) => l.accountKey === accountKey && shown(l))))
    return mine
  },
  /** Whether one of this kind is being sent, from here too, or looked for: nothing of it is approved meanwhile. */
  checking: (accountKey: string, kind: LostSend['kind']): boolean => read().all.some((l) => l.accountKey === accountKey && l.kind === kind && !l.gone),
  drop: (id: string): void => remove((l) => l.id === id),
  /** Another approval of this kind is asked for, or worked: what was said of the last one goes. */
  dropGone: (accountKey: string, kind: LostSend['kind']): void => remove((l) => l.accountKey === accountKey && l.kind === kind && !!l.gone),
  /** These accounts are signed in: what is left of another one waits for its own next sign-in, and nobody sees it here. */
  only(accountKeys: readonly string[]): void {
    const other = (l: LostSend): boolean => !accountKeys.includes(l.accountKey)
    if (read().all.some((l) => other(l) && (l.gone || l.amountUsdc))) write((all) => all.flatMap((l) => (other(l) ? closed(l) : [l])))
  },
  /** Signed out or locked: the searches end. */
  forget(): void {
    stop()
    write((all) => all.flatMap(closed))
  },
  subscribe(l: () => void): () => void {
    if (!listeners.size && typeof window !== 'undefined') window.addEventListener('storage', heard)
    listeners.add(l)
    return () => {
      listeners.delete(l)
      if (!listeners.size && typeof window !== 'undefined') window.removeEventListener('storage', heard)
    }
  },
}

// ---- the search ------------------------------------------------------------------------------------------------------

type Clock = { now: () => number; wait: (ms: number) => Promise<void> }
const CLOCK: Clock = { now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)) }
const signedOut = (e: unknown): boolean => e instanceof ApiRequestError && e.status === 401

/** What is still looked for in this account: what is kept, and what a screen of this page waits for. */
function open(accountKey: string, now: number): LostSend[] {
  const kept = read().all
  const all = [...kept, ...[...waiters.values()].map((w) => w.l).filter((l) => !kept.some((k) => k.id === l.id))]
  return all.filter((l) => l.accountKey === accountKey && shown(l) && (!l.gone || now < (l.goneAt ?? 0) + AFTER_MS))
}

function found(l: LostSend, answer: unknown): void {
  const w = waiters.get(l.id)
  waiters.delete(l.id)
  lostSends.drop(l.id)
  w?.found(answer)
}
function ended(l: LostSend, gone: NonNullable<LostSend['gone']>, now: number): void {
  change(l.id, { gone, goneAt: now })
  const w = waiters.get(l.id)
  waiters.delete(l.id)
  w?.none(new NotSent(lostLine({ ...l, gone })))
}

/**
 * Looks for everything that is open in an account until each is found, or a reading begun after nobody can take it any more does
 * not have it. An account that could not be read says nothing. One search by account and page; it ends with the session.
 */
export function lookForLost(api: ApiClient, qc: QueryClient, accountKey: string, clock: Clock = CLOCK): void {
  const running = searches.get(accountKey)
  if (running) return running.wake()
  // Locked, unlocked or signed out in another tab: here the searches end too.
  watching ??= onForeignLockChange(stop)
  const mine = epoch
  let wake = (): void => undefined
  searches.set(accountKey, { wake: () => wake() })
  const end = (): void => {
    if (mine === epoch) searches.delete(accountKey)
  }

  /** One reading, and what it says of each of `sends`. False: the session ended. */
  const look = async <T>(sends: LostSend[], ask: () => Promise<T>, d: { find: (v: T, l: LostSend) => unknown; tells: (v: T, l: LostSend) => boolean; keep: (v: T) => void }): Promise<boolean> => {
    if (!sends.length) return true
    const began = clock.now()
    let v = undefined as T
    try {
      v = await ask()
    } catch (e) {
      if (signedOut(e)) return false
      // Mamoru is down or busy, or there is no connection: nothing is known, however long it takes. A refusal is an answer, one that says nothing.
      if (!(e instanceof ApiRequestError) || e.status >= 500 || e.status === 429) return true
    }
    // Signed out while it was on its way: it belongs to nobody here.
    if (mine !== epoch) return false
    const says = sends.map((l) => {
      try {
        return { it: d.find(v, l), tells: d.tells(v, l) }
      } catch {
        // Not to be understood: it does not have it, nor say that it is not there.
        return { it: null, tells: false }
      }
    })
    // First what was read, and then the line goes: what waits for it is never free in between.
    if (says.some((s) => s.it)) d.keep(v)
    sends.forEach((l, i) => {
      const { it, tells } = says[i]!
      if (it) return found(l, it)
      // Another tab knew it first: what this page waits for ends as well.
      if (l.gone) return waiters.has(l.id) ? ended(l, l.gone, l.goneAt ?? began) : undefined
      if (began <= unsentFrom(l)) return
      if (tells) ended(l, 'unsent', began)
      else if (began > unsentFrom(l) + UNSEEN_MS) ended(l, 'unseen', began)
    })
    return true
  }

  void (async () => {
    while (mine === epoch) {
      // What another page sent and never heard of: that page is gone by now, or as lost as this one.
      for (const l of open(accountKey, clock.now())) if (l.lostAt === undefined && clock.now() - l.at >= ADOPT_MS) change(l.id, { lostAt: clock.now() })
      const sends = open(accountKey, clock.now())
      if (!sends.length) return end()
      const ops = sends.filter((l) => !isMove(l.kind))
      const routes = sends.filter((l) => l.kind === 'bridge' || l.kind === 'convert')
      const siblings = sends.filter((l) => l.kind === 'sibling')
      const signedIn = await Promise.all([
        look(ops, () => api.ops(accountKey), {
          find: (v, l) => landed(v.ops, l, waiters.get(l.id)?.to),
          tells: (v, l) => tells(v.ops, l),
          keep: (v) => {
            qc.setQueryData(queryKeys.ops(accountKey), v)
            void qc.invalidateQueries({ queryKey: queryKeys.funding(accountKey) })
          },
        }),
        look(routes, () => api.bridgeOutStatus(accountKey), {
          find: (v, l) => moved(v, l) && v,
          tells: (_, l) => l.before !== undefined,
          keep: (v) => {
            qc.setQueryData(queryKeys.bridgeOut(accountKey), v)
            void qc.invalidateQueries({ queryKey: queryKeys.otherChains(accountKey) })
          },
        }),
        look(siblings, () => api.ethereumSiblingStatus(accountKey), {
          find: (v, l) => moved(v, l) && v,
          tells: (_, l) => l.before !== undefined,
          keep: (v) => {
            qc.setQueryData(queryKeys.ethereumSibling(accountKey), v)
            void qc.invalidateQueries({ queryKey: queryKeys.otherChains(accountKey) })
          },
        }),
      ])
      if (mine !== epoch) return
      if (signedIn.includes(false)) {
        // Nothing more can be read: what waits says what it knew, and the next sign-in to this account goes on.
        for (const [id, w] of waiters) if (w.l.accountKey === accountKey) waiters.delete(id) && w.none(w.lost)
        return end()
      }
      const rest = open(accountKey, clock.now())
      if (!rest.length) return end()
      const soon = rest.some((l) => !l.gone && clock.now() <= (l.lostAt === undefined ? Infinity : unsentFrom(l) + 2 * MINUTE))
      await Promise.race([clock.wait(soon ? LOOK_MS : SLOW_MS), new Promise<void>((r) => (wake = r))])
    }
  })()
}
/** What an earlier page, another tab or a session that ended left open in these accounts, the ones of who is signed in now, is looked for. */
export function goOnLooking(api: ApiClient, qc: QueryClient, accountKeys: readonly string[], clock?: Clock): void {
  lostSends.only(accountKeys)
  for (const k of accountKeys) if (!searches.has(k) && lostSends.get(k).length) lookForLost(api, qc, k, clock)
}

/**
 * Sends an approval once. It is written down here before it leaves. When its answer is lost it is looked for, and what is found is
 * the answer; or NotSent, once it is known that it never arrived. `to`: where a withdrawal goes, for an operator that does not
 * say which approval an operation came from. `waits` false: the lost answer is the answer, and the search goes on by itself.
 */
export async function sendKept<T>(d: {
  api: ApiClient
  qc: QueryClient
  what: Omit<LostSend, 'at' | 'lostAt' | 'gone' | 'goneAt'>
  send: () => Promise<T>
  to?: string
  onLost?: () => void
  waits?: false
  clock?: Clock
}): Promise<T> {
  const clock = d.clock ?? CLOCK
  const mine = epoch
  const l: LostSend = { ...d.what, at: clock.now() }
  sending.add(l.id)
  write((all) => [...all.filter((x) => x.id !== l.id && !(x.gone && x.accountKey === l.accountKey && x.kind === l.kind)), l])
  try {
    const answer = await d.send()
    sending.delete(l.id)
    lostSends.drop(l.id)
    return answer
  } catch (lost) {
    sending.delete(l.id)
    if (!answerLost(lost)) {
      lostSends.drop(l.id)
      throw lost
    }
    const lostAt = clock.now()
    // Signed out or locked meanwhile: the next sign-in looks for it.
    const here = mine === epoch
    const wait = here && d.waits !== false ? new Promise<T>((found, none) => waiters.set(l.id, { l: { ...l, lostAt }, to: d.to, found: found as (v: unknown) => void, none, lost })) : null
    change(l.id, { lostAt })
    if (here) {
      d.onLost?.()
      lookForLost(d.api, d.qc, l.accountKey, clock)
    }
    if (!wait) throw lost
    return wait
  }
}

/** What the page already has is enough; else what is on its way, for a moment. */
async function beforeOf<T>(cached: T | undefined, fresh: Promise<T>, clock: Clock): Promise<T | undefined> {
  let now = cached
  const read = fresh.then(
    (v) => void (now = v),
    () => undefined,
  )
  // One that is here by now wins over what the page had.
  await Promise.resolve()
  if (now === undefined) await Promise.race([read, clock.wait(BEFORE_MS)])
  return now
}
/**
 * The owner's last operation before an approval, asked for as the passkey prompt opens. The result waits for that reading only
 * when the page had none.
 */
export function historyBefore(api: ApiClient, qc: QueryClient, accountKey: string, clock: Clock = CLOCK): () => Promise<Pick<LostSend, 'after'>> {
  const fresh = (async () => api.ops(accountKey))()
  fresh.catch(() => undefined)
  return async () => {
    const v = await beforeOf(qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(accountKey)), fresh, clock)
    return v ? { after: lastOwn(v.ops) } : {}
  }
}
/** The same for the moves from Ethereum. What the page has counts also when the last reading failed. */
export function moveBefore(api: ApiClient, qc: QueryClient, accountKey: string, kind: MoveKind, clock: Clock = CLOCK): () => Promise<Pick<LostSend, 'before'>> {
  const fresh = (async (): Promise<BridgeOutView | EthereumSiblingView> => (kind === 'sibling' ? api.ethereumSiblingStatus(accountKey) : api.bridgeOutStatus(accountKey)))()
  fresh.catch(() => undefined)
  return async () => {
    const v = await beforeOf(qc.getQueryData<BridgeOutView | EthereumSiblingView>(kind === 'sibling' ? queryKeys.ethereumSibling(accountKey) : queryKeys.bridgeOut(accountKey)), fresh, clock)
    if (!v) return {}
    return { before: kind === 'sibling' ? whichSibling(v as EthereumSiblingView) : which(kind === 'bridge' ? (v as BridgeOutView).route : (v as BridgeOutView).convert) }
  }
}

// ---- on screen -------------------------------------------------------------------------------------------------------

const NONE: readonly LostSend[] = []
export function useLostSends(accountKey: string | undefined): readonly LostSend[] {
  const read = () => (accountKey ? lostSends.get(accountKey) : NONE)
  return useSyncExternalStore(lostSends.subscribe, read, () => NONE)
}

/** `readAt`: when the account was last read, as a search that ended with the session goes on with the next one, from this tab or another. */
export function useLostSearch(accountKeys: readonly string[] | null, readAt: number): void {
  const api = useApi()
  const qc = useQueryClient()
  const keys = accountKeys?.join(' ') ?? ''
  const count = useSyncExternalStore(lostSends.subscribe, () => (keys ? keys.split(' ').reduce((n, k) => n + lostSends.get(k).length, 0) : 0), () => 0)
  useEffect(() => {
    if (keys) goOnLooking(api, qc, keys.split(' '))
  }, [api, qc, keys, count, readAt])
}

/** The ones that this screen is about, by their approval, or by the operation that failed. While it is there, Home does not say them. */
export function useSaidHere(ids: readonly (string | null | undefined)[]): void {
  const key = ids.filter(Boolean).join(' ')
  useLayoutEffect(() => {
    if (!key) return
    const mine = key.split(' ')
    onScreen = [...onScreen, ...mine]
    tell()
    return () => {
      // One of each: another screen may say it as well.
      const left = [...onScreen]
      for (const id of mine) left.splice(left.indexOf(id), 1)
      onScreen = left
      tell()
    }
  }, [key])
}
const NONE_SAID: readonly string[] = []
export const useSaid = (): readonly string[] => useSyncExternalStore(lostSends.subscribe, () => onScreen, () => NONE_SAID)
/** `open` false: its screen is closed, and says nothing. */
export function useLostHere(accountKey: string | undefined, id: string | null, open = true): LostSend | undefined {
  const l = useLostSends(accountKey).find((x) => x.id === id)
  useSaidHere([open ? l?.id : null])
  return l
}
/** A move from Ethereum whose answer was lost, in this page or another: what its own notice says of it. `busy`: that notice is sending one, and says so. */
export function useLostMove(accountKey: string, kind: MoveKind, busy: boolean): { checking: boolean; said: string | null; clear: () => void } {
  const l = useLostSends(accountKey).find((x) => x.kind === kind)
  return { checking: busy ? !!l && !l.gone : lostSends.checking(accountKey, kind), said: l?.gone ? lostLine(l) : null, clear: () => lostSends.dropGone(accountKey, kind) }
}
/**
 * Whether Home says it: what an account has open, or ended without, that no screen is saying. A move from Ethereum has a notice of its
 * own. One that ended goes after a day, as the account it speaks of is the one of then.
 */
export const onHome = (l: LostSend, said: readonly string[], now: number = Date.now()): boolean =>
  l.lostAt !== undefined && !isMove(l.kind) && !said.includes(l.id) && !(l.gone && now - (l.goneAt ?? l.at) >= DAY_MS)
export function useLostLines(accountKeys: readonly (string | undefined)[]): readonly LostSend[] {
  const [a, b] = [useLostSends(accountKeys[0]), useLostSends(accountKeys[1])]
  const said = useSaid()
  return [...a, ...b].filter((l) => onHome(l, said))
}
