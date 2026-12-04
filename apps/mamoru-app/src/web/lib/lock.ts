// otto/mamoru#545: Lock hides the account on this device until the account's passkey signs in again. No new crypto: the
// unlock is the returning-owner sign-in (lib/signin.ts), whose assertion the API checks; the lock only decides whether the
// app may paint the account. The record lives in localStorage so it survives a reload and reaches every tab of this
// browser; it holds the account key and a random id, nothing else. Fail-closed: whenever there is a lock and any doubt
// (session not read yet, read failed, another account, a record that does not parse), nothing of any account is painted.
// A persisted lock is honoured whatever the /ops flag says; the flag only offers the Settings card and its Lock.
import { useSyncExternalStore } from 'react'

export type LockStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
/** `id` is new on every lock, so an unlock clears only the lock it was started against. `accountKey` '' = unreadable record. */
export type LockRecord = { accountKey: string; at: number; id: string }

export const LOCK_KEY = 'mamoru:lock'
/** Same-tab change notice; other tabs hear the `storage` event. */
const LOCK_EVENT = 'mamoru:lock'

function local(): LockStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/**
 * The lock in a stored value. No key = no lock. Any value at all is a lock; it is readable only with a non-empty account
 * key and id, else it is a lock of no known account (accountKey and id ''), which no passkey unlocks: only Log out ends it.
 */
export function parseLock(raw: string | null | undefined): LockRecord | null {
  if (raw === null || raw === undefined) return null
  const unreadable: LockRecord = { accountKey: '', at: 0, id: '' }
  try {
    const v = JSON.parse(raw) as Partial<LockRecord> | null
    if (!v || typeof v.accountKey !== 'string' || v.accountKey === '' || typeof v.id !== 'string' || v.id === '') return unreadable
    return { accountKey: v.accountKey, at: typeof v.at === 'number' ? v.at : 0, id: v.id }
  } catch {
    return unreadable
  }
}

/** The lock record, or null when there is none. Storage that cannot be read holds no lock this page could have written. */
export function readLock(store: () => LockStore | null = local): LockRecord | null {
  try {
    return parseLock(store()?.getItem(LOCK_KEY))
  } catch {
    return null
  }
}

function notify() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(LOCK_EVENT))
}

