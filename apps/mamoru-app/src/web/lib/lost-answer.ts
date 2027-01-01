import { readApproval, type ApprovalAnswer, type OpView } from '@mamoru/domain'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useReducer, useSyncExternalStore } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { onForeignLockChange } from './lock.ts'
import { usd } from './money.ts'
import { clockTime } from './time.ts'

// otto/mamoru#680: one approval, from the tap to what came of it. When its answer is lost (api/client.ts `send`, or the Worker's
// SEND_UNKNOWN), the operator is asked by the approval's own id: it was sent, it is being worked on, or it never was and never will be.
// Until one of them is known nothing says that it was not sent, and nothing of its kind is approved again. This browser keeps it from
// before the passkey is asked for, so a page that is lost on the way, a reload and a second tab know it too.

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
  /** When the passkey was asked for, and then when it was sent, by this device's clock. */
  at: number
  /**
   * `asked`: the passkey prompt is open and nothing left. `sent`: its answer is waited for. `lost`: it will not come, so the operator is
   * asked. `never`: it said that it was not sent. `unchecked`: it could not say.
   */
  state: 'asked' | 'sent' | 'lost' | 'never' | 'unchecked'
  overAt?: number
}
const STATES: readonly unknown[] = ['asked', 'sent', 'lost', 'never', 'unchecked'] satisfies LostSend['state'][]
/** Nobody looks any more: what is left is the line that says what came of looking. */
export const isOver = (l: Pick<LostSend, 'state'>): boolean => l.state === 'never' || l.state === 'unchecked'

const WHAT: Record<LostSend['kind'], string> = {
  transfer: 'your withdrawal',
  activate: 'that it started',
  exit: 'that it stopped',
  renew: 'your renewal',
  strategy: 'your new strategy',
  sale: 'your sale on Monad',
  return: 'your move from Monad',
  bridge: 'your last approval',
  convert: 'your last approval',
  sibling: 'your last approval',
}
const NEVER: Record<OpKind, string> = {
  transfer: 'Your withdrawal was not sent.',
  activate: 'Mamoru did not get your approval to start.',
  exit: 'Mamoru did not get your approval to stop.',
  renew: 'Your renewal was not sent.',
  strategy: 'Your new strategy was not sent.',
  sale: 'Your sale on Monad was not sent.',
  return: 'Your move from Monad was not sent.',
}
export const lostCopy = {
  busy: 'Checking',
  checking: (kind: LostSend['kind']) => `Mamoru is checking ${WHAT[kind]}.`,
  never: (kind: LostSend['kind'], amount?: string) => (isMove(kind) ? 'It was not sent.' : kind === 'transfer' && amount ? `Your withdrawal of ${usd(amount)} USDC was not sent.` : NEVER[kind]),
  unchecked: (kind: LostSend['kind']) => `Mamoru could not check ${WHAT[kind]}. Look at ${isMove(kind) ? 'your account' : 'History'} before you approve it again.`,
  elsewhere: 'Finish it in the other tab.',
  close: 'Close',
  /** How much and since when, beside the line. */
  meta: (l: Pick<LostSend, 'at' | 'amountUsdc'>): string => [l.amountUsdc ? `${usd(l.amountUsdc)} USDC` : null, clockTime(new Date(l.at).toISOString())].filter(Boolean).join(' · '),
}
export const isMove = (kind: LostSend['kind']): kind is MoveKind => MOVES.includes(kind)
/** What is said of it. "Not sent" is only ever the operator's word. */
export const lostLine = (l: Pick<LostSend, 'kind' | 'state' | 'amountUsdc'>): string =>
  l.state === 'asked' ? lostCopy.elsewhere : l.state === 'never' ? lostCopy.never(l.kind, l.amountUsdc) : l.state === 'unchecked' ? lostCopy.unchecked(l.kind) : lostCopy.checking(l.kind)

