// otto/mamoru#545, behind the /ops flag settings_menu: Lock hides the account on this device until the account's passkey
// signs in again. No new crypto: the unlock is the returning-owner sign-in (lib/signin.ts), whose assertion the API checks;
// the lock only decides whether the app may paint the account. The record lives in localStorage so it survives a reload
// and reaches every tab of this browser; it holds the account key, nothing else.
import { useSyncExternalStore } from 'react'

export type LockStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
export type LockRecord = { accountKey: string; at: number }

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

/** The lock record, or null. A record that does not parse is treated as a lock of nobody: null. */
export function readLock(store: () => LockStore | null = local): LockRecord | null {
  try {
    const raw = store()?.getItem(LOCK_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<LockRecord>
    return typeof v.accountKey === 'string' && v.accountKey !== '' ? { accountKey: v.accountKey, at: typeof v.at === 'number' ? v.at : 0 } : null
  } catch {
    return null
  }
}

function notify() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(LOCK_EVENT))
}

/** Locks the app on this device for `accountKey`. False when storage is blocked: the caller says the lock did not hold. */
export function lockAccount(accountKey: string, store: () => LockStore | null = local, now: () => number = Date.now): boolean {
  try {
    const s = store()
    if (!s) return false
    s.setItem(LOCK_KEY, JSON.stringify({ accountKey, at: now() } satisfies LockRecord))
    notify()
    return readLock(store)?.accountKey === accountKey
  } catch {
    return false
  }
}

/** Drops the lock (unlocked, or logged out). */
export function clearLock(store: () => LockStore | null = local): void {
  try {
    store()?.removeItem(LOCK_KEY)
  } catch {
    // Storage blocked: there was no lock to keep either.
  }
  notify()
}

/**
 * What the app may paint. `session` is the session read: undefined while it has not answered yet, null with no session,
 * else the signed-in account key (undefined for a session without an account).
 *  - 'locked': the lock is for the signed-in account. Nothing of it is painted.
 *  - 'pending': there is a lock and the session has not answered yet. Nothing is painted until it does (no flash on reload).
 *  - 'open': no lock, or the lock is for an account this device is no longer signed in to (it opens only by signing in).
 */
export type LockGate = 'locked' | 'pending' | 'open'
export function lockGate(lock: LockRecord | null, session: { accountKey?: string } | null | undefined): LockGate {
  if (!lock) return 'open'
  if (session === undefined) return 'pending'
  return session?.accountKey === lock.accountKey ? 'locked' : 'open'
}

/**
 * After the unlock's passkey sign-in: 'unlocked' when the passkey opened the locked account; 'other' when it opened a
 * different one (the sign-in replaced this device's session with that account's, so the caller signs out: the account
 * that was locked is never shown, and neither is one the owner did not mean to open here).
 */
export function unlockOutcome(locked: string, signedIn: string | undefined): 'unlocked' | 'other' {
  return signedIn !== undefined && signedIn === locked ? 'unlocked' : 'other'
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
  return raw === null ? null : readLock(() => ({ getItem: () => raw, setItem: () => {}, removeItem: () => {} }))
}
