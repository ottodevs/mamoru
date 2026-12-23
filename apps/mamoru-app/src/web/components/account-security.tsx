// otto/mamoru#493, behind the /ops flag account_security: how secure and recoverable the account is, and the way to fix it.
// The level comes from @mamoru/account/security over the Base Safe's guardian status (read from chain by the operator)
// and the session's passkeyBackup (the owner's own tick); nothing else is assumed. Three places show it: a frame note at level 0 (urgent) and 1
// (softer), the security panel (the app's Modal: gauge, checklist, an action per missing item) and Settings > Security.
// The panel is mounted once, in the top bar; anything opens it with openSecurityPanel().
import type { SessionView } from '@mamoru/domain'
import type { Address } from '@mamoru/domain'
import { accountSecurity, securityNotice, type AccountSecurity, type SecurityReason } from '@mamoru/account/security'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import type { CreatedPasskey, ReadyAdd, ReadyFollow } from '../lib/account-security.ts'
import type { GuardianToSign } from '../lib/guardian.ts'
import type { SecondPasskey } from '../lib/second-passkey.ts'
import { errorText } from '../lib/owner-flow.ts'
import { shortAddress } from '../lib/passkey.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { connectWithWalletConnect, useInjectedWallets, useWalletConnectId, walletChoices, type InjectedWallet } from '../lib/wallets.ts'
import { Modal, Waiting } from './ui.tsx'
import { PasskeyProblemDialog, passkeyProblemOf, type PasskeyProblem } from './passkey-problem.tsx'
import { PasskeyBackupHelp } from './passkey-backup-help.tsx'
import { SecondWayIn } from '../routes/second-way-in.tsx'
import '../security.css'

// The actions' code (viem, the Safe builders) loads when the panel opens, so none of it is in the first paint; the buttons
// wait for it, so a tap calls it with no await before the passkey prompt (WebKit's user activation).
type Lib = typeof import('../lib/account-security.ts')
const lib = (): Promise<Lib> => import('../lib/account-security.ts')

export const securityCopy = {
  title: 'Security',
  kicker: 'Account security',
  levels: ['At risk', 'Basic', 'Protected', 'Fortified'] as const,
  step: (level: number) => `${level + 1} of 4`,
  why: {
    'recovery-waiting': 'Someone started a recovery of your account. If it was not you, cancel it.',
    'single-method': 'Only your passkey can sign, and nothing can recover the account if it is lost.',
    'no-second-signer': 'Your account can be recovered. Add a second signer too.',
    'no-recovery-file': 'Two ways to sign. Add a recovery method in case both are lost.',
    'no-passkey-backup': 'Two ways to sign and a recovery method. Back up your passkey to finish.',
    complete: 'Two ways to sign, a recovery method, and your passkey backed up.',
    'held-by-others': 'After a recovery, your account ended with owners Mamoru does not know. Contact support.',
  } satisfies Record<SecurityReason, string>,
  // The frame note.
  noteUrgentKicker: 'At risk',
  noteSoftKicker: 'Security',
  noteUrgent: 'Your account has one way to sign. Add another signer or a recovery method.',
  noteWaiting: 'A recovery of your account is waiting. If you did not start it, cancel it.',
  noteHeld: 'Your account has owners Mamoru does not know. Contact support.',
  noteSoft: 'Add one more method to protect your account.',
  review: 'Review',
  notNow: 'Not now',
  // The checklist.
  set: 'Set',
  missing: 'Missing',
  passkey: 'Passkey',
  passkeySub: 'Signs in and approves.',
  signer: 'Second signer',
  signerDone: 'Another signer is on your account.',
  signerMissing: 'Your own wallet or a second passkey, so losing your passkey still leaves a way to sign.',
  thresholdOff: 'Not offered here: your account needs more than one signature to approve.',
  // Same text as lib/account-security.ts NO_CREDENTIAL (kept apart so this file does not load that one).
  noCredential: 'This device does not know your account passkey. Sign in with it on this device first.',
  addWallet: 'Add a wallet',
  addWalletNamed: (name: string) => `Add ${name}`,
  noWallet: 'No browser wallet found. You can add a passkey instead.',
  noWalletOnly: 'No browser wallet found.',
  addPasskey: 'Add passkey',
  creatingPasskey: 'Creating a new passkey',
  confirmPasskey: 'Confirm new passkey',
  confirmPasskeyBody: 'New passkey created. Confirm it once, then your current passkey approves adding it.',
  approvePasskey: 'Approve adding the new passkey as a signer.',
  passkeyAdded: 'Passkey added.',
  // otto/mamoru#613 (spec 018 RC-08): what the account says of it, once read again: not counted yet, or it signs in and approves.
  passkeyAddedPending: 'Passkey added. Mamoru cannot approve with it yet.',
  passkeyAddedLive: 'Passkey added. It signs in and approves, like your first one.',
  passkeyPending: 'Second passkey',
  passkeyPendingState: "Added · can't approve in Mamoru yet",
  passkeyPendingOn: (networks: string) => `Added · can't approve on ${networks} yet`,
  passkeyNotKept: 'The new passkey is on your account. One more step so Mamoru keeps its details: tap below.',
  finishPasskey: 'Finish adding passkey',
  recovery: 'Recovery',
  recoveryDone: 'A guardian can recover your account after a 7-day wait that your passkey can cancel.',
  recoveryMissing: 'A way back if you lose every way to sign: a recovery file, or a Safe of people you trust. Either needs a 7-day wait that your passkey can cancel.',
  setUpFile: 'Recovery file',
  useSafe: 'Trusted Safe',
  safeIntro: 'A Safe of people you trust, for example a 2-of-2 of two friends. Together they can start a recovery from their Safe. Paste its address on Base.',
  safeLabel: 'Safe address on Base',
  safeCheck: 'Check and add',
  checkingSafe: 'Checking the Safe on Base',
  approveSafe: (who: string) => `Approve adding the Safe ${who} as your guardian.`,
  safeAdded: 'Trusted Safe added as your guardian.',
  fileOff: 'Not offered for this account yet.',
  fileApprove: 'Last step: your passkey approves adding this recovery file to your account. Withdrawals keep working meanwhile.',
  fileAdded: 'Recovery file added.',
  backup: 'Passkey backup',
  backupSub: 'Make sure your passkey is saved somewhere that survives losing this device. Mamoru cannot see this, so you tick it.',
  backupDone: 'You said your passkey is backed up.',
  backupTick: 'My passkey is backed up',
  backupFailed: 'Could not save that. Try again.',
  backupPasskeyChanged: 'Your account has a different passkey now. Check that it is backed up, then tick again.',
  help: 'How?',
  waiting: 'Recovery waiting',
  waitingSub: (when: string) => `It can finish after ${when}. Your passkey can cancel it until then.`,
  cancelRecovery: 'Cancel recovery',
  cancelled: 'Recovery cancelled.',
  // Steps.
  readingAccount: 'Reading your account',
  waitingWallet: 'Waiting for your wallet',
  // otto/mamoru#593: a wallet connected over WalletConnect (a phone) signs in its own app.
  waitingWalletApp: 'Approve in your wallet app',
  preparing: 'Preparing',
  approveAdd: (who: string) => `Approve adding ${who} as a signer.`,
  // otto/mamoru#508: the same signer on the account's Safes on other networks, one approval each.
  approveFollow: (who: string, network: string) => `Approve adding ${who} as a signer on ${network} too.`,
  followFailed: 'Signer added on Base. Mamoru could not check your other networks just now. Try again.',
  // Same text as lib/account-security.ts FOLLOW_PENDING (kept apart so this file does not load that one).
  followPending: 'Adding your signer on another network is not confirmed yet. Check again in a few minutes.',
  approveCancel: 'Approve cancelling the recovery.',
  approve: 'Approve with passkey',
  waitingPasskey: 'Waiting for passkey',
  added: 'Signer added.',
  walletCancelled: 'Cancelled in your wallet.',
  // Unknown.
  notDeployed: 'Your account is not on chain yet. Its security shows after your first deposit.',
  notRead: 'Could not read your account just now.',
  retry: 'Try again',
  foot: 'Read from your account on Base.',
}