/** Nobody knows yet what came of it. */
export const answerLost = (e: unknown): boolean => e instanceof ApiRequestError && e.code === 'SEND_UNKNOWN'
/** The operator was asked, and there is nothing to wait for; the message says what is known. */
export class SearchOver extends Error {}

const MINUTE = 60_000
/** The browser stops waiting for an answer after this (REQUEST_LIMIT_MS): whoever sent it has it by now, or lost it. */
const SENT_MS = 3 * MINUTE
/** A prompt is open for a minute. */
const ASKED_MS = 2 * MINUTE
/** A browser that cannot say whether the page that sent it is still there. */
const NO_LOCKS_MS = 5_000
const DAY_MS = 24 * 60 * MINUTE
const KEEP_MS = 7 * DAY_MS

/** The send order of an owner operation ("own-12-transfer" is 12); null for an engine row or a deposit. */
export function ownSeq(opId: string): number | null {
  const m = /^own-(\d+)-/.exec(opId)
  return m ? Number(m[1]) : null
}
/** The ids begin with the time of their prepare (apps/mamoru-operator/src/approvals.ts), so their order is that of the approvals. */
const later = (a: string | undefined, b: string): boolean => a?.length === 44 && b.length === 44 && a > b
/** It is in the history after all, or the owner did it again since, from here or from another device: what was said of it is over. */
export const overtaken = (ops: readonly OpView[], l: LostSend): boolean =>
  isOver(l) && !isMove(l.kind) && ops.some((o) => ownSeq(o.opId) !== null && (o.prepareId === l.id || (o.kind === ROW[l.kind as OpKind] && (l.kind === 'strategy') === !!o.strategyMove && o.state !== 'failed' && later(o.prepareId, l.id))))

// ---- what is kept ----------------------------------------------------------------------------------------------------

/** One key for each approval: two tabs that write at once never write over each other. */
const KEY = 'mamoru:lost:'
/** What storage refused (private browsing, no room): this page alone knows it. */
const pageOnly = new Map<string, string>()

function parse(key: string, raw: string): LostSend | null {
  try {
    const l = JSON.parse(raw) as LostSend
    const text = (x: unknown) => typeof x === 'string' && x !== ''
    const ok =
      KEY + l.id === key && text(l.accountKey) && Number.isFinite(l.at) && (l.overAt === undefined || Number.isFinite(l.overAt)) && STATES.includes(l.state) &&
      (isMove(l.kind) || Object.hasOwn(ROW, l.kind)) && (l.amountUsdc === undefined || /^\d{1,40}$/.test(l.amountUsdc))
    return ok ? l : null
  } catch {
    return null
  }
}
function rows(): [string, string][] {
  const all = new Map<string, string>()
  try {
    for (let i = 0; typeof localStorage !== 'undefined' && i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k?.startsWith(KEY)) all.set(k, localStorage.getItem(k) ?? '')
    }
  } catch {
    // Storage blocked: what this page knows.
  }
  for (const [k, v] of pageOnly) all.set(k, v)
  return [...all].sort(([a], [b]) => (a < b ? -1 : 1))
}
type Snapshot = { raw: string; until: number; all: readonly LostSend[]; by: Map<string, readonly LostSend[]> }
let snap: Snapshot = { raw: '[]', until: Infinity, all: [], by: new Map() }
/** What is kept now: read each time, as another tab writes too, and each goes after seven days. */
function kept(): Snapshot {
  const now = Date.now()
  const found = rows()
  const raw = JSON.stringify([found, [...here]])
  if (raw !== snap.raw || now >= snap.until) {
    const all = found.map(([k, v]) => parse(k, v)).filter((l): l is LostSend => !!l && now - l.at < KEEP_MS).sort((a, b) => a.at - b.at)
    snap = { raw, until: Math.min(...all.map((l) => l.at + KEEP_MS)), all, by: new Map() }
  }
  return snap
}
function put(l: LostSend): void {
  const raw = JSON.stringify(l)
  try {
    if (typeof localStorage === 'undefined') throw new Error('no storage')
    localStorage.setItem(KEY + l.id, raw)
    pageOnly.delete(KEY + l.id)
  } catch {
    pageOnly.set(KEY + l.id, raw)
  }
  tell()
}
function forgetKey(key: string): void {
  pageOnly.delete(key)
  try {
    localStorage.removeItem(key)
  } catch {
    // Storage blocked: it was not there.
  }
}
function remove(gone: (l: LostSend) => boolean): void {
  const out = kept().all.filter(gone)
  for (const l of out) forgetKey(KEY + l.id)
  if (out.length) tell()
}
const byId = (id: string): LostSend | undefined => kept().all.find((l) => l.id === id)
const change = (id: string, patch: Partial<LostSend>): void => {
  const l = byId(id)
  if (l) put({ ...l, ...patch })
}