const newId = (): string => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`)

/**
 * Every read-then-write of the lock across this browser's tabs runs one at a time under the Web Locks API (localStorage
 * has no compare-and-delete). Null where the browser has no navigator.locks: then nothing is ever cleared automatically,
 * only Log out ends a lock.
 */
export type Mutex = <T>(fn: () => Promise<T>) => Promise<T>
export const MUTEX_NAME = 'mamoru-lock'
export function webMutex(): Mutex | null {
  const locks = typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined
  if (!locks || typeof locks.request !== 'function') return null
  return <T,>(fn: () => Promise<T>) => locks.request(MUTEX_NAME, { mode: 'exclusive' }, fn) as Promise<T>
}

/** Locks the app on this device for `accountKey`. False when storage is blocked: the caller says the lock did not hold. */
export async function lockAccount(accountKey: string, store: () => LockStore | null = local, mutex: Mutex | null = webMutex(), now: () => number = Date.now, id: () => string = newId): Promise<boolean> {
  const write = async () => {
    try {
      const s = store()
      if (!s) return false
      const rec: LockRecord = { accountKey, at: now(), id: id() }
      s.setItem(LOCK_KEY, JSON.stringify(rec))
      notify()
      const back = readLock(store)
      return back?.accountKey === accountKey && back.id === rec.id
    } catch {
      return false
    }
  }
  // Writing a lock is always safe to do; under the mutex it cannot land between another tab's check and its delete.
  return mutex ? mutex(write) : write()
}

/**
 * Unlock: drops the lock only while it is still the one with `id`. The caller already holds the mutex (runUnlock); this is
 * the check-and-delete inside it. True when it was dropped.
 */
export function clearLockHeld(id: string, store: () => LockStore | null = local): boolean {
  const cur = readLock(store)
  if (!cur || cur.id === '' || cur.id !== id) return false
  try {
    store()?.removeItem(LOCK_KEY)
  } catch {
    return false
  }
  notify()
  return readLock(store) === null
}

/** Log out: the session is gone, so whatever lock there is goes with it (under the mutex when there is one). */
export async function clearLock(store: () => LockStore | null = local, mutex: Mutex | null = webMutex()): Promise<void> {
  const drop = async () => {
    try {
      store()?.removeItem(LOCK_KEY)
    } catch {
      // Storage blocked: there was no lock to keep either.
    }
    notify()
  }
  await (mutex ? mutex(drop) : drop())
}

/**
 * What the app may paint. `session`: undefined while the session read has not answered, 'error' when it failed, null
 * with no session, else the session (with or without an account).
 *  - 'open': no lock.
 *  - 'pending': a lock and the session not read yet: nothing is painted (no flash on reload).
 *  - 'locked': a lock and anything else: the locked account, another account (a wrong passkey's session before its sign-out
 *    finished), an account-less session, no session (an expired one: the locked screen's unlock is the sign-in, with its
 *    checks), or a failed read (even with an earlier answer cached). The locked screen, and nothing of any account.
 */
export type LockGate = 'locked' | 'pending' | 'open'
export function lockGate(lock: LockRecord | null, session: { accountKey?: string } | null | undefined | 'error'): LockGate {
  if (!lock) return 'open'
  if (session === undefined) return 'pending'
  return 'locked'
}

/**
 * The unlock's checks. Before anything is sent: when this browser knows the locked account's credential, an assertion by
 * another credential is refused there, so no other account's session is ever installed. After the sign-in: only the
 * locked account unlocks; anything else is 'other' (the lock stays until a sign-out has completed).
 */
export function credentialAccepted(known: string | undefined, credentialId: string): boolean {
  return known === undefined || known === credentialId
}
export function unlockOutcome(locked: string, signedIn: string | undefined): 'unlocked' | 'other' {
  return locked !== '' && signedIn !== undefined && signedIn === locked ? 'unlocked' : 'other'
}

/**
 * A lock change made in ANOTHER tab (the `storage` event). This tab's cached reads were taken under the old state:
 * a lock elsewhere drops this tab's account reads; a lock that went away elsewhere (unlock, or a log out there) drops every
 * read, session included, so the session is read again before anything paints: signed out shows the sign-in card, never a
 * cached portfolio.
 */
export type ForeignLockChange = 'locked' | 'unlocked'
export function foreignLockChange(e: Pick<StorageEvent, 'key' | 'oldValue' | 'newValue'>): ForeignLockChange | null {
  if (e.key !== null && e.key !== LOCK_KEY) return null
  if (e.key === null) return 'unlocked' // storage cleared
  if (e.newValue) return 'locked'
  return e.oldValue ? 'unlocked' : null
}
/**
 * A page back from the back/forward cache, or a tab shown again, may have missed `storage` events while it was frozen:
 * compare the stored lock with the last one this page saw. Same: nothing. A lock now (new, or another id): 'locked'.
 * None now where there was one: 'unlocked'.
 */
export function resumeLockChange(seen: string | null, now: string | null): ForeignLockChange | null {
  if (seen === now) return null
  return now !== null ? 'locked' : 'unlocked'
}

export function onForeignLockChange(cb: (c: ForeignLockChange) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  let seen = rawLock()
  const onStorage = (e: StorageEvent) => {
    const c = foreignLockChange(e)
    seen = rawLock()
    if (c) cb(c)
  }
  // This tab's own changes are not foreign: just remember them.
  const onOwn = () => void (seen = rawLock())
  const onResume = () => {
    const now = rawLock()
    const c = resumeLockChange(seen, now)
    seen = now
    if (c) cb(c)
  }
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) onResume()
  }
  const onVisible = () => {
    if (document.visibilityState === 'visible') onResume()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener(LOCK_EVENT, onOwn)
  window.addEventListener('pageshow', onPageShow)
  document.addEventListener('visibilitychange', onVisible)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(LOCK_EVENT, onOwn)
    window.removeEventListener('pageshow', onPageShow)
    document.removeEventListener('visibilitychange', onVisible)
  }
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === LOCK_KEY) onChange()
  }
  // Back from the bfcache or shown again: read the lock again (a storage event may have been missed while frozen).
  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted) onChange()
  }
  const onVisible = () => {
    if (document.visibilityState === 'visible') onChange()
  }
  window.addEventListener(LOCK_EVENT, onChange)
  window.addEventListener('storage', onStorage)
  window.addEventListener('pageshow', onPageShow)
  document.addEventListener('visibilitychange', onVisible)
  return () => {
    window.removeEventListener(LOCK_EVENT, onChange)
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('pageshow', onPageShow)
    document.removeEventListener('visibilitychange', onVisible)
  }
}

// useSyncExternalStore compares snapshots by identity: keep the raw string as the snapshot, parse it outside.
function rawLock(): string | null {
  try {
    return local()?.getItem(LOCK_KEY) ?? null
  } catch {
    return null
  }
}

/** The lock record, live across this tab and the others. */
export function useLock(): LockRecord | null {
  // The app has no server render; static renders (tests) read the same store.
  const raw = useSyncExternalStore(subscribe, rawLock, rawLock)
  return parseLock(raw)
}
