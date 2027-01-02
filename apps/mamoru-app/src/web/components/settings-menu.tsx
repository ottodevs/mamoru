// otto/mamoru#545, behind the /ops flag settings_menu: SETTINGS in the top bar, where LOG OUT was, on every width. On a
// phone the bottom bar holds the four sections (navigation) and the top bar's right end holds what acts on the account,
// as LOG OUT did; Settings stays there, so it is in the same place on every width and the bottom bar keeps four tabs.
// It opens a card anchored under the button, in the floating-card look of REPORT and the breakdown (.tr-card).
import type { AppConfig, Hex0x, SessionView } from '@mamoru/domain'
import { useNavigate } from '@tanstack/react-router'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState, type ComponentType } from 'react'
import { useApi } from '../api/client.ts'
import { cancelAccountReads, dropAccountReads, queryKeys, useSignInChallenge } from '../api/queries.ts'
import { forgetKept } from '../lib/kept.ts'
import { clearLockHeld, credentialAccepted, lockAccount, readLock, unlockOutcome, webMutex, type LockRecord, type LockStore, type Mutex } from '../lib/lock.ts'
import { lostSends } from '../lib/lost-answer.ts'
import { pendingApproval } from '../lib/strategy-sent.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { pop } from '../lib/pop.ts'
import { buildInfo, LANGUAGES, setPreference, THEMES, usePreferences } from '../lib/preferences.ts'
import { challengeUsable, CredentialRefused, signInProblem, signInWithPasskey, type SignInProblem } from '../lib/signin.ts'
import { afterSignOut, logOutCopy, useLogOut } from '../lib/use-log-out.ts'
import { showToast } from './toast.tsx'
import { openSecurityPanel, securityCopy, SecuritySetting } from './account-security.tsx'
import { SignersSetting } from './signers.tsx'
import { Brand, LogOutIcon } from './ui.tsx'
import '../settings.css'

export const settingsCopy = {
  button: 'Settings',
  title: 'Settings',
  close: 'Close',
  language: 'Language',
  theme: 'Theme',
  themeNote: 'Dark is not available yet.',
  version: 'Version',
  lock: 'Lock',
  lockHint: 'Hide your account on this device until your passkey opens it.',
  lockFailed: 'Could not lock: this browser blocks site storage.',
  logOut: logOutCopy.logOut,
  // The locked screen.
  lockedStep: 'Locked',
  lockedTitle: 'Mamoru is locked',
  lockedBody: 'Your account is hidden on this device. Use its passkey to open it again. No money moves.',
  unlock: 'Unlock with passkey',
  unlocking: 'Waiting for passkey',
  otherAccount: 'That passkey opens a different account, so you were signed out. Sign in with the passkey of the account you want.',
  otherAccountStuck: 'That passkey opens a different account, and Mamoru could not sign it out here. Use Log out.',
  noMutex: 'This browser cannot unlock Mamoru safely. Use Log out, then sign in again.',
  wrongPasskey: 'That passkey is not the one for this account. Use the passkey of the locked account, or log out.',
}

const GearIcon = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" />
  </svg>
)

const LockIcon = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <rect x="3" y="7" width="10" height="7" />
    <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
  </svg>
)

