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

/** The lock in a stored value. Present but unreadable is still a lock (of no known account), never "no lock". */
export function parseLock(raw: string | null | undefined): LockRecord | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<LockRecord>
    const accountKey = typeof v.accountKey === 'string' ? v.accountKey : ''
    return { accountKey, at: typeof v.at === 'number' ? v.at : 0, id: typeof v.id === 'string' ? v.id : '' }
  } catch {
    return { accountKey: '', at: 0, id: '' }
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

/** Locks the app on this device for `accountKey`. False when storage is blocked: the caller says the lock did not hold. */
export function lockAccount(accountKey: string, store: () => LockStore | null = local, now: () => number = Date.now, id: () => string = newId): boolean {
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

/**
 * Unlock: drops the lock only while it is still the one with `id` (a newer lock, from this tab or another, stays). True
 * when it was dropped.
 */
export function clearLockIf(id: string, store: () => LockStore | null = local): boolean {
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

/** Log out: the session is gone, so whatever lock there is goes with it. */
export function clearLock(store: () => LockStore | null = local): void {
  try {
    store()?.removeItem(LOCK_KEY)
  } catch {
    // Storage blocked: there was no lock to keep either.
  }
  notify()
}

/**
 * What the app may paint. `session`: undefined while the session read has not answered, 'error' when it failed, null
 * with no session, else the session (with or without an account).
 *  - 'open': no lock, or no session at all (the sign-in card shows nothing of any account).
 *  - 'pending': a lock and the session not read yet: nothing is painted (no flash on reload).
 *  - 'locked': a lock and anything else: the locked account, another account (a wrong passkey's session before its sign-out
 *    finished), an account-less session, or a failed read. The locked screen, and nothing of any account.
 */
export type LockGate = 'locked' | 'pending' | 'open'
export function lockGate(lock: LockRecord | null, session: { accountKey?: string } | null | undefined | 'error'): LockGate {
  if (!lock) return 'open'
  if (session === undefined) return 'pending'
  if (session === null) return 'open'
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
export function onForeignLockChange(cb: (c: ForeignLockChange) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const h = (e: StorageEvent) => {
    const c = foreignLockChange(e)
    if (c) cb(c)
  }
  window.addEventListener('storage', h)
  return () => window.removeEventListener('storage', h)
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === LOCK_KEY) onChange()
  }
  window.addEventListener(LOCK_EVENT, onChange)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(LOCK_EVENT, onChange)
    window.removeEventListener('storage', onStorage)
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
