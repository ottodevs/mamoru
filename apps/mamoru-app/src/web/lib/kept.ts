// otto/mamoru#682: what this browser keeps of the account between two visits, so the app opens painted: the balance, the
// positions, the state and the last lines of History. It is only ever shown, for the second or so until this visit's own
// reads are in: nothing is offered, asked or prepared on it (routes/home.tsx), and it holds no address to send money to, no
// email and no passkey. It is painted only while this browser is signed in to that account, which it knows by the mark that the
// Worker sets and clears with the session (SESSION_MARK). It goes with a sign-out, a lock, another account or a session that
// ended, any of them in another tab, and each read by itself after 7 days, also on a page that stays open.
import { SESSION_MARK, type FundingView, type OpView, type SessionView } from '@mamoru/domain'
import type { QueryClient } from '@tanstack/react-query'
import type { Reading } from './at-once.ts'
import { envelopeOf, queryKeys, vsIdleQuery, type VsIdleEnvelope } from '../api/queries.ts'
import { shortHex } from './format.ts'
import { readLock } from './lock.ts'

export const KEPT_KEY = 'mamoru:kept'
/** The time of the copy that a page is opening with and has not reached the screen yet: if it stays, the page broke on that copy. */
export const OPENING_KEY = 'mamoru:kept-opening'
/** Another shape of what is below: the old one is not read. */
const VERSION = 2
export const KEEP_MS = 7 * 86_400_000
/** Older than this, the page says how old what it shows is. */
export const SAY_AGE_MS = 15 * 60_000

type Read<T> = { at: number; data: T }
type Kept = { v: typeof VERSION; accountKey: string; /** SessionView.mark of the session it was read in. */ mark: string; session?: Read<SessionView>; funding?: Read<FundingView> & { before?: { total: string; block: number; at: number } }; ops?: Read<{ ops: OpView[] }>; vsIdle?: Read<VsIdleEnvelope> }
export type KeptRead = 'session' | 'funding' | 'ops' | 'vsIdle'

// The demo data has one account for every scene: kept only where the address asks for it.
const on = import.meta.env?.VITE_FIXTURES !== '1' || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('kept'))

// Every touch of the storage can throw (blocked, full), and some come before the first paint.
function get(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null
  } catch {
    return null
  }
}
function set(key: string, value: string): boolean {
  try {
    globalThis.localStorage.setItem(key, value)
    return true
  } catch {
    return false
  }
}
function drop(key: string): void {
  try {
    globalThis.localStorage?.removeItem(key)
  } catch {
    // Blocked: nothing was kept either.
  }
}

/** After a read of the session that failed, and after each one that fails again. */
const AGAIN_MS = [5_000, 15_000] as const

const MARK = `__Host-${SESSION_MARK}`
/** Whose session this browser has now. Null: nobody's, or a Worker from before the mark. Another tab's sign-out is in it at once. */
function signedInAs(): string | null {
  try {
    return document.cookie.split('; ').find((c) => c.startsWith(`${MARK}=`))?.slice(MARK.length + 1) || null
  } catch {
    return null
  }
}
/** Signed out on this device: the Worker clears the mark with the session, and here it goes also when there was no session to end. */
export function forgetMark(): void {
  try {
    document.cookie = `${MARK}=; Path=/; Secure; SameSite=Lax; Max-Age=0`
  } catch {
    // No document: nothing to sign out of.
  }
}

/**
 * The last reading of each account that what is on its way cannot have touched (lib/at-once.ts lastClear): what the next ones are compared
 * with, to say whether the money has left. Kept beside the balance, so a page that is loaded again in the middle still can.
 */
const clear = new Map<string, Reading>()
export const clearOf = (accountKey: string): Reading | null => clear.get(accountKey) ?? null
export function setClear(accountKey: string, r: Reading | null): void {
  if (r) clear.set(accountKey, r)
}
/** When each of those that this browser sent left, by its own clock (lib/at-once.ts withSent): the time of their operation is by Mamoru's, which may be far from it. */
export const leftAt = new Map<string, { at: number; accountKey: string }>()

/** What the page was opened with: where each read is in the cache, and when it was made. */
let opened: Partial<Record<KeptRead, { at: number; queryKey: readonly unknown[] }>> = {}
/** The read on screen is still the one of an earlier visit. */
export const fromKept = (read: KeptRead, dataUpdatedAt: number): boolean => dataUpdatedAt > 0 && opened[read]?.at === dataUpdatedAt
const stillKept = (qc: QueryClient): { read: KeptRead; at: number; queryKey: readonly unknown[] }[] =>
  (Object.keys(opened) as KeptRead[]).map((read) => ({ read, ...opened[read]! })).filter((o) => qc.getQueryState(o.queryKey)?.dataUpdatedAt === o.at)

function parse(text: string | null): Kept | null {
  try {
    const k = JSON.parse(text ?? 'null') as Kept | null
    return k && k.v === VERSION && typeof k.accountKey === 'string' && k.accountKey !== '' && typeof k.mark === 'string' ? k : null
  } catch {
    return null
  }
}
const readKept = (): Kept | null => parse(get(KEPT_KEY))