/** Those that this page is approving or sending, with their answer still to come: their own screen has them. */
const here = new Set<string>()
const listeners = new Set<() => void>()
const tell = (): void => listeners.forEach((l) => l())
const heard = (e: StorageEvent): void => {
  if (e.key === null || e.key.startsWith(KEY)) {
    tell()
    askNow()
  }
}

/** What stays of an account that is closed on this device: what may still be on its way, without how much it was. */
const closed = (drop: (l: LostSend) => boolean): void => {
  for (const l of kept().all.filter((x) => drop(x) && !isOver(x) && x.state !== 'asked' && x.amountUsdc)) put({ ...l, amountUsdc: undefined })
  remove((l) => drop(l) && (isOver(l) || l.state === 'asked'))
}

export const lostSends = {
  /** By account, those that no screen of this page is sending. */
  get(accountKey: string): readonly LostSend[] {
    const s = kept()
    let mine = s.by.get(accountKey)
    if (!mine) s.by.set(accountKey, (mine = s.all.filter((l) => l.accountKey === accountKey && !here.has(l.id))))
    return mine
  },
  /** The one of this kind that is being approved, sent or looked for, here or in another tab: nothing of it is approved meanwhile. */
  open: (accountKey: string, kind: LostSend['kind']): LostSend | undefined => kept().all.find((l) => l.accountKey === accountKey && l.kind === kind && !isOver(l)),
  /** Whether one of this kind left, and nobody knows yet what came of it. */
  checking: (accountKey: string, kind: LostSend['kind']): boolean => kept().all.some((l) => l.accountKey === accountKey && l.kind === kind && (l.state === 'sent' || l.state === 'lost')),
  drop: (id: string): void => remove((l) => l.id === id),
  /** Another approval of this kind is asked for: what was said of the last one goes. */
  dropOver: (accountKey: string, kind: LostSend['kind']): void => remove((l) => l.accountKey === accountKey && l.kind === kind && isOver(l)),
  /** Signed out or locked: nobody is asked any more. */
  forget(): void {
    stop()
    closed(() => true)
  },
  subscribe(l: () => void): () => void {
    if (!listeners.size && typeof window !== 'undefined') {
      window.addEventListener('storage', heard)
      window.addEventListener('online', askNow)
    }
    listeners.add(l)
    return () => {
      listeners.delete(l)
      if (!listeners.size && typeof window !== 'undefined') {
        window.removeEventListener('storage', heard)
        window.removeEventListener('online', askNow)
      }
    }
  },
}

// ---- one tab at a time -----------------------------------------------------------------------------------------------

const lockOf = (l: Pick<LostSend, 'accountKey' | 'kind'>): string => `mamoru:send:${l.accountKey}:${l.kind}`
const webLocks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { locks?: LockManager }).locks)