/** One choice among the options that exist, in REPORT's option look. A single option shows as chosen, not as a control. */
function Options<T extends string>({ labelId, options, value, onPick, testid }: { labelId: string; options: readonly { id: T; label: string }[]; value: T; onPick: (v: T) => void; testid: string }) {
  return (
    <div className="rep-opts" role="radiogroup" aria-labelledby={labelId}>
      {options.map((o) => (
        <button key={o.id} type="button" role="radio" aria-checked={value === o.id} className={value === o.id ? 'on' : undefined} onClick={() => onPick(o.id)} data-testid={`${testid}-${o.id}`}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

function LanguageSetting({ labelId }: { labelId: string }) {
  const prefs = usePreferences()
  return <Options labelId={labelId} options={LANGUAGES.map((l) => ({ id: l.code, label: l.label }))} value={prefs.language} onPick={(v) => setPreference('language', v)} testid="settings-language" />
}

function ThemeSetting({ labelId }: { labelId: string }) {
  const prefs = usePreferences()
  return (
    <>
      <Options labelId={labelId} options={THEMES} value={prefs.theme} onPick={(v) => setPreference('theme', v)} testid="settings-theme" />
      {THEMES.length === 1 ? <p className="set-note">{settingsCopy.themeNote}</p> : null}
    </>
  )
}

function VersionSetting() {
  const b = buildInfo()
  return (
    <p className="set-value" data-testid="settings-version">
      {b.commit} · {b.env}
    </p>
  )
}

/**
 * The card's settings, in order. A new user setting is one entry here: its label and the control that reads and writes
 * it. Account actions (Lock, Log out) close the card below these.
 */
export type SettingsSection = { id: string; label: string; Control: ComponentType<{ labelId: string }> }
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [{ id: 'version', label: settingsCopy.version, Control: VersionSetting }]

/**
 * otto/mamoru#545 (Ot and Rowan, 7 Dec): Language and Theme are hidden until they work. English is the only language and
 * Light the only theme, so each was a control with one choice that changed nothing. Their controls and the stored
 * preferences stay; each comes back into SETTINGS_SECTIONS, before Version, once a second option really exists.
 */
export const HIDDEN_SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: 'language', label: settingsCopy.language, Control: LanguageSetting },
  { id: 'theme', label: settingsCopy.theme, Control: ThemeSetting },
]

/**
 * Locks this device for the account: the lock first, then every cached read of the account goes (the session stays). Its reads in flight
 * are cancelled first, so one that ends later writes nothing back.
 */
export async function lockNow(qc: QueryClient, accountKey: string, done: () => void, lock: (key: string) => Promise<boolean> = lockAccount): Promise<void> {
  if (!(await lock(accountKey))) return showToast({ text: settingsCopy.lockFailed })
  // otto/mamoru#680: first what is still looking for an approval, so it writes nothing back.
  lostSends.forget()
  pendingApproval.forget()
  // After the lock: nothing is kept again under one.
  forgetKept()
  done()
  await cancelAccountReads(qc, [queryKeys.session[0], queryKeys.config[0]])
  dropAccountReads(qc, [queryKeys.session[0], queryKeys.config[0]])
}

/** Nothing cached from before the lock (or from a wrong passkey's session) survives the unlock. */
export async function clearForUnlock(qc: QueryClient, session: SessionView | null): Promise<void> {
  await cancelAccountReads(qc, [queryKeys.config[0]])
  dropAccountReads(qc, [queryKeys.config[0]])
  qc.setQueryData(queryKeys.session, session)
}

function useLockNow(accountKey: string, done: () => void) {
  const qc = useQueryClient()
  return () => lockNow(qc, accountKey, done)
}

/** otto/mamoru#493 (account_security): what Settings > Security needs; absent, the card has no Security entry. */
export type SecurityEntry = { address: Hex0x | undefined; passkeyBackup: boolean | undefined }

export function SettingsCard({ id, accountKey, canLock, onClose, security }: { id: string; accountKey: string; canLock: boolean; onClose: () => void; security?: SecurityEntry }) {
  const out = useLogOut()
  const lock = useLockNow(accountKey, onClose)
  const first = useRef<HTMLButtonElement>(null)
  useEffect(() => first.current?.focus(), [])
  return (
    <div ref={pop} className="tr-card set-card" id={id} role="dialog" aria-label={settingsCopy.title} data-testid="settings-card">
      <div className="tr-ph">
        <span>{settingsCopy.title}</span>
        <button ref={first} type="button" className="tr-x" aria-label={settingsCopy.close} onClick={onClose}>
          ×
        </button>
      </div>
      {security ? (
        <section className="set-sec" data-testid="settings-security-section">
          <p className="rep-lbl">{securityCopy.title}</p>
          <SecuritySetting
            accountKey={accountKey}
            address={security.address}
            passkeyBackup={security.passkeyBackup}
            onOpen={() => {
              onClose()
              openSecurityPanel()
            }}
          />
          <SignersSetting accountKey={accountKey} address={security.address} />
        </section>
      ) : null}
      {SETTINGS_SECTIONS.map(({ id: sid, label, Control }) => (
        <section key={sid} className="set-sec" data-testid={`settings-${sid}-section`}>
          <p className="rep-lbl" id={`${id}-${sid}`}>
            {label}
          </p>
          <Control labelId={`${id}-${sid}`} />
        </section>
      ))}
      <div className="set-acts">
        {canLock ? (
          <button type="button" className="log-out" onClick={() => void lock()} title={settingsCopy.lockHint} data-testid="settings-lock">
            <LockIcon />
            {settingsCopy.lock}
          </button>
        ) : null}
        <button type="button" className="log-out" onClick={() => out.mutate()} disabled={out.isPending} aria-busy={out.isPending || undefined} data-testid="log-out">
          <LogOutIcon />
          {settingsCopy.logOut}
        </button>
      </div>
    </div>
  )
}

/** SETTINGS in the top bar and, open, its card. */
export function SettingsMenu({ accountKey, canLock, security }: { accountKey: string; canLock: boolean; security?: SecurityEntry }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLSpanElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    const outside = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  return (
    <span className="set-wrap" ref={wrap}>
      <button type="button" className="log-out nav-settings" aria-expanded={open} aria-controls={id} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)} data-testid="settings-button">
        <GearIcon />
        {settingsCopy.button}
      </button>
      {open ? <SettingsCard id={id} accountKey={accountKey} canLock={canLock} onClose={() => setOpen(false)} {...(security ? { security } : {})} /> : null}
    </span>
  )
}

/** The locked screen as it paints for a given state: nothing of the account, the unlock and Log out. */
export function LockedCard({ busy, problem, onUnlock, onLogOut, loggingOut }: { busy: boolean; problem: SignInProblem | null; onUnlock: () => void; onLogOut: () => void; loggingOut: boolean }) {
  return (
    <main className="page lock-page" data-testid="locked">
      <title>Mamoru · Locked</title>
      <header className="top-nav">
        <Brand site="https://mamoru.lol" />
      </header>
      <section className="ob-card lock-card" aria-live="polite">
        <p className="ob-step">{settingsCopy.lockedStep}</p>
        <h1 className="ob-title">{settingsCopy.lockedTitle}</h1>
        <p className="ob-body">{settingsCopy.lockedBody}</p>
        {problem ? (
          <p className="err mt-3" role="alert" data-testid={`unlock-${problem.kind}`}>
            {problem.message}
          </p>
        ) : null}
        <div className="mt-[1.6rem] flex flex-wrap items-center justify-between gap-3">
          <button type="button" className="log-out" onClick={onLogOut} disabled={loggingOut || busy} aria-busy={loggingOut || undefined} data-testid="locked-log-out">
            <LogOutIcon />
            {settingsCopy.logOut}
          </button>
          <button type="button" className="ob-btn solid ml-auto" onClick={onUnlock} disabled={busy || loggingOut} data-testid="unlock">
            {busy ? settingsCopy.unlocking : settingsCopy.unlock}
          </button>
        </div>
      </section>
    </main>
  )
}

export type UnlockResult = 'unlocked' | 'superseded' | 'other-signed-out' | 'other-sign-out-failed' | 'no-mutex'

/**
 * One unlock against the lock it STARTED on (`lock`, captured at the tap), run whole under the cross-tab mutex (lib/lock.ts
 * webMutex), so no other tab's lock, unlock or log out interleaves with it:
 *  - Inside the mutex the lock is read again; if it is no longer that lock (another tab unlocked, logged out or locked
 *    again), nothing is asked or sent: 'superseded'.
 *  - `signIn(accept)` is the returning-owner passkey sign-in; `accept` refuses, before anything is sent, a credential other
 *    than the one this browser knows for the locked account.
 *  - The locked account: `beforeClear` puts that session in place of every cached read, then the lock (still that id) is
 *    dropped. Any other account: the lock stays through the sign-out of the session its sign-in installed; a failed
 *    sign-out keeps it and says so.
 *  - No mutex in this browser: nothing is asked; only Log out ends the lock ('no-mutex').
 * Errors of the sign-in itself propagate, lock untouched.
 */
export async function runUnlock(
  lock: LockRecord,
  deps: { known: string | undefined; signIn: (accept: (credentialId: string) => boolean) => Promise<SessionView>; signOut: () => Promise<unknown>; beforeClear?: (s: SessionView) => Promise<void> | void; store?: () => LockStore | null; mutex?: Mutex | null },
): Promise<UnlockResult> {
  const mutex = deps.mutex === undefined ? webMutex() : deps.mutex
  if (!mutex || lock.id === '') return 'no-mutex'
  return mutex(async () => {
    if (readLock(deps.store)?.id !== lock.id) return 'superseded'
    const session = await deps.signIn((id) => credentialAccepted(deps.known, id))
    if (unlockOutcome(lock.accountKey, session.accountKey) === 'unlocked') {
      if (readLock(deps.store)?.id !== lock.id) return 'superseded'
      await deps.beforeClear?.(session)
      return clearLockHeld(lock.id, deps.store) ? 'unlocked' : 'superseded'
    }
    try {
      await deps.signOut()
    } catch {
      return 'other-sign-out-failed'
    }
    return 'other-signed-out'
  })
}

/**
 * The locked screen (RootLayout paints it in place of every route while the lock holds). Unlock is the returning-owner
 * sign-in (lib/signin.ts): the account's passkey signs a server challenge and the API checks it (runUnlock above).
 */
export function LockScreen({ lock }: { lock: LockRecord }) {
  const api = useApi()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const out = useLogOut({ fromLockedScreen: true })
  const ready = useSignInChallenge(true)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<SignInProblem | null>(null)
  const unlock = async () => {
    setProblem(null)
    setBusy(true)
    try {
      const challenge = challengeUsable(ready.data) ? ready.data : await api.signInChallenge()
      const known = lock.accountKey ? storedCredential(lock.accountKey) : undefined
      const beta = () => qc.getQueryData<AppConfig>(queryKeys.config)?.envHint === 'beta'
      const result = await runUnlock(lock, {
        known,
        signIn: (accept) => signInWithPasskey(api, challenge, known ? [known] : [], beta, accept),
        signOut: () => api.signOut(),
        // Nothing cached from before the lock (or from a wrong passkey's session) survives the unlock.
        beforeClear: (s) => clearForUnlock(qc, s),
      })
      if (result === 'unlocked') {
        void qc.invalidateQueries({ queryKey: queryKeys.session })
      } else if (result === 'no-mutex') {
        setProblem({ kind: 'unsupported', message: settingsCopy.noMutex })
      } else if (result === 'other-signed-out') {
        await afterSignOut(qc, () => navigate({ to: '/', search: { signin: true }, replace: true }))
        showToast({ text: settingsCopy.otherAccount })
      } else if (result === 'other-sign-out-failed') {
        setProblem({ kind: 'failed', message: settingsCopy.otherAccountStuck })
      }
      // 'superseded': a newer lock holds; this screen stays on it.
    } catch (e) {
      setProblem(e instanceof CredentialRefused ? { kind: 'refused', message: settingsCopy.wrongPasskey } : signInProblem(e))
      void ready.refetch()
    } finally {
      setBusy(false)
    }
  }
  return <LockedCard busy={busy} problem={problem} onUnlock={() => void unlock()} onLogOut={() => out.mutate()} loggingOut={out.isPending} />
}