// ---- the panel's open state: one panel, opened from the note or from Settings ------------------------------------------

let panelOpen = false
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
export function openSecurityPanel(): void {
  panelOpen = true
  emit()
}
export function closeSecurityPanel(): void {
  panelOpen = false
  emit()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
function usePanelOpen(): boolean {
  return useSyncExternalStore(subscribe, () => panelOpen, () => false)
}

// ---- the read -------------------------------------------------------------------------------------------------------

/**
 * The account's security, or undefined while it is not known (flag off, not read yet, a failed read even with an older
 * answer beside it, a status about another Safe than the session's). `accountKey` undefined: nothing is read.
 */
export function useAccountSecurity(accountKey: string | undefined, passkeyBackup: boolean | undefined, address: string | undefined) {
  const api = useApi()
  const q = useQuery({ queryKey: queryKeys.guardianStatus(accountKey ?? ''), queryFn: () => api.guardianStatus(accountKey!), enabled: !!accountKey, staleTime: 60_000, retry: 1 })
  const sec = useMemo<AccountSecurity | undefined>(() => {
    if (!accountKey || !q.data || q.isError) return undefined
    // A status about another chain or another Safe than the session's (or a session without its address) says nothing.
    if (q.data.chainId !== 8453 || !address || q.data.safe.toLowerCase() !== address.toLowerCase()) return { known: false, why: 'not-read' }
    return accountSecurity(q.data, passkeyBackup)
  }, [accountKey, q.data, q.isError, passkeyBackup, address])
  return { sec, failed: q.isError, pending: !!accountKey && q.isPending, refetch: q.refetch }
}

// ---- the gauge -------------------------------------------------------------------------------------------------------

export function SecurityGauge({ sec, compact = false }: { sec: Extract<AccountSecurity, { known: true }>; compact?: boolean }) {
  const name = securityCopy.levels[sec.level]
  return (
    <div className={`sec-gauge${compact ? ' compact' : ''}`} data-level={sec.level} data-testid="security-gauge">
      <div className="sec-head">
        <p className="sec-name" data-testid="security-level">
          {name}
        </p>
        <span className="sec-step">{securityCopy.step(sec.level)}</span>
      </div>
      <div className="sec-bar" role="meter" aria-label={securityCopy.kicker} aria-valuemin={1} aria-valuemax={4} aria-valuenow={sec.level + 1} aria-valuetext={name}>
        {[0, 1, 2, 3].map((i) => (
          <span key={i} className={`sec-seg${i <= sec.level ? ' on' : ''}`} />
        ))}
      </div>
      <p className="sec-why">{securityCopy.why[sec.reason]}</p>
    </div>
  )
}

// ---- the frame note --------------------------------------------------------------------------------------------------

/** What the frame note shows for `sec`, or null when it shows nothing (level 2 and up, or not known). */
export function SecurityNotice({ sec, onOpen }: { sec: AccountSecurity | undefined; onOpen: () => void }) {
  const kind = securityNotice(sec)
  if (!kind || !sec?.known) return null
  const urgent = kind === 'urgent'
  return (
    <>
      <span className={`wc-note-k${urgent ? ' sec-k-urgent' : ''}`}>{urgent ? securityCopy.noteUrgentKicker : securityCopy.noteSoftKicker}</span>
      <span className="sec-note" data-notice={kind}>
        <span className="sec-note-text">{sec.reason === 'held-by-others' ? securityCopy.noteHeld : sec.recoveryWaiting ? securityCopy.noteWaiting : urgent ? securityCopy.noteUrgent : securityCopy.noteSoft}</span>
        <button type="button" className="chipbtn sec-review" onClick={onOpen} data-testid="security-review">
          {securityCopy.review}
        </button>
      </span>
    </>
  )
}

/** The networks an account can have a Safe on, as the Security screens name them. */
export const networkName = (chainId: number): string => (chainId === 1 ? 'Ethereum' : chainId === 143 ? 'Monad' : 'Base')

/** otto/mamoru#613 (RC-08): what the panel says of a second passkey not counted yet: on which networks it is missing, when that is known. */
export function passkeyPendingText(partial: Extract<AccountSecurity, { known: true }>['partial']): string {
  const missing = [...new Set((partial ?? []).flatMap((p) => p.missing))]
  return missing.length ? securityCopy.passkeyPendingOn(missing.map(networkName).join(' and ')) : securityCopy.passkeyPendingState
}

/**
 * The end of adding the passkey that is the owner `added`, in the words of what the account says of that owner: it signs in
 * and approves, or not yet. Only a read made after the add lists it; until one does (the read from before, or one that
 * failed) neither is said. A second signer of the account may be another one, a wallet for example.
 */
export function passkeyAddedFlow<F extends { kind: string }>(flow: F, sec: { signingOwners: string[]; unusableOwners: string[] }): F {
  const { text, added } = flow as { text?: string; added?: string }
  if (!added || flow.kind !== 'done' || text !== securityCopy.passkeyAdded) return flow
  const owner = added.toLowerCase()
  if (sec.signingOwners.includes(owner)) return { ...flow, text: securityCopy.passkeyAddedLive }
  return sec.unusableOwners.includes(owner) ? { ...flow, text: securityCopy.passkeyAddedPending } : flow
}

// ---- the panel -------------------------------------------------------------------------------------------------------

type Flow =
  | { kind: 'idle' }
  | { kind: 'busy'; what: string }
  | { kind: 'ready'; ready: ReadyAdd }
  | { kind: 'follow-ready'; follow: ReadyFollow }
  | { kind: 'created'; created: CreatedPasskey }
  | { kind: 'cancel-ready'; prepared: GuardianToSign }
  | { kind: 'guardian-ready'; ready: { guardian: Address; prepared: GuardianToSign } }
  | { kind: 'unrecorded'; second: Pick<SecondPasskey, 'credentialId' | 'x' | 'y'>; error?: string }
  | { kind: 'done'; text: string; added?: string }
  | { kind: 'error'; text: string }
type Run = { item: 'signer' | 'backup' | 'cancel' | 'file' | 'safe'; flow: Flow }

const walletError = (e: unknown) => {
  const err = e as { code?: number; cause?: { code?: number }; message?: string }
  // WalletConnect wallets answer a refusal with their own code (5000 "User rejected"), not EIP-1193's 4001.
  const refused = err?.code === 4001 || err?.cause?.code === 4001 || err?.code === 5000 || /user rejected/i.test(err?.message ?? '')
  return refused ? securityCopy.walletCancelled : errorText(e)
}

const whenOf = (unixSeconds: string) => {
  const ms = Number(unixSeconds) * 1000
  return Number.isFinite(ms) ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : unixSeconds
}

/** An operator refusal starts lowercase ("that address is not a Safe…"): shown as a sentence. */
const sentence = (t: string) => (t ? t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.') : t)

// Drawn marks, one stroke weight, so the step's state reads the same in every font (the ✓ glyph did not).
const CheckMark = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
  </svg>
)
const AlertMark = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M8 3.5v5.5M8 12.25v.25" />
  </svg>
)