/** Takes the lock of this account and kind, which goes with the page if it is lost. `held` false: another tab has it. */
function hold(name: string): { held: Promise<boolean>; free: () => void } {
  const locks = webLocks()
  if (!locks) return { held: Promise.resolve(true), free: () => undefined }
  let free = (): void => undefined
  const until = new Promise<void>((r) => (free = r))
  const held = new Promise<boolean>((say) => {
    // One that cannot be asked for is as in a browser without them: what is kept says it.
    locks.request(name, { ifAvailable: true }, (lock) => (say(!!lock), lock ? until : undefined)).catch(() => say(true))
  })
  return { held, free }
}
/** Whether the page that has this one is gone, or has been waiting for longer than it can. */
async function left(l: LostSend, now: number): Promise<boolean> {
  const age = now - l.at
  if (age >= (l.state === 'asked' ? ASKED_MS : SENT_MS)) return true
  // It takes its lock a moment after it is written down.
  if (age < 1_000) return false
  const locks = await webLocks()?.query().catch(() => undefined)
  return locks ? !locks.held?.some((x) => x.name === lockOf(l)) : l.state !== 'asked' && age >= NO_LOCKS_MS
}

// ---- asking ----------------------------------------------------------------------------------------------------------

type Clock = { now: () => number; wait: (ms: number) => Promise<void> }
const CLOCK: Clock = { now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)) }
const signedOut = (e: unknown): boolean => e instanceof ApiRequestError && e.status === 401
/** Mamoru is down or busy, or there is no connection: nothing was said. Anything else is an answer, if one that does not say it. */
const away = (e: unknown): boolean => (e instanceof ApiRequestError ? (e.status >= 500 || e.status === 429) && e.code !== 'APPROVAL_NOT_CHECKED' : !(e instanceof SyntaxError))

// A sign-out, a lock or another account ends every search.
let epoch = 0
let watching: (() => void) | undefined
/** Locked, unlocked or signed out in another tab: here it ends too. */
const begin = (): number => ((watching ??= onForeignLockChange(stop)), epoch)
const asking = new Set<string>()
const sleeping = new Set<() => void>()
/** The locks of this page: nobody who signs in after it waits for what it was doing. */
const holding = new Set<() => void>()
/** What waits for its next turn asks now: someone wants to know, or the connection is back. */
export const askNow = (): void => {
  for (const wake of [...sleeping]) wake()
}
async function pause(ms: number, clock: Clock): Promise<void> {
  let wake = (): void => undefined
  const woken = new Promise<void>((r) => sleeping.add((wake = r)))
  await Promise.race([clock.wait(ms), woken])
  sleeping.delete(wake)
}
function stop(): void {
  epoch++
  for (const free of holding) free()
  asking.clear()
  askNow()
}

/** What the operator says that it became is put where the app reads it. Null: that could not be read yet, or the session ended meanwhile. */
async function shown(api: ApiClient, qc: QueryClient, l: LostSend, said: Extract<ApprovalAnswer, { state: 'sent' }>): Promise<unknown> {
  const k = l.accountKey
  const mine = epoch
  const again = (...keys: (readonly string[])[]) => keys.forEach((queryKey) => void qc.invalidateQueries({ queryKey }))
  if ('op' in said) {
    const queryKey = queryKeys.ops(k)
    const had = await qc.ensureQueryData({ queryKey, queryFn: () => api.ops(k) }).catch(() => null)
    if (!had || mine !== epoch) return null
    qc.setQueryData<{ ops: OpView[] }>(queryKey, (v = had) => ({ ...v, ops: [...v.ops.filter((o) => o.opId !== said.op.opId), said.op] }))
    again(queryKeys.ops(k), queryKeys.funding(k), ...(l.kind === 'strategy' ? [queryKeys.strategy(k)] : []))
    return said.op
  }
  // A move says only its state: what its notice shows is read again, and until then it is looked for.
  const sibling = l.kind === 'sibling'
  const view = await (sibling ? api.ethereumSiblingStatus(k) : api.bridgeOutStatus(k)).catch(() => null)
  if (view && mine === epoch) {
    qc.setQueryData(sibling ? queryKeys.ethereumSibling(k) : queryKeys.bridgeOut(k), view)
    again(queryKeys.otherChains(k))
  }
  return view
}

