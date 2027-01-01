// otto/mamoru#682: what this browser keeps of the account between two visits, so the app opens painted: the balance, the
// positions, the state and the last lines of History. It is only ever shown, for the second or so until this visit's own
// reads are in: nothing is offered, asked or signed on it (routes/home.tsx), and it holds no address to send money to, no
// email and no passkey. It goes with the session: a sign-out, a lock, another account, a session that ended, any of them in
// another tab, and by itself after 7 days.
import type { FundingView, OpView, SessionView } from '@mamoru/domain'
import type { QueryClient } from '@tanstack/react-query'
import { envelopeOf, queryKeys, vsIdleQuery, type VsIdleEnvelope } from '../api/queries.ts'
import { readLock } from './lock.ts'

export const KEPT_KEY = 'mamoru:kept'
/** In this tab only: an opening from what was kept that has not reached the screen yet. */
const OPENING_KEY = 'mamoru:kept-opening'
/** Another shape of what is below: the old one is not read. */
const VERSION = 1
export const KEEP_MS = 7 * 86_400_000
/** Older than this, the page says how old what it shows is. */
export const SAY_AGE_MS = 15 * 60_000

type Read<T> = { at: number; data: T }
type Kept = { v: typeof VERSION; accountKey: string; session?: Read<SessionView>; funding?: Read<FundingView>; ops?: Read<{ ops: OpView[] }>; vsIdle?: Read<VsIdleEnvelope> }
export type KeptRead = 'session' | 'funding' | 'ops' | 'vsIdle'

// The demo data has one account for every scene: kept only where the address asks for it.
const on = import.meta.env?.VITE_FIXTURES !== '1' || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('kept'))

function storage(name: 'localStorage' | 'sessionStorage'): Storage | null {
  try {
    return globalThis[name] ?? null
  } catch {
    return null
  }
}

/** What the page was opened with: when each read was made. */
let opened: Partial<Record<KeptRead, number>> = {}
/** The read on screen is still the one of an earlier visit. */
export const fromKept = (read: KeptRead, dataUpdatedAt: number): boolean => dataUpdatedAt > 0 && opened[read] === dataUpdatedAt

function readKept(): Kept | null {
  try {
    const k = JSON.parse(storage('localStorage')?.getItem(KEPT_KEY) ?? 'null') as Kept | null
    return k && k.v === VERSION && typeof k.accountKey === 'string' && k.accountKey !== '' ? k : null
  } catch {
    return null
  }
}

export function forgetKept(): void {
  try {
    storage('localStorage')?.removeItem(KEPT_KEY)
  } catch {
    // Storage blocked: nothing was kept either.
  }
}

/** There is something to open with: the account's page is worth loading at once. */
export const hasKept = (): boolean => on && readKept()?.funding !== undefined

/**
 * Before the first paint: what was kept goes into the cache with the time it was read, so the page paints it and every read
 * starts at once, beside the session's. Nothing with a lock on this device. An opening that did not reach the screen last
 * time (the page broke on it) is not tried again.
 */
export function openKept(qc: QueryClient, now: number = Date.now()): boolean {
  opened = {}
  if (!on) return false
  const k = readKept()
  const session = storage('sessionStorage')
  const broke = session?.getItem(OPENING_KEY) != null
  session?.removeItem(OPENING_KEY)
  const good = (r: Read<unknown> | undefined): boolean => !!r && typeof r.at === 'number' && r.at <= now && now - r.at < KEEP_MS
  if (!k || broke || readLock() || !good(k.session) || !good(k.funding) || k.session!.data?.accountKey !== k.accountKey) {
    if (k?.funding || readLock()) forgetKept()
    return false
  }
  session?.setItem(OPENING_KEY, '1')
  const put = (read: KeptRead, queryKey: readonly unknown[], r: Read<unknown>) => {
    opened[read] = r.at
    qc.setQueryData(queryKey, r.data, { updatedAt: r.at })
  }
  put('session', queryKeys.session, k.session!)
  put('funding', queryKeys.funding(k.accountKey), k.funding!)
  if (good(k.ops)) put('ops', queryKeys.ops(k.accountKey), k.ops!)
  if (good(k.vsIdle)) put('vsIdle', vsIdleKey(k.accountKey, k.session!.data), k.vsIdle!)
  return true
}