function Item({ id, title, done, sub, alert = false, children }: { id: string; title: string; done: boolean; sub: string; alert?: boolean; children?: ReactNode }) {
  return (
    <li className="sec-item" data-done={done} data-alert={alert || undefined} data-testid={`security-item-${id}`}>
      <span className="sec-mark" aria-hidden="true">
        {alert ? <AlertMark /> : done ? <CheckMark /> : null}
      </span>
      <p className="sec-title">
        <span>{title}</span>
        <span className="sec-state">{alert ? '' : done ? securityCopy.set : securityCopy.missing}</span>
      </p>
      <p className="sec-sub">{sub}</p>
      {children}
    </li>
  )
}

function FlowLine({ flow }: { flow: Flow }) {
  if (flow.kind === 'busy') return <Waiting>{flow.what}</Waiting>
  if (flow.kind === 'done') return <p className="m-0" role="status">{flow.text}</p>
  if (flow.kind === 'error')
    return (
      <p className="err" role="alert">
        {flow.text}
      </p>
    )
  return null
}

const onBeta = () => typeof location !== 'undefined' && location.hostname === 'beta.mamoru.lol'

/**
 * otto/mamoru#592: saves the backup tick for the passkey the panel showed. When the account has another one by now the Worker
 * refuses it: the session is read again (`refresh` answers its passkey), the owner is told, and only a new tick is about that one.
 */
