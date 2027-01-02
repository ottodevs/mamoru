import { isOpView, readApproval, type ApprovalAnswer, type ApprovedMove, type OpView, type SessionView } from '@mamoru/domain'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useReducer, useState, useSyncExternalStore } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { fromKept, withoutWhose } from './kept.ts'
import { onForeignLockChange } from './lock.ts'
import { usd } from './money.ts'
import { opLine, ownSeq } from './ops.ts'
import { clockTime } from './time.ts'

// otto/mamoru#680: one approval, from the tap to what came of it. Once its signature left, its own operation is an answer, and anything
// else (a refusal too) is not: the operator is asked by the approval's own id, and says that it was sent, that it is being worked on, or
// that it never was and never will be. Until then nothing says that it was not sent, and nothing of its kind is approved again. This
// browser keeps it from before the passkey is asked for, so a page that is lost on the way, a reload and a second tab know it too.

/** What was approved, and what it is in the account's history. */
export const ROW = { activate: 'activate', transfer: 'transfer', exit: 'exit', renew: 'renew', strategy: 'renew', sale: 'reduce', return: 'exit' } as const satisfies Record<string, OpView['kind']>
type OpKind = keyof typeof ROW
/** Those of Ethereum, which have no row in the history: their own status says it. */
const MOVE = { bridge: 'bridge-out', convert: 'eth-convert', sibling: 'ethereum-sibling' } as const satisfies Record<string, ApprovedMove['kind']>
export type MoveKind = keyof typeof MOVE

export type LostSend = {
  /** The approval (OwnerTxToSign.prepareId). */
  id: string
  accountKey: string
  kind: OpKind | MoveKind
  amountUsdc?: string
  /** When the passkey was asked for, and then when it was sent, by this device's clock. */
  at: number
  /**
   * `asked`: the passkey prompt is open and nothing left. `sent`: its answer is waited for. `lost`: it did not say what came of it, so the
   * operator is asked. `never`: it said that it was not sent. `unchecked`: it could not say.
   */
  state: 'asked' | 'sent' | 'lost' | 'never' | 'unchecked'
  overAt?: number
  /** When its line was first on the screen of this browser. */
  seenAt?: number
  /** Its seven days begin again here: it was found still on its way after nobody could say, or another line went before its own. */
  since?: number
  /** Why it was refused, in the words of the answer: told with "not sent", and never before that is known. */
  why?: string
  /** One that could not be checked, whose line was closed: it is said no more, and another one of its kind still asks about it first. */
  closed?: boolean
}
/**
 * otto/mamoru#682: one that was answered, with the operation that it is. Nobody looks for it any more. It stays for every tab of this browser, as
 * each has it in its own history only when it has read that again, which can take long or fail (lib/at-once.ts withSent).
 */
export type Answered = Pick<LostSend, 'id' | 'accountKey' | 'kind' | 'amountUsdc' | 'at'> & { state: 'answered'; op: OpView }
const STATES: readonly unknown[] = ['asked', 'sent', 'lost', 'never', 'unchecked'] satisfies LostSend['state'][]
/** Nobody waits for it any more: what is left is the line that says what came of looking. */
export const isOver = (l: Pick<LostSend, 'state'>): boolean => l.state === 'never' || l.state === 'unchecked'