const dropKept = (): void => drop(KEPT_KEY)
/** Signed out, locked or another account: nothing of it stays, in the browser or in this page. */
export function forgetKept(): void {
  dropKept()
  clear.clear()
  leftAt.clear()
}

/** One read of the copy is over: it alone goes from it, unless another tab has kept a newer one, also while this one was making its own. */
function forgetRead(read: 'ops' | 'vsIdle', at: number | undefined): void {
  const text = get(KEPT_KEY)
  const k = parse(text)
  if (!k?.[read] || k[read].at !== at) return
  const rest = JSON.stringify({ ...k, [read]: undefined })
  if (get(KEPT_KEY) !== text) return forgetRead(read, at)
  // Where it cannot be written it stays, and is never painted: an opening looks at its age. To take the whole copy away is a sign-out for the other tabs.
  set(KEPT_KEY, rest)
}

/** There is something to open with: the account's page is worth loading at once. */
export const hasKept = (): boolean => on && readKept()?.funding !== undefined

/**
 * Before the first paint: what was kept goes into the cache with the time it was read, so the page paints it and every read
 * starts at once, beside the session's. Only for whom this browser is signed in as, and nothing with a lock on this device. A
 * copy that did not reach the screen last time is not tried again: this visit opens without it and makes another. What
 * cannot be read, is too old or is somebody else's goes.
 */
export function openKept(qc: QueryClient, now: number = Date.now()): boolean {
  opened = {}
  if (!on) return false
  const k = readKept()
  const good = (r: Read<unknown> | undefined): boolean => !!r?.data && typeof r.at === 'number' && r.at <= now && now - r.at < KEEP_MS
  if (!k || readLock() || k.mark !== signedInAs() || (k.funding && !(good(k.session) && good(k.funding) && k.session!.data.accountKey === k.accountKey))) {
    forgetKept()
    return false
  }
  // An account with nothing in it.
  if (!k.funding) return false
  const copy = String(k.funding.at)
  if (get(OPENING_KEY) === copy || !set(OPENING_KEY, copy)) return false
  const put = (read: KeptRead, queryKey: readonly unknown[], r: Read<unknown>) => {
    opened[read] = { at: r.at, queryKey }
    qc.setQueryData(queryKey, r.data, { updatedAt: r.at })
  }
  put('session', queryKeys.session, k.session!)
  put('funding', queryKeys.funding(k.accountKey), k.funding)
  const b = k.funding.before
  if (b && /^\d+$/.test(b.total) && Number.isFinite(b.block) && Number.isFinite(b.at)) setClear(k.accountKey, { ...b, total: BigInt(b.total) })
  if (good(k.ops)) put('ops', queryKeys.ops(k.accountKey), k.ops!)
  else forgetRead('ops', k.ops?.at)
  if (good(k.vsIdle)) put('vsIdle', vsIdleKey(k.accountKey, k.session!.data), k.vsIdle!)
  else forgetRead('vsIdle', k.vsIdle?.at)
  return true
}

/** The page is on the screen: the next opening may use this copy. */
export function keptShown(): void {
  if (opened.funding) drop(OPENING_KEY)
}

/** The page broke while something on it was the copy's: that goes, and it opens again as with none. False: nothing was. */
export function openWithout(qc: QueryClient): boolean {
  const was = stillKept(qc)
  if (!was.length) return false
  dropKept()
  opened = {}
  for (const { queryKey } of was) qc.getQueryCache().find({ queryKey, exact: true })?.reset()
  return true
}

/**
 * A page painted from the copy whose session could not be read: what waits for who is signed in (a recovery to stop, a signature)
 * would never come, and nothing on the screen would say so. Read again until it is; the connection coming back reads it at once.
 */
export const sessionAgain = (s: { status: string; dataUpdatedAt: number; errorUpdateCount: number }): number | false =>
  s.status === 'error' && fromKept('session', s.dataUpdatedAt) ? AGAIN_MS[s.errorUpdateCount > 1 ? 1 : 0] : false

/**
 * A page that stays open on what was kept, with no read of its own since (offline): each read ends when it is too old, the history and the
 * earnings alone, and `cb` is for the session and the balance, which the whole page stands on.
 */
export function onKeptOver(qc: QueryClient, cb: () => void, every = 60_000): () => void {
  if (!opened.funding) return () => {}
  const t = setInterval(() => {
    const over = stillKept(qc).filter((o) => Date.now() - o.at >= KEEP_MS)
    if (over.some((o) => o.read === 'session' || o.read === 'funding')) {
      clearInterval(t)
      // Another tab may have kept a newer one.
      if (readKept()?.funding?.at === opened.funding?.at) dropKept()
      return cb()
    }
    for (const { read, at, queryKey } of over) {
      if (read === 'ops' || read === 'vsIdle') forgetRead(read, at)
      void qc.resetQueries({ queryKey, exact: true })
    }
  }, every)
  return () => clearInterval(t)
}