/** The page is on the screen: the next opening may use what is kept. */
export function keptShown(): void {
  storage('sessionStorage')?.removeItem(OPENING_KEY)
}

const vsIdleKey = (accountKey: string, session: SessionView) => vsIdleQuery({ vsIdle: () => Promise.reject(new Error('not read here')) }, accountKey, session.vsBenchmarks === true).queryKey

/** Of the session: whose it is and what its page shows. By name, so a field that comes later is not kept by itself. */
function sessionKept(s: SessionView): SessionView {
  const { accountKey, sleeves, depositFirst, userReport, stoppedInBand, settingsMenu, withdrawTiers, vsBenchmarks, accountSecurity, recoveryKitCopy, recoveryAlertBanner, guardianRecovery, strategies } = s
  return { userId: '', accountKey, sleeves, depositFirst, userReport, stoppedInBand, settingsMenu, withdrawTiers, vsBenchmarks, accountSecurity, recoveryKitCopy, recoveryAlertBanner, guardianRecovery, strategies }
}

/**
 * After a read of this visit: the account as it is now, for the next one. Only the owner's own session, read in this visit,
 * and no lock. `lines` picks the operations to keep (lib/history.ts lastLines); null for an account with nothing in it: there
 * is nothing to paint, and what was kept goes.
 */
export function keepAccount(qc: QueryClient, accountKey: string, lines: ((ops: readonly OpView[]) => OpView[]) | null): void {
  if (!on || readLock()) return
  const session = qc.getQueryState<SessionView | null>(queryKeys.session)
  if (!session?.data || session.data.accountKey !== accountKey || session.data.readOnly || fromKept('session', session.dataUpdatedAt)) return
  const funding = qc.getQueryState<FundingView>(queryKeys.funding(accountKey))
  // A reading straight from the chain knows less than the one before it.
  if (!funding?.data || funding.data.source === 'chain' || fromKept('funding', funding.dataUpdatedAt)) return
  const ops = qc.getQueryState<{ ops: OpView[] }>(queryKeys.ops(accountKey))
  const vs = qc.getQueryState<VsIdleEnvelope>(vsIdleKey(accountKey, session.data))
  const env = envelopeOf(vs?.data)
  // An answer that waits for its net is not one to open with: the last whole one is.
  const earned = env?.answer.wait ? env.whole : env && { data: env.answer, at: vs!.dataUpdatedAt }
  const kept: Kept = {
    v: VERSION,
    accountKey,
    ...(lines
      ? {
          session: { at: session.dataUpdatedAt, data: sessionKept(session.data) },
          funding: { at: funding.dataUpdatedAt, data: funding.data },
          ...(ops?.data ? { ops: { at: ops.dataUpdatedAt, data: { ops: lines(ops.data.ops) } } } : {}),
          ...(earned ? { vsIdle: { at: earned.at, data: { answer: earned.data, whole: earned } } } : {}),
        }
      : {}),
  }
  try {
    // No address of the account's own: money is sent only to one that was read in this visit.
    storage('localStorage')?.setItem(KEPT_KEY, JSON.stringify(kept, (k, v: unknown) => (k === 'address' ? undefined : v)))
  } catch {
    // Full or blocked: an older copy must not stay behind a newer account.
    forgetKept()
  }
}

/** Once the session of this visit is read: what was kept for no one, for another account, or beside a support view, goes. */
export function settleKept(session: SessionView | null): void {
  const k = readKept()
  if (k && (!session || session.readOnly || session.accountKey !== k.accountKey)) forgetKept()
}

/**
 * Another tab signed out, or signed in to another account. `mine`: the account of this tab now. A lock there has its own
 * notice (lib/lock.ts), and comes first.
 */
export function onKeptGone(mine: () => string | undefined, cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEPT_KEY || readLock()) return
    const own = mine()
    if (own !== undefined && readKept()?.accountKey !== own) cb()
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