const WHAT: Record<LostSend['kind'], string> = {
  transfer: 'your withdrawal',
  activate: 'that it started',
  exit: 'that it stopped',
  renew: 'your renewal',
  strategy: 'your new strategy',
  sale: 'your sale on Monad',
  return: 'your move from Monad',
  bridge: 'your move from Ethereum',
  convert: 'your ETH conversion',
  sibling: 'your approval on Ethereum',
}
const NEVER: Record<LostSend['kind'], string> = {
  transfer: 'Your withdrawal was not sent.',
  activate: 'Mamoru did not get your approval to start.',
  exit: 'Mamoru did not get your approval to stop.',
  renew: 'Your renewal was not sent.',
  strategy: 'Your new strategy was not sent.',
  sale: 'Your sale on Monad was not sent.',
  return: 'Your move from Monad was not sent.',
  bridge: 'Your move from Ethereum was not sent.',
  convert: 'Your ETH conversion was not sent.',
  sibling: 'Your approval on Ethereum was not sent.',
}
/** Told in place of preparing another one, so it says which one it means. */
const SENT: Record<LostSend['kind'], string> = {
  transfer: 'Your earlier withdrawal was sent.',
  activate: 'Mamoru got your earlier approval to start.',
  exit: 'Mamoru got your earlier approval to stop.',
  renew: 'Your earlier renewal was sent.',
  strategy: 'Your earlier change of strategy was sent.',
  sale: 'Your earlier sale on Monad was sent.',
  return: 'Your earlier move from Monad was sent.',
  bridge: 'Your earlier move from Ethereum was sent.',
  convert: 'Your earlier ETH conversion was sent.',
  sibling: 'Your earlier approval on Ethereum was sent.',
}
export const lostCopy = {
  busy: 'Checking',
  checking: (kind: LostSend['kind']) => `Mamoru is checking ${WHAT[kind]}.`,
  /** Under a title, when that takes long. */
  still: (kind: LostSend['kind']) => `Still checking ${WHAT[kind]}.`,
  /** The same of what goes from Ethereum, as long as it has not taken long. */
  move: (kind: MoveKind) => `Checking ${WHAT[kind]}.`,
  never: (kind: LostSend['kind'], amount?: string) => (kind === 'transfer' && amount ? `Your withdrawal of ${usd(amount)} USDC was not sent.` : NEVER[kind]),
  unchecked: (kind: LostSend['kind']) => `Mamoru could not check ${WHAT[kind]}. Look at ${isMove(kind) ? 'your account' : 'History'} before you approve it again.`,
  /** The move that was asked about, when its notice already shows a newer one. */
  failed: { bridge: 'Your move from Ethereum did not go through.', convert: 'Your ETH conversion did not go through.', sibling: 'Your approval on Ethereum did not go through.' },
  sent: (kind: LostSend['kind'], amount?: string) => (kind === 'transfer' && amount ? `Your earlier withdrawal of ${usd(amount)} USDC was sent.` : SENT[kind]),
  elsewhere: 'Finish it in the other tab.',
  /** Its prompt was closed by the page, before anything left. */
  closed: 'That approval was closed. Approve it again.',
  close: 'Close',
  /** How much and since when, beside the line. */
  meta: (l: Pick<LostSend, 'at' | 'amountUsdc'>): string => [l.amountUsdc ? `${usd(l.amountUsdc)} USDC` : null, clockTime(new Date(l.at).toISOString())].filter(Boolean).join(' · '),
}
export const isMove = (kind: string): kind is MoveKind => Object.hasOwn(MOVE, kind)
/** otto/mamoru#682: those that the account's history has from the moment they leave. The others have a screen of their own that follows them. */
export const inHistory = (kind: LostSend['kind']): kind is 'activate' | 'transfer' | 'exit' | 'renew' => kind === 'activate' || kind === 'transfer' || kind === 'exit' || kind === 'renew'
const sentence = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.')
/** What is said of one that left. "Not sent" is only ever the operator's word. */
export const lostLine = (l: Pick<LostSend, 'kind' | 'state' | 'amountUsdc' | 'why'>): string =>
  l.state === 'never' ? lostCopy.never(l.kind, l.amountUsdc) + (l.why ? ` ${sentence(l.why)}` : '') : l.state === 'unchecked' ? lostCopy.unchecked(l.kind) : lostCopy.checking(l.kind)

/** The answers that have no word of their own about the approval. */
const SAYS_NOTHING: readonly unknown[] = [undefined, 'SEND_UNKNOWN', 'OPERATOR_ERROR', 'OPERATOR_UNAVAILABLE']
/**
 * This approval is spent, and there is nothing to wait for: what is said of it is what is kept. `refusal`: it never was sent, and why is the
 * screen's to say, which is still open. Nothing of it is kept.
 */
export class SearchOver extends Error {
  readonly refusal?: ApiRequestError
  constructor(line: string, refusal?: ApiRequestError) {
    super(refusal?.message ?? line)
    if (refusal) this.refusal = refusal
  }
}

const MINUTE = 60_000
/** The browser stops waiting for an answer after this (REQUEST_LIMIT_MS): whoever sent it has it by now, or lost it. */
const SENT_MS = 3 * MINUTE
/** A browser that cannot say whether the page that has it is still there. A prompt is open for a minute. */
const NO_LOCKS_MS = { asked: 2 * MINUTE, sent: 5_000 }
/** A refusal that is settled within this is told as one: nobody reads that it is being checked. */
const AT_ONCE_MS = 1_000
/** So many answers in a row that do not say it, and nobody waits any more. It is still asked about, more seldom. */
const UNREADABLE = 3
const LATER_MS = MINUTE
const HOUR_MS = 60 * MINUTE
const DAY_MS = 24 * HOUR_MS
const KEEP_MS = 7 * DAY_MS
/** Seven days from when it left, from its end once that is known, and from `since`; and never less than the day that its line has. */
const keptUntil = (l: Pick<LostSend, 'state' | 'at' | 'overAt' | 'seenAt' | 'since'>): number =>
  Math.max((isOver(l) ? (l.overAt ?? l.at) : l.at) + KEEP_MS, (l.since ?? 0) + KEEP_MS, isOver(l) ? (l.seenAt ?? 0) + DAY_MS : 0)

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