/** Where an account, or whom it paid, is named. */
const WHOSE: ReadonlySet<string> = new Set(['to', 'from', 'safe', 'recipient'])
/** Where an address is a pool's, a vault's or a token's: public, and what its name is found by. */
const PUBLIC: ReadonlySet<string> = new Set(['pool', 'vault', 'token', 'tokenIn', 'tokenOut'])
const LEFT_OUT: ReadonlySet<string> = new Set(['address', 'explorerUrl'])
const ADDRESS = /0x[0-9a-f]{40}(?![0-9a-f])/gi
/**
 * No whole address of the account on any network, or of whom it paid, wherever it is: money is sent only to one that was read, or written,
 * in this visit. Nor a name in its place. One that is short already was on a page that is still on its copy.
 */
export function withoutWhose(key: string, v: unknown): unknown {
  if (LEFT_OUT.has(key)) return undefined
  if (typeof v !== 'string' || PUBLIC.has(key)) return v
  const short = v.replace(ADDRESS, (m) => shortHex(m))
  return WHOSE.has(key) && !/^0x[0-9a-f]{4}…[0-9a-f]{4}$/i.test(short) ? undefined : short
}

const vsIdleKey = (accountKey: string, session: SessionView) => vsIdleQuery({ vsIdle: () => Promise.reject(new Error('not read here')) }, accountKey, session.vsBenchmarks === true).queryKey

/** Of the session: whose it is and what its page shows. By name, so a field that comes later is not kept by itself. */
function sessionKept(s: SessionView): SessionView {
  const { accountKey, sleeves, depositFirst, userReport, stoppedInBand, settingsMenu, withdrawTiers, vsBenchmarks, accountSecurity, recoveryKitCopy, recoveryAlertBanner, guardianRecovery, strategies } = s
  return { userId: '', accountKey, sleeves, depositFirst, userReport, stoppedInBand, settingsMenu, withdrawTiers, vsBenchmarks, accountSecurity, recoveryKitCopy, recoveryAlertBanner, guardianRecovery, strategies }
}

/**
 * After a read of this visit: the account as it is now, for the next one. Only the owner's own session, read in this visit and
 * still the browser's (a tab may hear of a sign-out after its last read), and no lock. `lines` picks the operations to keep (lib/history.ts lastLines); null for an account with nothing in it: there
 * is nothing to paint, and what was kept goes.
 */
export function keepAccount(qc: QueryClient, accountKey: string, lines: ((ops: readonly OpView[]) => OpView[]) | null): void {
  if (!on || readLock()) return
  const session = qc.getQueryState<SessionView | null>(queryKeys.session)
  if (!session?.data || session.data.accountKey !== accountKey || session.data.readOnly || fromKept('session', session.dataUpdatedAt)) return
  const { mark } = session.data
  if (!mark || mark !== signedInAs()) return
  const funding = qc.getQueryState<FundingView>(queryKeys.funding(accountKey))
  // A reading straight from the chain knows less than the one before it.
  if (!funding?.data || funding.data.source === 'chain' || fromKept('funding', funding.dataUpdatedAt)) return
  const was = clearOf(accountKey)
  const ops = qc.getQueryState<{ ops: OpView[] }>(queryKeys.ops(accountKey))
  const vs = qc.getQueryState<VsIdleEnvelope>(vsIdleKey(accountKey, session.data))
  const env = envelopeOf(vs?.data)
  // An answer that waits for its net is not one to open with: the last whole one is.
  const earned = env?.answer.wait ? env.whole : env && { data: env.answer, at: vs!.dataUpdatedAt }
  const kept: Kept = {
    v: VERSION,
    accountKey,
    mark,
    ...(lines
      ? {
          session: { at: session.dataUpdatedAt, data: sessionKept(session.data) },
          funding: { at: funding.dataUpdatedAt, data: funding.data, ...(was && was.at !== funding.dataUpdatedAt ? { before: { ...was, total: was.total.toString() } } : {}) },
          ...(ops?.data ? { ops: { at: ops.dataUpdatedAt, data: { ops: lines(ops.data.ops) } } } : {}),
          ...(earned ? { vsIdle: { at: earned.at, data: { answer: earned.data, whole: earned } } } : {}),
        }
      : {}),
  }
  // Full or blocked: an older copy must not stay behind a newer account.
  if (!set(KEPT_KEY, JSON.stringify(kept, withoutWhose))) dropKept()
}

/** Once the session of this visit is read: what was kept for no one, for another account, or beside a support view, goes. */
export function settleKept(session: SessionView | null): void {
  const k = readKept()
  if (k && (!session || session.readOnly || session.accountKey !== k.accountKey)) dropKept()
  // The page of this account may have begun: what it has noted is its own.
  for (const key of clear.keys()) if (key !== session?.accountKey) clear.delete(key)
  for (const [id, l] of leftAt) if (l.accountKey !== session?.accountKey) leftAt.delete(id)
}

/**
 * Another tab signed out, or signed in to another account: by what it did, as by now this tab may have kept its own again. `mine`:
 * the account of this tab now. A lock there has its own notice (lib/lock.ts), and comes first.
 */
export function onKeptGone(mine: () => string | undefined, cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEPT_KEY || readLock()) return
    const own = mine()
    if (own !== undefined && parse(e.newValue)?.accountKey !== own) cb()
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