type Came = { found: unknown } | { over: 'never' | 'unchecked' }
/**
 * Asks what came of an approval until that is known: at once, then after 1, 2 and 4 s, and up to every 30 s while nobody answers, however long.
 * An answer that does not say it (an operator from before the question) ends it once whoever sent it has stopped waiting, so that
 * the history had the time to show it. Null: the session ended, and the next sign-in goes on.
 */
async function ask(api: ApiClient, qc: QueryClient, l: LostSend, clock: Clock): Promise<Came | null> {
  const mine = epoch
  for (let n = 0; ; n++) {
    // Another tab knew it first.
    const now = byId(l.id)
    if (now && isOver(now)) return { over: now.state as 'never' | 'unchecked' }
    let said: ApprovalAnswer | null = null
    let reached = true
    try {
      said = readApproval(await api.approval(l.accountKey, l.id), l.id)
    } catch (e) {
      if (signedOut(e)) return null
      reached = !away(e)
    }
    if (mine !== epoch) return null
    if (said?.state === 'sent') {
      const found = await shown(api, qc, l, said)
      if (mine !== epoch) return null
      if (found) {
        // First what was read, and then the line goes: what waits for it is never free in between.
        lostSends.drop(l.id)
        return { found }
      }
    }
    const over = said?.state === 'never' ? 'never' : !said && reached && clock.now() - l.at >= SENT_MS ? 'unchecked' : null
    if (over) {
      change(l.id, { state: over, overAt: clock.now() })
      return { over }
    }
    await pause(Math.min(1_000 * 2 ** n, reached ? 4_000 : 30_000), clock)
    if (mine !== epoch) return null
  }
}

/** One that another page left: once that page is gone it is asked about here, or dropped if nothing had left it. */
async function takeOver(api: ApiClient, qc: QueryClient, id: string, accountKey: string, clock: Clock): Promise<void> {
  const mine = begin()
  while (mine === epoch) {
    const l = byId(id)
    // Its page had the answer: what this one shows is from before it.
    if (!l) return [queryKeys.ops, queryKeys.funding, queryKeys.bridgeOut, queryKeys.ethereumSibling].forEach((key) => void qc.invalidateQueries({ queryKey: key(accountKey) }))
    if (isOver(l)) return
    const gone = await left(l, clock.now())
    if (mine !== epoch) return
    if (gone && byId(id)?.state === l.state) {
      if (l.state === 'asked') return lostSends.drop(id)
      if (l.state === 'sent') change(id, { state: 'lost' })
      return void (await ask(api, qc, l, clock))
    }
    await pause(2_000, clock)
  }
}
/** What an earlier page, another tab or a session that ended left open in these accounts, the ones of who is signed in now. */
export function goOnLooking(api: ApiClient, qc: QueryClient, accountKeys: readonly string[], clock: Clock = CLOCK): void {
  for (const [key] of rows()) if (!kept().all.some((l) => KEY + l.id === key)) forgetKey(key)
  // What is left of another account waits for its own next sign-in, and nobody sees it here.
  closed((l) => !accountKeys.includes(l.accountKey))
  for (const l of accountKeys.flatMap((k) => lostSends.get(k))) {
    if (isOver(l) || asking.has(l.id)) continue
    const mine = epoch
    asking.add(l.id)
    void takeOver(api, qc, l.id, l.accountKey, clock).finally(() => mine === epoch && asking.delete(l.id))
  }
}

/**
 * One approval: `sign` asks for the passkey at once, inside the tap, and what it signed is sent once. When its answer is lost it is asked for,
 * and what it became is the answer; or SearchOver, once it is known that it never was sent, or that nobody can say.
 *
 * Another tab may be at the same thing: what is kept says so before the prompt opens. The lock settles two taps at the same moment. It is not waited
 * for before the prompt, which has to open inside the tap: the tab that does not get it closes its prompt, and sends nothing.
 */