export async function saveBackupTick(api: Pick<ApiClient, 'setPasskeyBackup'>, accountKey: string, done: boolean, shown: string | undefined, refresh: () => Promise<string | undefined>): Promise<{ shown: string | undefined; error: string | null }> {
  try {
    await api.setPasskeyBackup(accountKey, done, shown)
  } catch (e) {
    if (!(e instanceof ApiRequestError && e.code === 'PASSKEY_CHANGED')) return { shown, error: securityCopy.backupFailed }
    return { shown: (await refresh()) ?? shown, error: securityCopy.backupPasskeyChanged }
  }
  await refresh()
  return { shown, error: null }
}

/** The panel's body for a known account. `act` false (an /ops view, no Safe address): every action is off. */
/**
 * `walletConnect`: the WalletConnect project id (otto/mamoru#593). With no injected wallet, "Add a wallet" opens the WalletConnect
 * picker with it (its code loads on that tap only); without it, the button stays off as before.
 */
export function SecurityPanelBody({ sec, accountKey, address, act, wallets: injected, walletConnect, onChanged, onClose }: { sec: Extract<AccountSecurity, { known: true }>; accountKey: string; address: Address | undefined; act: boolean; wallets: InjectedWallet[]; walletConnect?: string; onChanged: () => void; onClose?: () => void }) {
  const wallets = walletChoices(injected, walletConnect)
  const api = useApi()
  const qc = useQueryClient()
  const [run, setRun] = useState<Run | null>(null)
  // otto/mamoru#512: the recovery file steps (A2-A4 of the mock, as for a new account), shown in place of the checklist.
  const [fileSetup, setFileSetup] = useState(false)
  // The trusted Safe's address field, open once the owner picks that option.
  const [safeOpen, setSafeOpen] = useState(false)
  const [safeInput, setSafeInput] = useState('')
  // otto/mamoru#587: a closed or failed passkey prompt, shown in a dialog with a retry of the step it stopped.
  const [problem, setProblem] = useState<{ problem: PasskeyProblem; retry?: () => void } | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupError, setBackupError] = useState<string | null>(null)
  // Offered only where Mamoru runs the recovery and warns of one in the app (the Worker refuses otherwise too).
  const session = qc.getQueryData<SessionView>(queryKeys.session)
  // otto/mamoru#592: the passkey this panel opened on. The session is read again when the tab gets the focus, and a recovery
  // in another tab changes it there with nothing to see here: a tick stays about this one until the owner was told.
  const shownPasskey = useRef<string | undefined>(undefined)
  shownPasskey.current ??= session?.passkeyRef
  // The operator installs a recovery file (or a Safe as guardian) only on an account whose one Safe is on Base: another
  // Safe of the account would be left without it (guardianGate, fail closed). Not offered there, so no file is made and
  // saved that cannot be installed (otto/mamoru#512: on beta the setup failed at its check, 10 Dec).
  const otherSafe = (session?.sleeves ?? []).some((s) => s.accountKey !== session?.accountKey)
  const fileOffered = session?.guardianRecovery === true && session?.recoveryAlertBanner === true && !otherSafe
  const gate = useRef(0)
  const [mod, setMod] = useState<Lib | null>(null)
  // The guardian steps' code too, loaded before any tap: no await may sit between a tap and its passkey prompt (WebKit).
  const [glib, setGlib] = useState<typeof import('../lib/guardian.ts') | null>(null)
  useEffect(() => {
    let live = true
    lib().then(
      (m) => live && setMod(m),
      () => undefined,
    )
    import('../lib/guardian.ts').then(
      (m) => live && setGlib(m),
      () => undefined,
    )
    return () => {
      live = false
      gate.current++
    }
  }, [])
  const busy = run?.flow.kind === 'busy'
  const credential = storedCredential(accountKey)
  const can = act && !!address && !busy
  // Every action but the backup tick is approved by the account's passkey: without its credential on this device, none starts.
  const canSign = can && !!mod && !!glib && !!credential
  const oneSignature = sec.threshold === 1

  /**
   * One step; a result that lands after the panel closed (or a newer step) is dropped. A passkey prompt that was closed or
   * failed opens the passkey dialog (with `retry`, the same step again from its tap) and leaves the item as it was.
   */
  const step = async (item: Run['item'], what: string, fn: () => Promise<Flow>, err: (e: unknown) => string = errorText, retry?: () => void, back: Flow = { kind: 'idle' }) => {
    const id = ++gate.current
    setRun({ item, flow: { kind: 'busy', what } })
    try {
      // fn runs synchronously up to its first await: a passkey prompt inside it starts straight from the tap.
      const next = await fn()
      if (gate.current === id) setRun({ item, flow: next })
    } catch (e) {
      if (gate.current !== id) return
      const p = passkeyProblemOf(e)
      if (p) {
        setRun({ item, flow: back })
        setProblem({ problem: p, ...(retry ? { retry } : {}) })
      } else setRun({ item, flow: { kind: 'error', text: err(e) } })
    }
  }
  const finished = (text: string, added?: string): Flow => {
    onChanged()
    return { kind: 'done', text, ...(added ? { added } : {}) }
  }

  const addWallet = (w: InjectedWallet) => mod && address && step('signer', securityCopy.waitingWallet, async () => ({ kind: 'ready', ready: await mod.prepareWalletAdd(api, accountKey, address, w.provider) }), walletError)
  // otto/mamoru#593: no injected wallet (a phone): the WalletConnect picker, then the same challenge and add as above.
  const addWalletConnect = (projectId: string) =>
    mod &&
    address &&
    step(
      'signer',
      securityCopy.waitingWalletApp,
      async () => {
        const provider = await connectWithWalletConnect(projectId)
        return { kind: 'ready', ready: await mod.prepareWalletAdd(api, accountKey, address, provider) }
      },
      walletError,
    )
  const addPasskey = (): unknown =>
    mod && address && step('signer', securityCopy.creatingPasskey, async () => ({ kind: 'created', created: await mod.createSecondPasskey(api, accountKey, address, onBeta()) }), errorText, addPasskey)
  const confirmPasskey = (created: CreatedPasskey): unknown =>
    mod &&
    address &&
    step('signer', securityCopy.waitingPasskey, async () => ({ kind: 'ready', ready: await mod.prepareSecondPasskeyAdd(api, accountKey, address, created) }), errorText, () => confirmPasskey(created), { kind: 'created', created })
  const approve = (ready: ReadyAdd): unknown =>
    mod &&
    address &&
    step(
      'signer',
      securityCopy.waitingPasskey,
      async () => {
        await mod.approveAdd(api, accountKey, address, ready, credential)
        if (ready.kind === 'passkey' && ready.second) {
          let added: string
          try {
            added = await mod.recordSecondPasskey(api, accountKey, ready.second)
          } catch {
            // On the Safe already: kept in this panel so the owner can finish with one tap (it counts once recorded).
            return { kind: 'unrecorded', second: ready.second }
          }
          return followOrDone(mod, address, securityCopy.passkeyAdded, added)
        }
        return followOrDone(mod, address, securityCopy.added)
      },
      errorText,
      () => approve(ready),
      { kind: 'ready', ready },
    )
  /**
   * otto/mamoru#508: after Base, the same signer on each other Safe of the account (one passkey approval each, its own
   * tap). Done only when none is left; a network that fails says so and keeps a way to try again.
   */
  const followOrDone = async (m: Lib, home: Address, doneText: string = securityCopy.added, added?: string): Promise<Flow> => {
    let next: ReadyFollow | null
    try {
      next = await m.nextFollow(api, accountKey, home)
    } catch (e) {
      onChanged()
      return { kind: 'error', text: e instanceof Error && e.message === securityCopy.followPending ? securityCopy.followPending : securityCopy.followFailed }
    }
    return next ? { kind: 'follow-ready', follow: next } : finished(doneText, added)
  }
  const approveTheFollow = (f: ReadyFollow) =>
    mod &&
    address &&
    step('signer', securityCopy.waitingPasskey, async () => {
      await mod.approveFollow(api, accountKey, address, f, credential)
      return followOrDone(mod, address)
    })
  const checkFollow = () => mod && address && step('signer', securityCopy.preparing, () => followOrDone(mod, address))
  // otto/mamoru#508: an account whose signer is on Base and not yet on another network (an approval left, a network that
  // failed) sees that approval when the panel opens. Asked once per open; a failed look shows nothing.
  const looked = useRef(false)
  useEffect(() => {
    if (looked.current || !(sec.secondSigner || sec.partial) || !mod || !address || !act || !credential || run) return
    looked.current = true
    const id = gate.current
    mod.nextFollow(api, accountKey, address).then(
      (next) => {
        if (next && gate.current === id) setRun({ item: 'signer', flow: { kind: 'follow-ready', follow: next } })
      },
      () => undefined,
    )
  }, [sec.secondSigner, sec.partial, mod, address, act, credential, run, api, accountKey])
  const record = (second: Pick<SecondPasskey, 'credentialId' | 'x' | 'y'>): unknown =>
    mod &&
    step('signer', securityCopy.preparing, async () => {
      let added: string
      try {
        added = await mod.recordSecondPasskey(api, accountKey, second)
      } catch (e) {
        // Still on the Safe and still kept on this device: the button stays, with what went wrong.
        return { kind: 'unrecorded', second, error: errorText(e) }
      }
      return finished(securityCopy.passkeyAdded, added)
    })
  const setBackup = async (done: boolean) => {
    setBackupBusy(true)
    setBackupError(null)
    try {
      const r = await saveBackupTick(api, accountKey, done, shownPasskey.current, async () => {
        await qc.invalidateQueries({ queryKey: queryKeys.session })
        return qc.getQueryData<SessionView>(queryKeys.session)?.passkeyRef
      })
      shownPasskey.current = r.shown
      setBackupError(r.error)
    } finally {
      setBackupBusy(false)
    }
  }
  const cancel = () => mod && address && step('cancel', securityCopy.preparing, async () => ({ kind: 'cancel-ready', prepared: await mod.prepareCancel(api, accountKey, address) }))
  const approveTheCancel = (prepared: GuardianToSign): unknown =>
    mod &&
    address &&
    step(
      'cancel',
      securityCopy.waitingPasskey,
      async () => {
        await mod.approveCancel(api, accountKey, address, prepared, credential)
        return finished(securityCopy.cancelled)
      },
      errorText,
      () => approveTheCancel(prepared),
      { kind: 'cancel-ready', prepared },
    )
  const checkSafe = () =>
    address &&
    step(
      'safe',
      securityCopy.checkingSafe,
      async () => {
        const g = await import('../lib/guardian.ts')
        return { kind: 'guardian-ready', ready: await g.prepareSafeGuardian(accountKey, address, safeInput) }
      },
      (e) => sentence(errorText(e)),
    )
  const approveSafe = (ready: { guardian: Address; prepared: GuardianToSign }): unknown =>
    address &&
    credential &&
    glib &&
    step(
      'safe',
      securityCopy.waitingPasskey,
      async () => {
        await glib.approveGuardianSetup(accountKey, address, ready, credential)
        setSafeOpen(false)
        return finished(securityCopy.safeAdded)
      },
      (e) => sentence(errorText(e)),
      () => approveSafe(ready),
      { kind: 'guardian-ready', ready },
    )

  // A new passkey created on this device, on the Safe now, that the Worker has not recorded (a write that failed, then a
  // reload): the panel offers to finish it.
  const pending = mod?.pendingPasskeys(accountKey).find((p) => sec.unusableOwners.includes(p.proxy.toLowerCase()))
  const stranded: Flow | null = pending ? { kind: 'unrecorded', second: pending } : null
  const flowOf = (item: Run['item']): Flow => (run?.item === item ? run.flow : item === 'signer' && stranded ? stranded : { kind: 'idle' })
  const fileFlow = flowOf('file')
  const safeFlow = flowOf('safe')
  const signerFlow = passkeyAddedFlow(flowOf('signer'), sec)
  const cancelFlow = flowOf('cancel')
  const item = (id: string) => sec.items.find((i) => i.id === id)?.done === true
  const dialog = <PasskeyProblemDialog problem={problem?.problem ?? null} onClose={() => setProblem(null)} {...(problem?.retry ? { onRetry: problem.retry } : {})} />

  if (fileSetup && address && credential) {
    const safe = address
    return (
      <div data-testid="security-file-setup">
        <SecondWayIn
          credentialId={credential}
          onCreated={() => undefined}
          existing={{
            approveBody: securityCopy.fileApprove,
            onBack: () => setFileSetup(false),
            prepare: async (file, password) => {
              const g = await import('../lib/guardian.ts')
              const ready = await g.prepareGuardianSetup(accountKey, safe, file, password)
              return {
                expiresAt: ready.prepared.expiresAt,
                approve: async () => {
                  await g.approveGuardianSetup(accountKey, safe, ready, credential)
                  setFileSetup(false)
                  setRun({ item: 'file', flow: finished(securityCopy.fileAdded) })
                },
              }
            },
          }}
        />
      </div>
    )
  }

  return (
    <div className="sec-panel" data-testid="security-panel" data-level={sec.level}>
      <SecurityGauge sec={sec} />
      {act && !credential ? (
        <p className="sec-off mt-3" data-testid="security-no-credential">
          {securityCopy.noCredential}
        </p>
      ) : null}
      <ul className="sec-list">
        {sec.recoveryWaiting ? (
          <Item id="recovery-waiting" title={securityCopy.waiting} done={false} alert sub={securityCopy.waitingSub(whenOf(sec.recoveryWaiting.executeAfter))}>
            <div className="sec-flow">
              {cancelFlow.kind === 'cancel-ready' ? (
                <>
                  <p className="m-0">{securityCopy.approveCancel}</p>
                  <div>
                    <button type="button" className="act" disabled={!canSign} onClick={() => void approveTheCancel(cancelFlow.prepared)} data-testid="security-cancel-approve">
                      {securityCopy.approve}
                    </button>
                  </div>
                </>
              ) : cancelFlow.kind === 'done' ? null : (
                <div>
                  <button type="button" className="act" disabled={!canSign} onClick={() => void cancel()} data-testid="security-cancel">
                    {securityCopy.cancelRecovery}
                  </button>
                </div>
              )}
              <FlowLine flow={cancelFlow} />
            </div>
          </Item>
        ) : null}
        <Item id="passkey" title={securityCopy.passkey} done={item('passkey')} sub={securityCopy.passkeySub} />
        <Item id="second-signer" title={securityCopy.signer} done={sec.secondSigner} sub={sec.secondSigner ? securityCopy.signerDone : securityCopy.signerMissing}>
          {!sec.secondSigner && sec.unusable > 0 ? (
            <p className="sec-off sec-pending" data-testid="security-passkey-pending">
              {securityCopy.passkeyPending}: {passkeyPendingText(sec.partial)}
            </p>
          ) : null}
          {sec.secondSigner ? (
            signerFlow.kind === 'follow-ready' || signerFlow.kind === 'error' || signerFlow.kind === 'busy' || signerFlow.kind === 'done' ? (
              <div className="sec-flow">
                {signerFlow.kind === 'follow-ready' ? (
                  <>
                    <p className="m-0">{securityCopy.approveFollow(shortAddress(signerFlow.follow.prepared.backup), signerFlow.follow.network)}</p>
                    <div>
                      <button type="button" className="act" disabled={!canSign} onClick={() => void approveTheFollow(signerFlow.follow)} data-testid="security-follow-approve">
                        {securityCopy.approve}
                      </button>
                    </div>
                  </>
                ) : signerFlow.kind === 'error' ? (
                  <div>
                    <button type="button" className="chipbtn" disabled={!canSign} onClick={() => void checkFollow()} data-testid="security-follow-retry">
                      {securityCopy.retry}
                    </button>
                  </div>
                ) : null}
                <FlowLine flow={signerFlow} />
              </div>
            ) : null
          ) : (
            <div className="sec-flow">
              {!oneSignature ? (
                <p className="sec-off" data-testid="security-threshold-off">
                  {securityCopy.thresholdOff}
                </p>
              ) : signerFlow.kind === 'ready' ? (
                <>
                  <p className="m-0">{signerFlow.ready.kind === 'passkey' ? securityCopy.approvePasskey : securityCopy.approveAdd(shortAddress(signerFlow.ready.backup))}</p>
                  <div>
                    <button type="button" className="act" disabled={!canSign} onClick={() => void approve(signerFlow.ready)} data-testid="security-approve">
                      {securityCopy.approve}
                    </button>
                  </div>
                </>
              ) : signerFlow.kind === 'follow-ready' ? (
                <>
                  <p className="m-0">{securityCopy.approveFollow(shortAddress(signerFlow.follow.prepared.backup), signerFlow.follow.network)}</p>
                  <div>
                    <button type="button" className="act" disabled={!canSign} onClick={() => void approveTheFollow(signerFlow.follow)} data-testid="security-follow-approve">
                      {securityCopy.approve}
                    </button>
                  </div>
                </>
              ) : signerFlow.kind === 'unrecorded' ? (
                <>
                  <p className="m-0">{securityCopy.passkeyNotKept}</p>
                  {signerFlow.error ? (
                    <p className="err" role="alert">
                      {signerFlow.error}
                    </p>
                  ) : null}
                  <div>
                    <button type="button" className="act" disabled={!can || !mod} onClick={() => void record(signerFlow.second)} data-testid="security-record-passkey">
                      {securityCopy.finishPasskey}
                    </button>
                  </div>
                </>
              ) : signerFlow.kind === 'created' ? (
                <>
                  <p className="m-0">{securityCopy.confirmPasskeyBody}</p>
                  <div>
                    <button type="button" className="act" disabled={!canSign} onClick={() => void confirmPasskey(signerFlow.created)} data-testid="security-confirm-passkey">
                      {securityCopy.confirmPasskey}
                    </button>
                  </div>
                </>
              ) : signerFlow.kind === 'done' || signerFlow.kind === 'busy' ? null : (
                <div className="flex flex-wrap items-center gap-2">
                  {wallets.length === 0 ? (
                    <button type="button" className="chipbtn" disabled title={securityCopy.noWallet} data-testid="security-add-wallet">
                      {securityCopy.addWallet}
                    </button>
                  ) : (
                    wallets.map((c) =>
                      c.kind === 'walletconnect' ? (
                        <button key="walletconnect" type="button" className="chipbtn" disabled={!canSign} onClick={() => void addWalletConnect(c.projectId)} data-testid="security-add-wallet">
                          {securityCopy.addWallet}
                        </button>
                      ) : (
                        <button key={c.wallet.id} type="button" className="chipbtn" disabled={!canSign} onClick={() => void addWallet(c.wallet)} data-testid="security-add-wallet">
                          {wallets.length === 1 ? securityCopy.addWallet : securityCopy.addWalletNamed(c.wallet.name)}
                        </button>
                      ),
                    )
                  )}
                  {sec.unusable > 0 ? null : (
                    <button type="button" className="chipbtn" disabled={!canSign} onClick={() => void addPasskey()} data-testid="security-add-passkey">
                      {securityCopy.addPasskey}
                    </button>
                  )}
                </div>
              )}
              {oneSignature && wallets.length === 0 && signerFlow.kind === 'idle' ? <p className="sec-off">{sec.unusable > 0 ? securityCopy.noWalletOnly : securityCopy.noWallet}</p> : null}
              <FlowLine flow={signerFlow} />
            </div>
          )}
        </Item>
        <Item id="recovery-file" title={securityCopy.recovery} done={sec.recoveryFile} sub={sec.recoveryFile ? securityCopy.recoveryDone : securityCopy.recoveryMissing}>
          {sec.recoveryFile ? (
            fileFlow.kind === 'done' || safeFlow.kind === 'done' ? (
              <div className="sec-acts">
                <p className="sec-off" role="status">{fileFlow.kind === 'done' ? fileFlow.text : safeFlow.kind === 'done' ? safeFlow.text : ''}</p>
              </div>
            ) : null
          ) : !fileOffered ? (
            <div className="sec-acts">
              <p className="sec-off" data-testid="security-file-off">
                {securityCopy.fileOff}
              </p>
            </div>
          ) : (
            <div className="sec-flow">
              {safeFlow.kind === 'guardian-ready' ? (
                <>
                  <p className="m-0">{securityCopy.approveSafe(shortAddress(safeFlow.ready.guardian))}</p>
                  <div>
                    <button type="button" className="act" disabled={!canSign} onClick={() => void approveSafe(safeFlow.ready)} data-testid="security-safe-approve">
                      {securityCopy.approve}
                    </button>
                  </div>
                </>
              ) : safeFlow.kind === 'done' || safeFlow.kind === 'busy' ? null : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className="chipbtn" disabled={!canSign} onClick={() => setFileSetup(true)} data-testid="security-set-up-file">
                      {securityCopy.setUpFile}
                    </button>
                    <button type="button" className="chipbtn" disabled={!canSign} aria-expanded={safeOpen} onClick={() => setSafeOpen((o) => !o)} data-testid="security-use-safe">
                      {securityCopy.useSafe}
                    </button>
                  </div>
                  {safeOpen ? (
                    <form
                      className="sec-safe"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void checkSafe()
                      }}
                    >
                      <p className="sec-sub">{securityCopy.safeIntro}</p>
                      <label className="sec-safe-field">
                        <span className="sec-off">{securityCopy.safeLabel}</span>
                        <input type="text" inputMode="text" autoComplete="off" spellCheck={false} placeholder="0x…" value={safeInput} onChange={(e) => setSafeInput(e.target.value)} data-testid="security-safe-input" />
                      </label>
                      <div>
                        <button type="submit" className="act" disabled={!canSign || safeInput.trim().length < 42} data-testid="security-safe-check">
                          {securityCopy.safeCheck}
                        </button>
                      </div>
                    </form>
                  ) : null}
                </>
              )}
              <FlowLine flow={safeFlow} />
            </div>
          )}
        </Item>
        <Item id="passkey-backup" title={securityCopy.backup} done={sec.passkeyBackup} sub={sec.passkeyBackup ? securityCopy.backupDone : securityCopy.backupSub}>
          <div className="sec-flow">
            <div className="sec-backup">
              <label className="sec-tick">
                <input type="checkbox" checked={sec.passkeyBackup} disabled={!act || backupBusy || (!sec.passkeyBackup && !session?.passkeyRef)} onChange={(e) => void setBackup(e.target.checked)} data-testid="security-backup-tick" />
                <span>{securityCopy.backupTick}</span>
              </label>
              <PasskeyBackupHelp label={securityCopy.help} />
            </div>
            {backupError ? (
              <p className="err" role="alert">
                {backupError}
              </p>
            ) : null}
          </div>
        </Item>
      </ul>
      <div className="sec-end">
        <p className="sec-foot">{securityCopy.foot}</p>
        {onClose ? (
          <button type="button" className="chipbtn sec-quiet" onClick={onClose} data-testid="security-not-now">
            {securityCopy.notNow}
          </button>
        ) : null}
      </div>
      {dialog}
    </div>
  )
}