/** Null: nothing that this version knows, and it is left as it is. An amount or a time that cannot be is not worth the approval. */
function parse(key: string, raw: string, now: number): LostSend | null {
  try {
    const { amountUsdc, overAt, seenAt, since, why, ...l } = JSON.parse(raw) as LostSend
    if (KEY + l.id !== key || typeof l.accountKey !== 'string' || !l.accountKey || !STATES.includes(l.state) || !(isMove(l.kind) || Object.hasOwn(ROW, l.kind))) return null
    const was = (t: unknown): t is number => Number.isFinite(t) && (t as number) >= 0 && (t as number) <= now + MINUTE
    return { ...l, at: was(l.at) ? l.at : now - SENT_MS, ...(typeof amountUsdc === 'string' && /^\d{1,40}$/.test(amountUsdc) ? { amountUsdc } : {}), ...(typeof why === 'string' && why && why.length < 400 ? { why } : {}), ...(was(overAt) ? { overAt } : {}), ...(was(seenAt) ? { seenAt } : {}), ...(was(since) ? { since } : {}) }
  } catch {
    return null
  }
}
function parseAnswered(key: string, raw: string, now: number): Answered | null {
  try {
    const l = JSON.parse(raw) as Answered
    return l.state === 'answered' && KEY + l.id === key && typeof l.accountKey === 'string' && inHistory(l.kind) && isOpView(l.op) && l.op.kind === ROW[l.kind] && Number.isFinite(l.at) && l.at <= now + MINUTE && now - l.at < DAY_MS ? l : null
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
type Snapshot = { raw: string; until: number; all: readonly LostSend[]; answered: readonly Answered[]; by: Map<string, readonly LostSend[]>; way: Map<string, readonly (LostSend | Answered)[]> }
let snap: Snapshot = { raw: '[]', until: Infinity, all: [], answered: [], by: new Map(), way: new Map() }
/** What is kept now: read each time, as another tab writes too, and each goes after seven days (`keptUntil`), or one where it is answered. */
function kept(): Snapshot {
  const now = Date.now()
  const found = rows()
  const raw = JSON.stringify([found, [...here]])
  if (raw !== snap.raw || now >= snap.until) {
    const all = found.map(([k, v]) => parse(k, v, now)).filter((l): l is LostSend => !!l && now < keptUntil(l)).sort((a, b) => a.at - b.at)
    const answered = found.map(([k, v]) => parseAnswered(k, v, now)).filter((l) => l !== null)
    snap = { raw, until: Math.min(...all.map(keptUntil), ...answered.map((l) => l.at + DAY_MS)), all, answered, by: new Map(), way: new Map() }
  }
  return snap
}
function put(l: LostSend | Answered): void {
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
/** It is known what it became: its operation takes its place, in one step, or it goes where a screen of its own follows it. No whole address stays. */
function answered(l: LostSend, op: unknown): void {
  if (!inHistory(l.kind) || !isOpView(op) || op.kind !== ROW[l.kind]) return lostSends.drop(l.id)
  const { id, accountKey, kind, amountUsdc, at } = l
  put({ id, accountKey, kind, ...(amountUsdc ? { amountUsdc } : {}), at, state: 'answered', op: JSON.parse(JSON.stringify(op, withoutWhose)) as OpView })
}
const change = (id: string, patch: Partial<LostSend>): void => {
  const l = byId(id)
  if (l) put({ ...l, ...patch })
}

/** Those that this page is approving or sending, with their answer still to come: their own screen has them. */
const here = new Set<string>()
const listeners = new Set<() => void>()
const tell = (): void => listeners.forEach((l) => l())
/** The same account and the same thing: one at a time. */
const alike = (a: Pick<LostSend, 'accountKey' | 'kind'>) => (b: LostSend): boolean => a.accountKey === b.accountKey && a.kind === b.kind
const heard = (e: StorageEvent): void => {
  if (e.key === null || e.key.startsWith(KEY)) {
    tell()
    askNow()
  }
}

export const lostSends = {
  /** By account, those that no screen of this page is sending. */
  get(accountKey: string): readonly LostSend[] {
    const s = kept()
    let mine = s.by.get(accountKey)
    if (!mine) s.by.set(accountKey, (mine = s.all.filter((l) => l.accountKey === accountKey && !here.has(l.id))))
    return mine
  },
  /** By account, those that left: the ones that nobody knows yet what came of, also those that a screen of this page is sending, and the answered. */
  onTheWay(accountKey: string): readonly (LostSend | Answered)[] {
    const s = kept()
    let mine = s.way.get(accountKey)
    if (!mine) s.way.set(accountKey, (mine = [...s.all.filter((l) => l.state === 'sent' || l.state === 'lost'), ...s.answered].filter((l) => l.accountKey === accountKey)))
    return mine
  },
  /** The one of this kind that left, from here or from another tab, while nobody knows what came of it: nothing of it is approved meanwhile. */
  open: (accountKey: string, kind: LostSend['kind']): LostSend | undefined => kept().all.filter(alike({ accountKey, kind })).find((l) => l.state === 'sent' || l.state === 'lost'),
  checking: (accountKey: string, kind: LostSend['kind']): boolean => !!lostSends.open(accountKey, kind),
  drop: (id: string): void => remove((l) => l.id === id),
  /** Its line was read. What nobody could say is still not known. */
  close: (id: string): void => (byId(id)?.state === 'unchecked' ? change(id, { closed: true }) : lostSends.drop(id)),
  /** Its line is on the screen: its day begins, once, for every tab. The ones that wait behind it have their seven days from then, as it holds them back. */
  seen(id: string, behind: readonly string[] = []): void {
    const unread = (l: LostSend | undefined): l is LostSend => !!l && isOver(l) && l.seenAt === undefined
    if (unread(byId(id))) change(id, { seenAt: Date.now() })
    const from = byId(id)?.seenAt ?? 0
    for (const l of behind.map(byId)) if (unread(l) && Math.max(l.overAt ?? 0, l.since ?? 0) < from) change(l.id, { since: from })
  },
  /** Another approval of this kind is asked for: that the last one was not sent goes. What nobody could say stays until another one is approved. */
  dropNever: (accountKey: string, kind: LostSend['kind']): void => remove((l) => l.state === 'never' && alike({ accountKey, kind })(l)),
  /** Signed out or locked: nobody is asked any more. What may still be on its way stays, without how much it was or what was said of it. */
  forget(): void {
    stop()
    remove((l) => isOver(l) || l.state === 'asked')
    for (const l of kept().answered) forgetKey(KEY + l.id)
    for (const l of kept().all) if (l.amountUsdc || l.why) put({ ...l, amountUsdc: undefined, why: undefined })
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

/** False: another tab has it. `none`: there are no locks here, and what is kept says it. */
type Held = 'lock' | 'none' | false
/** Takes the lock of this account and kind, which goes with the page if it is lost. */
function hold(name: string): { held: Promise<Held>; free: () => void } {
  const locks = webLocks()
  if (!locks) return { held: Promise.resolve('none'), free: () => undefined }
  let free = (): void => undefined
  const until = new Promise<void>((r) => (free = r))
  const held = new Promise<Held>((say) => {
    // One that cannot be asked for is as in a browser without them.
    locks.request(name, { ifAvailable: true }, (lock) => (say(!!lock && 'lock'), lock ? until : undefined)).catch(() => say('none'))
  })
  return { held, free }
}
/** Whether the page that has this one is gone, or has been waiting for an answer for longer than it can. */
async function left(l: LostSend, now: number): Promise<boolean> {
  const age = now - l.at
  // It takes its lock a moment after it is written down.
  if (age < 1_000) return false
  const locks = await webLocks()?.query().catch(() => undefined)
  if (!locks) return age >= (l.state === 'asked' ? NO_LOCKS_MS.asked : NO_LOCKS_MS.sent)
  return !locks.held?.some((x) => x.name === lockOf(l)) || (l.state !== 'asked' && age >= SENT_MS)
}

/** An approval of this page. `shut` closes its prompt, and nothing is sent; it does nothing to one that left. */
type Turn = { id: string; held: Promise<Held>; free: () => void; shut: (why: Error) => void }
/** By lock. */
const turns = new Map<string, Turn>()
const shutError = (): Error => new DOMException(lostCopy.closed, 'AbortError')
const shutAll = (): void => [...turns.values()].forEach((t) => t.shut(shutError()))

// ---- asking ----------------------------------------------------------------------------------------------------------

type Clock = { now: () => number; wait: (ms: number) => Promise<void> }
const CLOCK: Clock = { now: () => Date.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)) }
const signedOut = (e: unknown): boolean => e instanceof ApiRequestError && e.status === 401
/** Mamoru is down or busy, or there is no connection: nothing was said. Anything else is an answer, if one that does not say it. */
const away = (e: unknown): boolean => (e instanceof ApiRequestError ? (e.status >= 500 || e.status === 429) && e.code !== 'APPROVAL_NOT_CHECKED' : !(e instanceof SyntaxError))

// A sign-out, a lock or another account ends every search.
let epoch = 0
let watching = false
function begin(): number {
  if (!watching && typeof window !== 'undefined') {
    watching = true
    // Locked, unlocked or signed out in another tab: here it ends too.
    onForeignLockChange(stop)
    window.addEventListener('pagehide', shutAll)
  }
  return epoch
}
const asking = new Set<string>()
const sleeping = new Set<() => void>()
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
const withOp = (v: { ops: OpView[] }, op: OpView): { ops: OpView[] } => ({ ...v, ops: [...v.ops.filter((o) => o.opId !== op.opId), op] })
function stop(): void {
  epoch++
  shutAll()
  // Nobody who signs in after it waits for what this page was doing.
  for (const t of turns.values()) t.free()
  turns.clear()
  asking.clear()
  askNow()
}

/**
 * What the operator says that it became is put where the app reads it: the operation itself, or the state of the move. It was sent also where
 * the rest of the history cannot be read, which is then read again. Null: it is another thing, or the session ended meanwhile.
 */
async function shown(api: ApiClient, qc: QueryClient, l: LostSend, said: Extract<ApprovalAnswer, { state: 'sent' }>): Promise<unknown> {
  const k = l.accountKey
  const mine = epoch
  const again = (...keys: (readonly string[])[]) => keys.forEach((queryKey) => void qc.invalidateQueries({ queryKey }))
  if ('op' in said) {
    if (isMove(l.kind) || said.op.kind !== ROW[l.kind]) return null
    const queryKey = queryKeys.ops(k)
    const read = { queryKey, queryFn: () => api.ops(k) }
    // The lines of an earlier visit (otto/mamoru#682) are not the history that it is added to.
    const had = await (fromKept('ops', qc.getQueryState(queryKey)?.dataUpdatedAt ?? 0) ? qc.fetchQuery({ ...read, staleTime: 0 }) : qc.ensureQueryData(read)).catch(() => null)
    if (mine !== epoch) return null
    if (had) qc.setQueryData<{ ops: OpView[] }>(queryKey, (v = had) => withOp(v, said.op))
    again(queryKeys.ops(k), queryKeys.funding(k), ...(l.kind === 'strategy' ? [queryKeys.strategy(k)] : []))
    return said.op
  }
  if (!isMove(l.kind) || said.move.kind !== MOVE[l.kind]) return null
  // Its notice shows the newest one there is: that is read again, and what is told of this one is its own state.
  const sibling = l.kind === 'sibling'
  const queryKey = sibling ? queryKeys.ethereumSibling(k) : queryKeys.bridgeOut(k)
  const view = await (sibling ? api.ethereumSiblingStatus(k) : api.bridgeOutStatus(k)).catch(() => null)
  if (mine !== epoch) return null
  if (view) qc.setQueryData(queryKey, view)
  again(queryKeys.otherChains(k), ...(view ? [] : [queryKey]))
  return said.move.state
}

/** One question. `unreadable`: it was answered, and it does not say what came of it. `away`: nobody answered. `out`: the session ended. */
type Said = { found: unknown } | 'never' | 'in-hand' | 'unreadable' | 'away' | 'out'
async function question(api: ApiClient, qc: QueryClient, l: LostSend): Promise<Said> {
  const mine = epoch
  let said: ApprovalAnswer | null
  try {
    said = readApproval(await api.approval(l.accountKey, l.id), l.id)
  } catch (e) {
    return signedOut(e) || mine !== epoch ? 'out' : away(e) ? 'away' : 'unreadable'
  }
  if (mine !== epoch) return 'out'
  if (said?.state !== 'sent') return said?.state ?? 'unreadable'
  const found = await shown(api, qc, l, said)
  return mine !== epoch ? 'out' : found ? { found } : 'unreadable'
}

/** Nothing that is said later changes it. */
const settled = (said: Said): boolean => said === 'never' || said === 'out' || typeof said === 'object'

type Came = { found: unknown } | { over: 'never' | 'unchecked' }
/**
 * Asks what came of an approval until that is known: at once, then after 1, 2 and 4 s, and up to every 30 s while nobody answers, however long.
 * Answers that do not say it (an operator from before the question) end it once whoever sent it has stopped waiting, so that the history had
 * the time to show it. Null: the session ended, and the next sign-in goes on.
 */
async function ask(api: ApiClient, qc: QueryClient, l: LostSend, clock: Clock): Promise<Came | null> {
  const mine = epoch
  let unreadable = 0
  for (let n = 0; ; n++) {
    // Another tab knew it first.
    const now = byId(l.id)
    if (now && isOver(now)) return { over: now.state as 'never' | 'unchecked' }
    const said = await question(api, qc, l)
    if (said === 'out') return null
    if (typeof said === 'object') {
      // First what was read, and then the line goes: what waits for it is never free in between.
      answered(l, said.found)
      return said
    }
    unreadable = said === 'unreadable' ? unreadable + 1 : said === 'away' ? unreadable : 0
    const over = said === 'never' ? said : unreadable >= UNREADABLE && clock.now() - l.at >= SENT_MS ? 'unchecked' : null
    if (over) {
      change(l.id, { state: over, overAt: clock.now() })
      return { over }
    }
    await pause(Math.min(1_000 * 2 ** n, said === 'away' ? 30_000 : 4_000), clock)
    if (mine !== epoch) return null
  }
}
/** Every minute on the day that it ended, and then, where nobody has read its line yet, once an hour. */
const laterMs = (l: LostSend | undefined, now: number): number => (l && now - (l.overAt ?? l.at) >= DAY_MS ? HOUR_MS : LATER_MS)
/** Nobody could say: it is asked about for as long as that is said, or still to be said, and what came of it takes its place. */
async function askLater(api: ApiClient, qc: QueryClient, id: string, clock: Clock): Promise<void> {
  const mine = epoch
  const turn = () => clock.now() + laterMs(byId(id), clock.now())
  for (let next = turn(); ; ) {
    const l = byId(id)
    if (mine !== epoch || !l || clock.now() >= lineUntil(l)) return
    if (l.state === 'lost') {
      // Another one of its kind asked about it, and it is being worked on.
      if (!(await ask(api, qc, l, clock))) return
      next = turn()
      continue
    }
    if (l.state !== 'unchecked') return
    // Whatever wakes it, its turn is not before then.
    if (clock.now() < next) {
      await pause(next - clock.now(), clock)
      continue
    }
    next = turn()
    const said = await question(api, qc, l)
    if (said === 'out') return
    if (said === 'never') return byId(id)?.closed ? lostSends.drop(id) : change(id, { state: 'never', overAt: clock.now(), seenAt: undefined })
    if (typeof said === 'object') return answered(l, said.found)
  }
}
/** Those that this page asked about before it prepared the next one, and nobody could say: each time that they ended so. */
const askedOf = new Set<string>()
const endOf = (l: LostSend): string => `${l.id} ${l.overAt}`
/** One of this kind ended so since this one was prepared, and was not asked about: this one is spent, and the next one asks. */
function askFirst(what: Pick<LostSend, 'accountKey' | 'kind'>): void {
  const l = kept().all.filter(alike(what)).find((x) => x.state === 'unchecked' && !askedOf.has(endOf(x)))
  if (l) throw new SearchOver(lostLine(l), new ApiRequestError(409, { error: lostLine(l), code: 'ASK_FIRST' }))
}
/**
 * Before another one of its kind is prepared: one that could not be checked is asked about once, as whoever can prepare can answer too. What is
 * said of it is told in place of preparing: that it was sent, or that it is being checked. Null: it never was sent, or still nobody can say,
 * which was told already, and keeps nobody from their money.
 */
export async function beforeNext(api: ApiClient, qc: QueryClient, accountKey: string, kind: LostSend['kind']): Promise<string | null> {
  begin()
  for (const l of kept().all.filter((x) => x.state === 'unchecked').filter(alike({ accountKey, kind }))) {
    let said = await question(api, qc, l)
    if (!settled(said) && byId(l.id)?.state !== 'unchecked') {
      // Somebody heard of it while this was on its way, in this page or another: what that was is asked, once.
      said = await question(api, qc, l)
      const now = byId(l.id)?.state
      // With no answer now either, nothing is prepared on this tap, unless it is kept that it never was sent.
      if (!settled(said) && said !== 'in-hand' && now !== 'never') return now === 'lost' ? lostCopy.checking(kind) : lostCopy.unchecked(kind)
    }
    if (said === 'never') lostSends.drop(l.id)
    if (said === 'in-hand') {
      put({ ...(byId(l.id) ?? l), state: 'lost', overAt: undefined, seenAt: undefined, closed: undefined, since: Date.now() })
      askNow()
      // Nobody asks about one whose day is over.
      goOnLooking(api, qc, [accountKey])
      return lostCopy.checking(kind)
    }
    if (typeof said === 'object') {
      answered(l, said.found)
      if ((said.found as Partial<OpView>).state === 'failed') return opLine(said.found as OpView)
      return said.found === 'failed' && isMove(kind) ? lostCopy.failed[kind] : lostCopy.sent(kind, l.amountUsdc)
    }
    if (said !== 'never' && said !== 'out') askedOf.add(endOf(l))
  }
  return null
}

/** One that another page left: once that page is gone it is asked about here, or dropped if nothing had left it. */
async function takeOver(api: ApiClient, qc: QueryClient, id: string, accountKey: string, clock: Clock): Promise<void> {
  const mine = begin()
  while (mine === epoch) {
    const l = byId(id)
    // Its page had the answer: what this one shows is from before it.
    if (!l) return [queryKeys.ops, queryKeys.funding, queryKeys.strategy, queryKeys.bridgeOut, queryKeys.ethereumSibling].forEach((key) => void qc.invalidateQueries({ queryKey: key(accountKey) }))
    if (isOver(l)) return askLater(api, qc, id, clock)
    const gone = await left(l, clock.now())
    if (mine !== epoch) return
    if (gone && byId(id)?.state === l.state) {
      if (l.state === 'asked') return lostSends.drop(id)
      if (l.state === 'sent') change(id, { state: 'lost' })
      return (await ask(api, qc, l, clock)) ? askLater(api, qc, id, clock) : undefined
    }
    await pause(2_000, clock)
  }
}
/**
 * What an earlier page, another tab or a session that ended left open in these accounts, the ones of who is signed in now. What is left of
 * another account waits for its own next sign-in, as it is, and nobody sees it here.
 */
export function goOnLooking(api: ApiClient, qc: QueryClient, accountKeys: readonly string[], clock: Clock = CLOCK): void {
  const now = Date.now()
  for (const [key, raw] of rows()) {
    const l = parse(key, raw, now)
    if (l ? now >= keptUntil(l) : raw.includes('"state":"answered"') && !parseAnswered(key, raw, now)) forgetKey(key)
  }
  for (const l of accountKeys.flatMap((k) => lostSends.get(k))) {
    if (l.state === 'never' || asking.has(l.id)) continue
    const mine = epoch
    asking.add(l.id)
    void takeOver(api, qc, l.id, l.accountKey, clock).finally(() => mine === epoch && asking.delete(l.id))
  }
}

/** The browser may be wrong about being offline, so a small read decides before anything signed leaves: any answer to it will do. */
async function connected(api: ApiClient): Promise<void> {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return
  await api.config().catch((e: unknown) => {
    if (!(e instanceof ApiRequestError || e instanceof SyntaxError)) throw new ApiRequestError(0, { error: 'You are offline. Try again when you are back.', code: 'OFFLINE' })
  })
}

/**
 * One approval: `sign` asks for the passkey at once, inside the tap, and what it signed is sent once. What `send` resolves with is what came of
 * it. Whatever else comes back does not say it, so the operator is asked, and what it became is the answer; or SearchOver, once it is known that
 * it never was sent, or that nobody can say.
 *
 * Another tab may be at the same thing. Its lock says so; it is not waited for before the prompt, which has to open inside the tap: the tab that
 * does not get it closes its prompt, and sends nothing. In this page a newer one takes the place of the one before it.
 */
export async function approveOnce<S, T>(d: {
  api: ApiClient
  qc: QueryClient
  what: Pick<LostSend, 'id' | 'accountKey' | 'kind' | 'amountUsdc'>
  sign: (signal: AbortSignal) => Promise<S>
  send: (signed: S) => Promise<T>
  /** The screen that asked was closed: so is the prompt, and nothing is sent after it. */
  signal?: AbortSignal
  onSend?: () => void
  /** Its answer did not say what came of it, and that is being looked for. */
  onLost?: () => void
  clock?: Clock
}): Promise<T> {
  const clock = d.clock ?? CLOCK
  const { id, accountKey, kind } = d.what
  const other = lostSends.open(accountKey, kind)
  if (other) throw new Error(lostLine(other))
  askFirst(d.what)
  const mine = begin()
  const who = (): string | undefined => d.qc.getQueryData<SessionView | null>(queryKeys.session)?.accountKey
  const signedIn = who()

  const prompt = new AbortController()
  let why: Error | undefined
  let gone = false
  let end: (e: Error) => void = () => undefined
  const shut = (e: Error): void => {
    if (gone || why) return
    why = e
    // At once, as the page may be on its way out.
    lostSends.drop(id)
    end(e)
    prompt.abort()
  }
  const ended = new Promise<never>((_, no) => (end = no))
  ended.catch(() => undefined)
  const close = (): void => shut(shutError())
  d.signal?.addEventListener('abort', close)

  const name = lockOf(d.what)
  const before = turns.get(name)
  const turn: Turn = { id, shut, ...(before ? { held: before.held, free: before.free } : hold(name)) }
  turns.set(name, turn)
  before?.shut(shutError())
  // The lock is here, so nobody has those any more.
  void turn.held.then((ok) => {
    if (ok === 'lock') remove((l) => l.id !== id && l.state === 'asked' && alike(d.what)(l))
    else if (!ok) shut(new Error(lostCopy.elsewhere))
  })
  lostSends.dropNever(accountKey, kind)
  here.add(id)
  put({ ...d.what, at: clock.now(), state: 'asked' })
  let keep = false
  try {
    const signed = await Promise.race([d.sign(prompt.signal), ended])
    const held = await turn.held
    await connected(d.api)
    // Nothing is waited for from here until it leaves: it is still wanted, by the same person, and it is the only one of its kind.
    if (why) throw why
    const others = kept().all.filter((l) => l.id !== id && !isOver(l) && alike(d.what)(l))
    const rival = others.find((l) => l.state !== 'asked')
    if (rival) throw new Error(lostLine(rival))
    askFirst(d.what)
    if ((others.length && held !== 'lock') || mine !== epoch || who() !== signedIn || byId(id)?.state !== 'asked') throw shutError()
    // The lock is here: what another tab has asked for since does not get it, and sends nothing.
    for (const l of others) lostSends.drop(l.id)
    gone = true
    // It takes the place of the one that nobody could say of. A prompt that is closed leaves that one.
    remove((l) => isOver(l) && alike(d.what)(l))
    const l: LostSend = { ...d.what, at: clock.now(), state: 'sent' }
    put(l)
    d.onSend?.()
    try {
      const answer = await d.send(signed)
      // A strategy is told by its choice and its operation: this one is in the history before the choice is read again, or the page would say for a moment that it has none.
      const had = kind === 'strategy' && mine === epoch ? d.qc.getQueryState<{ ops: OpView[] }>(queryKeys.ops(accountKey)) : undefined
      if (had?.data) d.qc.setQueryData(queryKeys.ops(accountKey), withOp(had.data, answer as unknown as OpView), { updatedAt: had.dataUpdatedAt })
      // In the place of what stood for it, for every tab: no page goes back in between, whatever it has read of the history. Not for who signed out meanwhile.
      if (mine === epoch) answered(l, answer)
      return answer
    } catch (e) {
      // From here on it stays until it is known. Signed out or locked meanwhile: the next sign-in asks.
      keep = true
      const lose = (): void => {
        here.delete(id)
        if (byId(id)?.state === 'sent') change(id, { state: 'lost' })
        if (mine === epoch) d.onLost?.()
      }
      const refusal = e instanceof ApiRequestError && !SAYS_NOTHING.includes(e.code) ? e : undefined
      // While nobody knows what came of it, why it was refused is not told; that the session ended is.
      const unknown = (): unknown => (refusal && !signedOut(e) ? new SearchOver(lostCopy.checking(kind)) : e)
      if (mine !== epoch) {
        lose()
        throw unknown()
      }
      const words = refusal && !signedOut(e) ? { why: refusal.message } : {}
      change(id, words)
      asking.add(id)
      if (!refusal) lose()
      const search = ask(d.api, d.qc, l, clock)
      if (refusal && (await Promise.race([search, clock.wait(AT_ONCE_MS)])) === undefined) lose()
      const came = await search
      const over = came && 'over' in came ? came.over : null
      void (over === 'unchecked' ? askLater(d.api, d.qc, id, clock) : Promise.resolve()).finally(() => mine === epoch && asking.delete(id))
      if (over) {
        const told = over === 'never' && !d.signal?.aborted ? refusal : undefined
        if (told) lostSends.drop(id)
        throw new SearchOver(lostLine({ ...l, ...words, state: over }), told)
      }
      if (came) return (came as { found: T }).found
      if (byId(id)?.state === 'sent') change(id, { state: 'lost' })
      throw unknown()
    }
  } catch (e) {
    throw gone ? e : (why ?? e)
  } finally {
    d.signal?.removeEventListener('abort', close)
    const last = turns.get(name)
    // The same approval, asked for again in this page, is not this one's to put away.
    if (last === turn || last?.id !== id) {
      here.delete(id)
      if (!keep) lostSends.drop(id)
    }
    tell()
    if (last === turn) {
      turns.delete(name)
      turn.free()
    }
  }
}

// ---- on screen -------------------------------------------------------------------------------------------------------

const NONE: readonly LostSend[] = []
/** What left in this account, from this page or another, with what was answered. */
export const useOnTheWay = (accountKey: string): readonly (LostSend | Answered)[] => useSyncExternalStore(lostSends.subscribe, () => lostSends.onTheWay(accountKey), () => NONE)

/** The prompts of a screen: `next` is the signal of one, and all of them close with the screen, or with `close`. */
export function usePrompt(): { next: () => AbortSignal; close: () => void } {
  const [prompt] = useState(() => {
    let open = new AbortController()
    return { next: () => (open = new AbortController()).signal, close: () => open.abort() }
  })
  useEffect(() => prompt.close, [prompt])
  return prompt
}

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
  return { checking: busy ? !!l && !isOver(l) : lostSends.checking(accountKey, kind), said: l && isOver(l) ? lostLine(l) : null, clear: () => lostSends.dropNever(accountKey, kind) }
}
/** One that is over goes a day after it was first on the screen, as the account it speaks of is the one of then. One that nobody has read goes with what is kept of it. */
export const lineUntil = (l: Pick<LostSend, 'state' | 'at' | 'overAt' | 'seenAt' | 'since'>): number => (isOver(l) ? (l.seenAt === undefined ? keptUntil(l) : l.seenAt + DAY_MS) : Infinity)
/** Whether Home says it: what an account has open, or ended without, that no screen is saying. What goes from Ethereum has its own line while it is checked (elsewhereNow). */
export const onHome = (l: LostSend, said: readonly string[], now: number = Date.now()): boolean =>
  (isMove(l.kind) ? isOver(l) : l.state === 'lost' || isOver(l)) && !l.closed && !said.includes(l.id) && now < lineUntil(l)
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