export async function approveOnce<S, T>(d: {
  api: ApiClient
  qc: QueryClient
  what: Pick<LostSend, 'id' | 'accountKey' | 'kind' | 'amountUsdc'>
  sign: (signal: AbortSignal) => Promise<S>
  send: (signed: S) => Promise<T>
  /** Closes the prompt; nothing is sent after it. */
  signal?: AbortSignal
  onSend?: () => void
  onLost?: () => void
  clock?: Clock
}): Promise<T> {
  const clock = d.clock ?? CLOCK
  const { id, accountKey, kind } = d.what
  const other = lostSends.open(accountKey, kind)
  if (other) throw new Error(lostLine(other))
  const mine = begin()
  const prompt = new AbortController()
  const close = (): void => prompt.abort()
  d.signal?.addEventListener('abort', close)
  const lock = hold(lockOf(d.what))
  holding.add(lock.free)
  void lock.held.then((ok) => ok || prompt.abort())
  lostSends.dropOver(accountKey, kind)
  here.add(id)
  put({ ...d.what, at: clock.now(), state: 'asked' })
  let keep = false
  try {
    const signed = await d.sign(prompt.signal)
    if (!(await lock.held) || d.signal?.aborted || mine !== epoch) throw new DOMException('The approval was closed.', 'AbortError')
    d.onSend?.()
    const l: LostSend = { ...d.what, at: clock.now(), state: 'sent' }
    put(l)
    try {
      return await d.send(signed)
    } catch (lost) {
      if (!answerLost(lost)) throw lost
      // From here on it stays until it is known. Signed out or locked meanwhile: the next sign-in asks.
      keep = true
      here.delete(id)
      if (mine === epoch) asking.add(id)
      change(id, { state: 'lost' })
      if (mine !== epoch) throw lost
      d.onLost?.()
      const came = await ask(d.api, d.qc, l, clock)
      if (mine === epoch) asking.delete(id)
      if (!came) throw lost
      if ('over' in came) throw new SearchOver(lostLine({ ...l, state: came.over }))
      return came.found as T
    }
  } catch (e) {
    if (!keep && !d.signal?.aborted && !(await lock.held)) throw new Error(lostCopy.elsewhere)
    throw e
  } finally {
    d.signal?.removeEventListener('abort', close)
    here.delete(id)
    if (!keep) lostSends.drop(id)
    tell()
    holding.delete(lock.free)
    lock.free()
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

/** Said by a screen that is open, so Home does not say it too. */
let onScreen: readonly string[] = []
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
      const rest = [...onScreen]
      for (const id of mine) rest.splice(rest.indexOf(id), 1)
      onScreen = rest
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
  const l = useLostSends(accountKey).find((x) => x.kind === kind && x.state !== 'asked')
  return { checking: busy ? !!l && !isOver(l) : lostSends.checking(accountKey, kind), said: l && isOver(l) ? lostLine(l) : null, clear: () => lostSends.dropOver(accountKey, kind) }
}
/** One that is over goes after a day, as the account it speaks of is the one of then. */
const lineUntil = (l: LostSend): number => (isOver(l) ? (l.overAt ?? l.at) + DAY_MS : Infinity)
/** Whether Home says it: what an account has open, or ended without, that no screen is saying. A move from Ethereum has a notice of its own. */
export const onHome = (l: LostSend, said: readonly string[], now: number = Date.now()): boolean =>
  (l.state === 'lost' || isOver(l)) && !isMove(l.kind) && !said.includes(l.id) && now < lineUntil(l)
export function useLostLines(accountKeys: readonly (string | undefined)[]): readonly LostSend[] {
  const [a, b] = [useLostSends(accountKeys[0]), useLostSends(accountKeys[1])]
  const said = useSaid()
  const lines = [...a, ...b].filter((l) => onHome(l, said))
  const [, again] = useReducer((n: number) => n + 1, 0)
  const until = Math.min(...lines.map(lineUntil))
  useEffect(() => {
    if (!Number.isFinite(until)) return
    const t = setTimeout(again, Math.max(0, until - Date.now()))
    return () => clearTimeout(t)
  }, [until])
  return lines
}