/** The panel in the app's Modal, mounted once (top bar). Reads only while it is open or the note needs it (shared query). */
export function SecurityPanelHost({ accountKey, address, passkeyBackup, readOnly }: { accountKey: string; address: Address | undefined; passkeyBackup: boolean | undefined; readOnly: boolean }) {
  const open = usePanelOpen()
  const qc = useQueryClient()
  // Log out unmounts this (no account), another account remounts it: either way the panel starts closed.
  useEffect(() => () => closeSecurityPanel(), [accountKey])
  const wallets = useInjectedWallets()
  const walletConnect = useWalletConnectId()
  const read = useAccountSecurity(open ? accountKey : undefined, passkeyBackup, address)
  const sec = read.sec
  const changed = () => {
    void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
    void qc.invalidateQueries({ queryKey: queryKeys.session })
  }
  return (
    <Modal open={open} onClose={closeSecurityPanel} title={securityCopy.title}>
      {sec?.known ? (
        <SecurityPanelBody sec={sec} accountKey={accountKey} address={address} act={!readOnly} wallets={wallets} walletConnect={walletConnect} onChanged={changed} onClose={closeSecurityPanel} />
      ) : read.pending ? (
        <Waiting>{securityCopy.readingAccount}</Waiting>
      ) : (
        <div className="grid gap-3" data-testid="security-unknown">
          <p className="m-0">{sec && !sec.known && sec.why === 'not-deployed' ? securityCopy.notDeployed : securityCopy.notRead}</p>
          {sec && !sec.known && sec.why === 'not-deployed' ? null : (
            <div>
              <button type="button" className="chipbtn" onClick={() => void read.refetch()}>
                {securityCopy.retry}
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

/** Settings > Security: the level in one line and the way into the panel. */
export function SecuritySetting({ accountKey, address, passkeyBackup, onOpen }: { accountKey: string; address: Address | undefined; passkeyBackup: boolean | undefined; onOpen: () => void }) {
  const { sec } = useAccountSecurity(accountKey, passkeyBackup, address)
  return (
    <>
      {sec?.known ? <SecurityGauge sec={sec} compact /> : null}
      <button type="button" className="chipbtn sec-review sec-open" onClick={onOpen} data-testid="settings-security">
        {securityCopy.review}
      </button>
    </>
  )
}
