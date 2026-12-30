// otto/mamoru#493, behind the /ops flag account_security: how secure and recoverable the account is, and the way to fix it.
// The level comes from @mamoru/account/security over the Base Safe's guardian status (read from chain by the operator)
// and the session's passkeyBackup (the owner's own tick); nothing else is assumed. Three places show it: the notice above the
// page (lib/notices.ts says when), the security panel (otto/mamoru#616: an ink sheet, a segment of the stroke per step and one
// step's actions under it) and Settings > Security.
// The panel is mounted once, in the top bar; anything opens it with openSecurityPanel().
import type { SessionView } from '@mamoru/domain'
import type { Address } from '@mamoru/domain'
import { accountSecurity, levelWith, SECURITY_STEPS, securityNotice, unknownGuardians, waitingUnread, type AccountSecurity, type SecurityItem, type SecurityReason } from '@mamoru/account/security'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { whenIdle } from '../lib/lazy.tsx'
import { connectionNow, inTime, loaded, loadAccountSecurityLib, loadGuardianLib, preloadSigningCode, shouldPreload, signingCodeFailed } from '../lib/signing-code.ts'
import { useSigningCode } from '../lib/use-signing-code.ts'
import type { CreatedPasskey, ReadyAdd, ReadyCancel, ReadyFollow } from '../lib/account-security.ts'
import type { GuardianToSign, ReadyGuardian, SetupChecked } from '../lib/guardian.ts'
import type { SecondPasskey } from '../lib/second-passkey.ts'
import { errorText } from '../lib/owner-flow.ts'
import { dateAndClock } from '../lib/time.ts'
import { shortAddress } from '../lib/passkey.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { connectWithWalletConnect, useInjectedWallets, useWalletConnectId, walletChoices, type InjectedWallet } from '../lib/wallets.ts'
import { CloseMark, InkHead, preloadInk, type InkStep } from './ink-sheet.tsx'
import { SignBanner } from './sign-banner.tsx'
import { Modal, Waiting } from './ui.tsx'
import { PasskeyProblemDialog, passkeyProblemOf, type PasskeyProblem } from './passkey-problem.tsx'
import { PasskeyBackupHelp } from './passkey-backup-help.tsx'
import { SecondWayIn } from '../routes/second-way-in.tsx'
import '../security.css'

// The actions' code (viem, the Safe builders) loads when the panel opens, so none of it is in the first paint; the buttons
// wait for it, so a tap calls it with no await before the passkey prompt (WebKit's user activation).
type Lib = typeof import('../lib/account-security.ts')

export const securityCopy = {
  title: 'Security',
  kicker: 'Account security',
  levels: ['At risk', 'Basic', 'Protected', 'Fortified'] as const,
  steps: (n: number) => `${n} of 4`,
  why: {
    'recovery-waiting': 'Someone started a recovery of your account. If it was not you, cancel it.',
    'single-method': 'Only your passkey can sign, and nothing can recover the account if it is lost.',
    'no-second-signer': 'Your account can be recovered. Add a second signer too.',
    'no-recovery-file': 'Two ways to sign. Add a recovery method in case both are lost.',
    'no-passkey-backup': 'Two ways to sign and a recovery method. Back up your passkey to finish.',
    complete: 'Two ways to sign, a recovery method, and your passkey backed up.',
    'held-by-others': 'After a recovery, your account ended with owners Mamoru does not know. Contact support.',
    'unknown-module': 'A contract Mamoru does not know can act on your account. Contact support.',
    'unknown-guardian': 'A guardian Mamoru does not know can start a recovery of your account. Remove it in Settings.',
  } satisfies Record<SecurityReason, string>,
  // The notice above the page.
  noteKicker: 'Mamoru Security',
  noteUrgent: 'Your account has one way to sign. Add another signer or a recovery method.',
  noteWaiting: 'A recovery of your account is waiting. If you did not start it, cancel it.',
  noteHeld: 'Your account has owners Mamoru does not know. Contact support.',
  noteModule: 'A contract Mamoru does not know can act on your account.',
  noteGuardian: 'A guardian Mamoru does not know can start a recovery of your account.',
  noteSoft: 'Add one more method to protect your account.',
  noteBackup: 'Back up your passkey so losing this device does not lock you out.',
  review: 'Review',
  notNow: 'Not now',
  done: 'Done',
  // The steps.
  set: 'Set',
  missing: 'Missing',
  short: { passkey: 'Passkey', 'second-signer': 'Second signer', 'recovery-file': 'Recovery', 'passkey-backup': 'Backup' } satisfies Record<SecurityItem['id'], string>,
  lifts: (level: string) => `Takes you to ${level}`,
  early: (need: string) => `Your level rises once you add ${need}.`,
  needSigner: 'a second signer',
  needRecovery: 'a recovery method',
  needEither: 'a second signer or a recovery method',
  heldTitle: 'Owners Mamoru does not know',
  moduleTitle: 'A module Mamoru does not know',
  support: 'Contact support',
  passkey: 'Passkey',
  passkeySub: 'Signs in and approves.',
  signer: 'Second signer',
  signerDone: 'Another signer is on your account.',
  signerMore: 'Add another as a spare. It can sign on its own, and your level stays the same.',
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
  // The wait is the account's own module's; with none on yet, the number comes with what the passkey approves.
  recoverySub: (days: number | null) => `Gets you back in if you lose every way to sign. Every recovery ${days === null ? 'has a wait' : `waits ${days} days`}, and any passkey or signer can cancel it.`,
  file: 'Recovery file',
  fileSub: 'It recovers the account by itself, without your passkey or Mamoru.',
  setUpFile: 'Create file',
  // Which of the two it is, the status does not say: the address does.
  ownOn: 'Recovery file or Safe',
  // otto/mamoru#615: on the account, and neither a file Mamoru checked nor a Safe chosen here.
  found: 'Unknown guardian',
  foundSub: (who: string) => `${who} can start a recovery of your account, and Mamoru does not know whose it is. Remove it in Settings before you add another.`,
  // otto/mamoru#615: Mamoru's 2-of-2 Safe as a guardian, asked for in one tap.
  team: 'Mamoru Team',
  optional: 'optional',
  teamSub: 'The last resort: if you lose everything else, the team can start a recovery for you.',
  teamAdd: 'Add',
  teamAddName: 'Add Mamoru Team',
  on: 'Added',
  approveTeam: (who: string) => `Approve letting Mamoru Team (${who}) start a recovery of your account.`,
  wait: (days: number) => `Every recovery waits ${days} days.`,
  // A set-up that moves the account to a longer wait takes its guardians along.
  waitMoves: (from: number | null, days: number) => `Every recovery will wait ${days} days${from === null ? '' : ` instead of ${from}`}.`,
  stays: (who: string) => `${who} stays, with the new wait.`,
  teamAdded: 'Mamoru Team added.',
  advanced: 'Advanced',
  safeIntro: 'A Safe of people you trust, for example a 2-of-2 of two friends. Together they can start a recovery from their Safe. Paste its address on Base.',
  safeLabel: 'Safe address on Base',
  safeCheck: 'Check and add',
  checkingSafe: 'Checking the Safe on Base',
  approveSafe: (who: string) => `Approve adding the Safe ${who} as your guardian.`,
  safeAdded: 'Trusted Safe added as your guardian.',
  fileOff: 'Not offered for this account yet.',
  fileApprove: 'Approve with your passkey, then download. The file is added only after you open the copy you saved.',
  fileAdded: 'Recovery file added.',
  backup: 'Passkey backup',
  backupSub: 'Make sure your passkey is saved somewhere that survives losing this device. Mamoru cannot see this, so you tick it.',
  backupTick: 'My passkey is backed up',
  backupFailed: 'Could not save that. Try again.',
  backupPasskeyChanged: 'Your account has a different passkey now. Check that it is backed up, then tick again.',
  help: 'How are passkeys backed up?',
  waiting: 'Recovery waiting',
  waitingSub: (when: string) => `It can finish after ${when}. Any passkey or signer on your account can cancel it until then.`,
  waitingNotAll: 'Mamoru could not read all of your account. Look here again after you cancel.',
  cancelRecovery: 'Cancel recovery',
  cancelled: 'Recovery cancelled.',
  // Steps.
  readingAccount: 'Reading your account',
  loadingCode: 'Loading',
  waitingWallet: 'Waiting for your wallet',
  // otto/mamoru#593: a wallet connected over WalletConnect (a phone) signs in its own app.
  waitingWalletApp: 'Approve in your wallet app',
  preparing: 'Preparing',
  changed: 'Your account changed. Look at it again before you approve.',
  approveAdd: (who: string) => `Approve adding ${who} as a signer.`,
  // otto/mamoru#508: the same signer on the account's Safes on other networks, one approval each.
  approveFollow: (who: string, network: string) => `Approve adding ${who} as a signer on ${network} too.`,
  followed: (network: string) => `Approved on ${network}.`,
  followFailed: 'Signer added on Base. Mamoru could not check your other networks just now. Try again.',
  followUnread: 'Mamoru could not check your other networks just now. Try again.',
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
  reload: 'Reload',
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
    const s = accountSecurity(q.data, passkeyBackup)
    // Not read whole, and a recovery was seen on it: that recovery is what the owner has to know, on Home as in the panel.
    return s.known ? s : (waitingUnread(q.data) ?? s)
  }, [accountKey, q.data, q.isError, passkeyBackup, address])
  const facts = useMemo(() => recoveryFacts(q.data), [q.data])
  return { sec, facts, failed: q.isError, pending: !!accountKey && q.isPending, refetch: q.refetch }
}

// ---- the gauge -------------------------------------------------------------------------------------------------------

type Known = Extract<AccountSecurity, { known: true }>
const isDone = (sec: Known, id: SecurityItem['id']) => sec.items.some((i) => i.id === id && i.done)

/** Settings: the level and a segment per step done (otto/mamoru#616: in any order; the name keeps the rule). */
export function SecurityGauge({ sec }: { sec: Known }) {
  const name = securityCopy.levels[sec.level]
  const n = sec.items.filter((i) => i.done).length
  // No step was read (only a recovery that waits was): none is counted, done or missing.
  const read = sec.items.length > 0
  return (
    <div className="sec-gauge" data-level={sec.level} data-testid="security-gauge">
      <div className="sec-head">
        <p className="sec-name" data-testid="security-level">
          {name}
        </p>
        {read ? <span className="sec-step">{securityCopy.steps(n)}</span> : null}
      </div>
      {read ? (
        <div className="sec-bar" role="meter" aria-label={securityCopy.kicker} aria-valuemin={0} aria-valuemax={4} aria-valuenow={n} aria-valuetext={`${name}, ${securityCopy.steps(n)}`}>
          {SECURITY_STEPS.map((id) => (
            <span key={id} className={`sec-seg${isDone(sec, id) ? ' on' : ''}`} />
          ))}
        </div>
      ) : null}
      <p className="sec-why">{securityCopy.why[sec.reason]}</p>
    </div>
  )
}

// ---- the notice ------------------------------------------------------------------------------------------------------

/** What Mamoru can put on this account as a way back; the Worker and the operator refuse it elsewhere too. */
export function recoveryOffered(session: Pick<SessionView, 'guardianRecovery' | 'recoveryAlertBanner' | 'sleeves' | 'accountKey'> | null | undefined): boolean {
  // The operator installs a recovery file (or a Safe as guardian) only on an account whose one Safe is on Base: another
  // Safe of the account would be left without it (guardianGate, fail closed). Not offered there, so no file is made and
  // saved that cannot be installed (otto/mamoru#512: on beta the setup failed at its check, 10 Dec).
  const otherSafe = (session?.sleeves ?? []).some((s) => s.accountKey !== session?.accountKey)
  return session?.guardianRecovery === true && session.recoveryAlertBanner === true && !otherSafe
}

/** The words of the notice for `sec`. `backup`: only the passkey backup is left to tick. */
export const securityNoticeText = (sec: Known): string =>
  sec.reason === 'held-by-others' ? securityCopy.noteHeld : sec.recoveryWaiting ? securityCopy.noteWaiting : sec.reason === 'unknown-module' ? securityCopy.noteModule : sec.reason === 'unknown-guardian' ? securityCopy.noteGuardian : securityNotice(sec) === 'urgent' ? securityCopy.noteUrgent : securityNotice(sec) === 'soft' ? securityCopy.noteSoft : securityCopy.noteBackup

/** The notice above the page, in the one format of that place (otto/mamoru#470's band): it opens the panel. */
export function SecurityNotice({ sec, onOpen, act = true }: { sec: Known; onOpen: () => void; /** False for an /ops view: its panel runs nothing. */ act?: boolean }) {
  useEffect(preloadInk, [])
  // otto/mamoru#634: the panel is one tap away, so its code does not wait for the slowest first read of the page (nav.tsx does).
  useEffect(() => (act && shouldPreload({ accountKey: 'shown', needed: true, fetching: 0, ...connectionNow() }) ? whenIdle(() => void preloadSigningCode(true), 1000) : undefined), [act])
  return (
    <SignBanner
      opens
      testid="security-note"
      kicker={securityCopy.noteKicker}
      sentence={securityNoticeText(sec)}
      label={securityCopy.review}
      onSign={onOpen}
      btnTestid="security-review"
      icon={<path d="M11 3 4.5 5.5v5c0 4 2.7 7 6.5 8.5 3.8-1.5 6.5-4.5 6.5-8.5v-5L11 3Z" />}
    />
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

/** What the signer step goes back to once no network is behind: what it offers, or the new passkey a refused add left. Without it, this panel added a signer. */
type After = 'offer' | SecondPasskey
type Flow =
  | { kind: 'idle'; said?: string }
  | { kind: 'busy'; what: string }
  | { kind: 'ready'; ready: ReadyAdd }
  | { kind: 'follow-ready'; follow: ReadyFollow; after?: After }
  | { kind: 'created'; created: CreatedPasskey }
  | { kind: 'cancel-ready'; prepared: ReadyCancel }
  | { kind: 'guardian-ready'; ready: ReadyGuardian }
  | { kind: 'unrecorded'; second: Pick<SecondPasskey, 'credentialId' | 'x' | 'y'>; error?: string }
  | { kind: 'done'; text: string; added?: string }
  // `follow`: the signer is on Base, and another network of the account is still to be asked.
  /** `follow`: another network of the account is behind, or could not be asked. */
  | { kind: 'error'; text: string; follow?: true; after?: After }
type Run = { item: 'signer' | 'backup' | 'cancel' | 'file' | 'safe' | 'team'; flow: Flow }

const walletError = (e: unknown) => {
  const err = e as { code?: number; cause?: { code?: number }; message?: string }
  // WalletConnect wallets answer a refusal with their own code (5000 "User rejected"), not EIP-1193's 4001.
  const refused = err?.code === 4001 || err?.cause?.code === 4001 || err?.code === 5000 || /user rejected/i.test(err?.message ?? '')
  return refused ? securityCopy.walletCancelled : errorText(e)
}

const whenOf = (unixSeconds: string) => {
  const ms = Number(unixSeconds) * 1000
  return Number.isFinite(ms) ? dateAndClock(new Date(ms)) : unixSeconds
}

/** An operator refusal starts lowercase ("that address is not a Safe…"): shown as a sentence. */
const sentence = (t: string) => (t ? t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.') : t)

const CheckMark = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 7.6l3 3 6-7" />
  </svg>
)

/** One step under the stroke: its name, what it gives the account, its actions. */
function Step({ id, title, done, lifts, sub, back, children }: { id: SecurityItem['id']; title: string; done: boolean; lifts?: string | undefined; sub: ReactNode; back: boolean; children?: ReactNode }) {
  return (
    <section className="ink-step" data-back={back || undefined} data-done={done} data-testid={`security-item-${id}`}>
      <div className="ink-top">
        <h3 tabIndex={-1} data-step-title="">
          {title}
        </h3>
        {done ? (
          <span className="ink-to">
            <CheckMark />
            {securityCopy.set}
          </span>
        ) : lifts ? (
          <span className="ink-to">{lifts}</span>
        ) : null}
      </div>
      <p className="ink-sub">{sub}</p>
      {children}
    </section>
  )
}

function FlowLine({ flow }: { flow: Flow }) {
  if (flow.kind === 'busy') return <Waiting>{flow.what}</Waiting>
  if (flow.kind === 'done') return <p className="m-0" role="status">{flow.text}</p>
  if (flow.kind === 'idle' && flow.said) return <p className="m-0" role="status">{flow.said}</p>
  if (flow.kind === 'error')
    return (
      <p className="ink-err" role="alert">
        {flow.text}
      </p>
    )
  return null
}

/** No answer about the other networks by then is a failed look, with its retry: the step does not wait for ever. */
const FOLLOW_LIMIT_MS = 30_000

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

const stepTitle: Record<SecurityItem['id'], string> = { passkey: securityCopy.passkey, 'second-signer': securityCopy.signer, 'recovery-file': securityCopy.recovery, 'passkey-backup': securityCopy.backup }

/** For the ref of something that opens under the fold; one function, so it runs when it opens and not on each render. */
const intoView = (el: HTMLElement | null): void => el?.scrollIntoView({ block: 'nearest' })

/** What the recovery step says beside the level: read from chain with it. */
export type RecoveryFacts = {
  /** How long a recovery waits, in days: the account's own module's. null: not read. 'new': none on yet, so the one of a new set-up. */
  waitDays: number | null | 'new'
  /** The team's Safe as a guardian. null: this environment has none, or the account cannot ask for it. */
  team: { address: Address | null; on: boolean } | null
  /** The guardian beside the team: the recovery file, or a Safe the owner chose. */
  own: Address | null
  /** Guardians on the Safe that nobody has shown Mamoru whose they are. While there is one, no other can be set up beside it. */
  found: Address[]
  /** The operator checked every guardian just now and all of them hold. */
  checked: boolean
  /** Every guardian on the account, in lower case. */
  on: string[]
  /** A recovery was seen, and a recovery module could not be read: another one may wait there. */
  notAll: boolean
}
const daysOf = (seconds: number | null | undefined): number | null => (typeof seconds === 'number' && seconds >= 86_400 ? Math.floor(seconds / 86_400) : null)
export function recoveryFacts(s: GuardianStatusJson | undefined): RecoveryFacts {
  const notAll = !!s && s.state !== 'not-deployed' && !!s.modulesNotRead?.length
  if (s?.state !== 'deployed') return { waitDays: null, team: null, own: null, found: [], checked: false, on: [], notAll }
  const team = s.team && (s.team.on || (s.team.offered && s.team.address)) ? { address: s.team.address as Address | null, on: s.team.on } : null
  const found = unknownGuardians(s)
  const on = s.moduleEnabled ? s.guardians.filter((g) => !(team?.on && g.toLowerCase() === team.address?.toLowerCase())) : []
  return { waitDays: s.moduleEnabled ? daysOf(s.waitSeconds) : 'new', team, own: (on.find((g) => !found.includes(g.toLowerCase())) as Address | undefined) ?? null, found: found as Address[], checked: s.guardiansIndependent === true, on: s.moduleEnabled ? s.guardians.map((g) => g.toLowerCase()) : [], notAll }
}

/** The first step still open; the last one when none is. */
const nextStep = (sec: Known): SecurityItem['id'] => (sec.reason === 'unknown-guardian' ? 'recovery-file' : null) ?? SECURITY_STEPS.find((id) => !isDone(sec, id)) ?? 'passkey-backup'

/**
 * The panel's body for a known account. `act` false (an /ops view, no Safe address): every action is off. `step`: the one it
 * opens on (the first still open). `walletConnect`: the WalletConnect project id (otto/mamoru#593). With no injected wallet,
 * "Add a wallet" opens the WalletConnect picker with it (its code loads on that tap only); without it there is no such button.
 */
export function SecurityPanelBody({ sec, facts, accountKey, address, act, wallets: injected, walletConnect, onChanged, onClose, step: first }: { sec: Known; facts: RecoveryFacts; accountKey: string; address: Address | undefined; act: boolean; wallets: InjectedWallet[]; walletConnect?: string; onChanged: () => void; onClose?: () => void; step?: SecurityItem['id'] }) {
  const wallets = walletChoices(injected, walletConnect)
  const api = useApi()
  const qc = useQueryClient()
  const [run, setRun] = useState<Run | null>(null)
  // otto/mamoru#512: the recovery file steps (A2-A4 of the mock, as for a new account), shown in place of the steps.
  const [fileSetup, setFileSetup] = useState(false)
  // The trusted Safe's address field, open once the owner picks that option.
  const [safeOpen, setSafeOpen] = useState(false)
  const [safeInput, setSafeInput] = useState('')
  // otto/mamoru#587: a closed or failed passkey prompt, shown in a dialog with a retry of the step it stopped.
  const [problem, setProblem] = useState<{ problem: PasskeyProblem; retry?: () => void; of: string; item: Run['item'] } | null>(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupError, setBackupError] = useState<string | null>(null)
  // Offered only where Mamoru runs the recovery and warns of one in the app (the Worker refuses otherwise too).
  const session = qc.getQueryData<SessionView>(queryKeys.session)
  // otto/mamoru#592: the passkey this panel opened on. The session is read again when the tab gets the focus, and a recovery
  // in another tab changes it there with nothing to see here: a tick stays about this one until the owner was told.
  const shownPasskey = useRef<string | undefined>(undefined)
  shownPasskey.current ??= session?.passkeyRef
  const fileOffered = recoveryOffered(session)
  const gate = useRef(0)
  const [mod, setMod] = useState<Lib | null>(() => loaded().account ?? null)
  // The guardian steps' code too, asked for as the panel opens. A tap that prepares one waits for it, busy, and keeps it: by its
  // approval it is here, so no await sits between that tap and its passkey prompt (WebKit). If it does not come, only those steps say so.
  const [glib, setGlib] = useState<typeof import('../lib/guardian.ts') | null>(() => loaded().guardian ?? null)
  useEffect(() => {
    let live = true
    loadAccountSecurityLib().then(
      (m) => live && setMod(m),
      () => undefined,
    )
    loadGuardianLib().then(
      (m) => live && setGlib(m),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [])
  // Closed, or another account: before the paint, so nothing that lands in between acts for the one that left.
  useLayoutEffect(() => () => void gate.current++, [])
  const waitingId = sec.recoveryWaiting ? `${sec.recoveryWaiting.module ?? ''} ${sec.recoveryWaiting.executeAfter}` : ''
  const [cancelOf, setCancelOf] = useState('')
  // Beside a guardian nobody knows nothing is set up: it goes first. Nor while a recovery waits.
  const canAdd = fileOffered && !facts.found.length && !sec.recoveryWaiting && sec.reason !== 'held-by-others' && sec.reason !== 'unknown-module'
  // What is on screen now, for a tap whose step was prepared on an earlier read (a retry keeps its own closure).
  const offered = canAdd && facts.team && !facts.team.on ? facts.team.address?.toLowerCase() : undefined
  const now = useRef({ waitingId, canAdd, on: facts.on, offered })
  useLayoutEffect(() => {
    now.current = { waitingId, canAdd, on: facts.on, offered }
  })
  const busy = run?.flow.kind === 'busy'
  const credential = storedCredential(accountKey)
  const can = act && !!address && !busy
  // Every action but the backup tick is approved by the account's passkey: without its credential on this device, none starts.
  // otto/mamoru#632: a tap that only opens a form or prepares (its code is awaited inside) is not held off for its code.
  const canStart = can && !!credential
  // The panel mounts with the account-security code here (SecurityPanelHost), so this is off only without a passkey or while busy.
  const canApprove = canStart && !!mod
  const oneSignature = sec.threshold === 1

  /**
   * One step; a result that lands after the panel closed (or a newer step) is dropped. A passkey prompt that was closed or
   * failed opens the passkey dialog (with `retry`, the same step again from its tap) and leaves the item as it was.
   */
  const step = async (item: Run['item'], what: string, fn: (live: () => boolean) => Promise<Flow>, err: (e: unknown) => string = errorText, retry?: () => void, back: Flow = { kind: 'idle' }) => {
    const id = ++gate.current
    const of = now.current.waitingId
    setRun({ item, flow: { kind: 'busy', what } })
    try {
      // fn runs synchronously up to its first await: a passkey prompt inside it starts straight from the tap.
      const next = await fn(() => gate.current === id)
      if (gate.current === id) setRun({ item, flow: next })
    } catch (e) {
      if (gate.current !== id) return
      const p = passkeyProblemOf(e)
      if (p) {
        setRun({ item, flow: back })
        setProblem({ problem: p, of, item, ...(retry ? { retry } : {}) })
      } else setRun({ item, flow: { kind: 'error', text: err(e) } })
    }
  }
  const finished = (text: string, added?: string): Flow => {
    onChanged()
    return { kind: 'done', text, ...(added ? { added } : {}) }
  }

  const [addedOver, setAddedOver] = useState<string | null>(null)
  /** `before`: the guardians at the tap, so a read that already has the new one ends the wait. */
  const addedGuardian = (text: string, before: string): Flow => {
    setAddedOver(before)
    return finished(text)
  }

  // otto/mamoru#508: what another network of the account still needs for the signer on Base. Kept apart from the step on screen:
  // a tap on another item, or a step of it that ends later, does not lose it.
  const [behind, setBehind] = useState<Flow | null>(null)
  // Two asks can be on their way at once: only the newest one says what is behind.
  const asks = useRef(0)
  /** A network known to be behind, or a step after it that failed: kept with what it goes back to, and it answers any look on its way. */
  const heldBack = (text: string, after?: After): Flow => {
    asks.current++
    looked.current = true
    setLookedDone(true)
    const flow: Flow = { kind: 'error', text, follow: true, ...(after ? { after } : {}) }
    setBehind(flow)
    return flow
  }
  /** An add the Worker refused because another network is behind: that one first, with its own way on. */
  const orBehind = async (after: After, fn: () => Promise<Flow>): Promise<Flow> => {
    try {
      return await fn()
    } catch (e) {
      if (!(e instanceof ApiRequestError && (e.code === 'BACKUP_FOLLOWERS_BEHIND' || e.code === 'BACKUP_FOLLOW_PENDING'))) throw e
      const flow = heldBack(e.message, after)
      onChanged()
      return flow
    }
  }

  const addWallet = (w: InjectedWallet) => mod && address && step('signer', securityCopy.waitingWallet, () => orBehind('offer', async () => ({ kind: 'ready', ready: await mod.prepareWalletAdd(api, accountKey, address, w.provider) })), walletError)
  // otto/mamoru#593: no injected wallet (a phone): the WalletConnect picker, then the same challenge and add as above.
  const addWalletConnect = (projectId: string) =>
    mod &&
    address &&
    step(
      'signer',
      securityCopy.waitingWalletApp,
      (live) =>
        orBehind('offer', async () => {
          const provider = await connectWithWalletConnect(projectId)
          // Closed, or another account, while the picker was up: no challenge is asked for it.
          if (!live()) return { kind: 'idle' }
          return { kind: 'ready', ready: await mod.prepareWalletAdd(api, accountKey, address, provider) }
        }),
      walletError,
    )
  const addPasskey = (): unknown =>
    mod && address && step('signer', securityCopy.creatingPasskey, async () => ({ kind: 'created', created: await mod.createSecondPasskey(api, accountKey, address, onBeta()) }), errorText, addPasskey)
  const confirmPasskey = (created: CreatedPasskey): unknown =>
    mod &&
    address &&
    step('signer', securityCopy.waitingPasskey, () => orBehind(created.second, async () => ({ kind: 'ready', ready: await mod.prepareSecondPasskeyAdd(api, accountKey, address, created) })), errorText, () => confirmPasskey(created), { kind: 'created', created })
  const approve = (ready: ReadyAdd): unknown =>
    mod &&
    address &&
    step(
      'signer',
      securityCopy.waitingPasskey,
      () =>
        orBehind(ready.second ?? 'offer', async () => {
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
        }),
      errorText,
      () => approve(ready),
      { kind: 'ready', ready },
    )
  /**
   * otto/mamoru#508: after Base, the same signer on each other Safe of the account (one passkey approval each, its own
   * tap). Done only when none is left; a network that fails says so and keeps a way to try again.
   */
  const askFollow = async (m: Lib, home: Address, after?: After): Promise<Flow | null> => {
    const ask = ++asks.current
    // Any ask answers the one the panel makes when it opens.
    looked.current = true
    const back = after ? { after } : {}
    let flow: Flow | null
    try {
      const next = await Promise.race([m.nextFollow(api, accountKey, home), new Promise<never>((_, no) => setTimeout(() => no(new Error('no answer')), FOLLOW_LIMIT_MS))])
      flow = next ? { kind: 'follow-ready', follow: next, ...back } : null
    } catch (e) {
      flow = { kind: 'error', text: e instanceof Error && e.message === securityCopy.followPending ? securityCopy.followPending : after ? securityCopy.followUnread : securityCopy.followFailed, follow: true, ...back }
    }
    if (asks.current === ask) {
      setBehind(flow)
      setLookedDone(true)
    }
    return flow
  }
  const followOrDone = async (m: Lib, home: Address, doneText: string = securityCopy.added, added?: string): Promise<Flow> => {
    const left = await askFollow(m, home)
    if (left?.kind === 'error') onChanged()
    return left ?? finished(doneText, added)
  }
  /** Nothing is left on any network: back to what the step was at, with a new challenge for a passkey that was left waiting. */
  const backTo = async (m: Lib, after: After, said?: string): Promise<Flow> => {
    if (after === 'offer') return { kind: 'idle', ...(said ? { said } : {}) }
    try {
      return { kind: 'created', created: await m.challengeAgain(api, accountKey, after) }
    } catch (e) {
      return heldBack(errorText(e), after)
    }
  }
  const approveTheFollow = (f: ReadyFollow, after?: After): unknown =>
    mod &&
    address &&
    step(
      'signer',
      securityCopy.waitingPasskey,
      async () => {
        try {
          await mod.approveFollow(api, accountKey, address, f, credential)
        } catch (e) {
          if (passkeyProblemOf(e)) throw e
          return heldBack(errorText(e), after)
        }
        if (!after) return followOrDone(mod, address)
        const left = await askFollow(mod, address, after)
        onChanged()
        return left ?? backTo(mod, after, securityCopy.followed(f.network))
      },
      errorText,
      () => approveTheFollow(f, after),
      { kind: 'follow-ready', follow: f, ...(after ? { after } : {}) },
    )
  // With nothing added by this panel and nothing left to do, the step goes back to what it offers: it does not say "added".
  const checkFollow = (after?: After) => mod && address && step('signer', securityCopy.preparing, async () => (after ? ((await askFollow(mod, address, after)) ?? backTo(mod, after)) : followOrDone(mod, address)))
  // otto/mamoru#508: an account whose signer is on Base and not yet on another network (an approval left, a network that
  // failed) sees that approval when the panel opens, or that it could not be asked. Asked once per open.
  const looked = useRef(false)
  // Until that look ends no other signer is offered: the approval it may bring would take the place of the buttons.
  const [lookedDone, setLookedDone] = useState(false)
  const looks = (sec.secondSigner || !!sec.partial) && !!address && act && !!credential
  // An add on its way asks by itself once it is on Base.
  const adding = run?.item === 'signer' && ['busy', 'ready', 'created', 'unrecorded'].includes(run.flow.kind)
  const looking = looks && !lookedDone
  useEffect(() => {
    if (looked.current || !looks || !mod || !address || adding) return
    void askFollow(mod, address, 'offer')
  }, [looks, mod, address, adding])
  const record = (second: Pick<SecondPasskey, 'credentialId' | 'x' | 'y'>): unknown =>
    mod &&
    address &&
    step('signer', securityCopy.preparing, async () => {
      let added: string
      try {
        added = await mod.recordSecondPasskey(api, accountKey, second)
      } catch (e) {
        // Still on the Safe and still kept on this device: the button stays, with what went wrong.
        return { kind: 'unrecorded', second, error: errorText(e) }
      }
      return followOrDone(mod, address, securityCopy.passkeyAdded, added)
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
  /** The cancel of the recovery on screen, not of what a later read says: its module and its end go with the tap. */
  const cancel = (shown: NonNullable<Known['recoveryWaiting']>) => {
    if (!mod || !address) return
    setCancelOf(waitingId)
    return step('cancel', securityCopy.preparing, async () => {
      try {
        return { kind: 'cancel-ready', prepared: await mod.prepareCancel(api, accountKey, address, { module: shown.module, due: shown.executeAfter }) }
      } catch (e) {
        // It may be another one by now: the screen is read again.
        onChanged()
        throw e
      }
    })
  }
  /** `of`: the recovery it was prepared for. With another one on screen by now, or none, nothing asks the passkey. */
  const approveTheCancel = (prepared: ReadyCancel, of = now.current.waitingId): unknown =>
    mod &&
    address &&
    of === now.current.waitingId &&
    step(
      'cancel',
      securityCopy.waitingPasskey,
      async () => {
        await mod.approveCancel(api, accountKey, address, prepared, credential)
        return finished(securityCopy.cancelled)
      },
      (e) => {
        // It may be over by now, or another one may wait: the screen is read again.
        onChanged()
        return errorText(e)
      },
      () => approveTheCancel(prepared, of),
      { kind: 'cancel-ready', prepared },
    )
  const checkSafe = () =>
    address &&
    step(
      'safe',
      securityCopy.checkingSafe,
      async (live) => {
        const g = await inTime(loadGuardianLib())
        setGlib(g)
        // Left (closed, another step, another account) while the code came: nothing is asked of the API.
        if (!live()) return { kind: 'idle' }
        return { kind: 'guardian-ready', ready: g.alongWith(await g.prepareSafeGuardian(accountKey, address, safeInput), facts.on) }
      },
      guardianError,
    )
  /** The account changed since a set-up was read: it is read again, and what was prepared is not approved. */
  const guardianError = (e: unknown) => {
    onChanged()
    return sentence(errorText(e))
  }
  /** A step of the file, which shows its own error: when it fails the account is read again too. */
  const rereads = async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      onChanged()
      throw e
    }
  }
  /** Right before the passkey: the account still takes this set-up, with the guardians that are on it now. */
  const stillGood = (g: Pick<typeof import('../lib/guardian.ts'), 'alongWith'>, ready: ReadyGuardian, team = false) => {
    if (!now.current.canAdd || (team && now.current.offered !== ready.guardian.toLowerCase())) throw new Error(securityCopy.changed)
    g.alongWith(ready, now.current.on)
  }
  const shownWait = facts.waitDays === 'new' ? daysOf(glib?.newSetUpWait()) : facts.waitDays
  /** What an approval does to the wait: a new one when the account moves to it, else the one of the set-up. */
  const waitNote = (ready: SetupChecked) => {
    const days = daysOf(ready.waitSeconds)
    return days === null ? null : ready.from ? securityCopy.waitMoves(shownWait, days) : securityCopy.wait(days)
  }
  /** The guardians an approval puts on the account that nobody asked for: the ones that move with it. */
  const staysOf = (ready: SetupChecked) => ready.adds.filter((g) => !g.asked).map((g) => securityCopy.stays(facts.team?.on && facts.team.address?.toLowerCase() === g.address.toLowerCase() ? securityCopy.team : g.address))
  const approveSafe = (ready: ReadyGuardian): unknown =>
    address &&
    credential &&
    glib &&
    step(
      'safe',
      securityCopy.waitingPasskey,
      async () => {
        stillGood(glib, ready)
        const before = now.current.on.join()
        await glib.approveGuardianSetup(accountKey, address, ready, credential)
        setSafeOpen(false)
        return addedGuardian(securityCopy.safeAdded, before)
      },
      guardianError,
      () => approveSafe(ready),
      { kind: 'guardian-ready', ready },
    )

  const addTeam = () => {
    const team = facts.team?.address
    return (
      address &&
      team &&
      step(
        'team',
        securityCopy.preparing,
        async (live) => {
          const g = await inTime(loadGuardianLib())
          setGlib(g)
          if (!live()) return { kind: 'idle' }
          return { kind: 'guardian-ready', ready: g.alongWith(await g.prepareTeamGuardian(accountKey, address, team), facts.on) }
        },
        guardianError,
      )
    )
  }
  const approveTeam = (ready: ReadyGuardian): unknown =>
    address &&
    credential &&
    glib &&
    step(
      'team',
      securityCopy.waitingPasskey,
      async () => {
        stillGood(glib, ready, true)
        const before = now.current.on.join()
        await glib.approveGuardianSetup(accountKey, address, ready, credential)
        return addedGuardian(securityCopy.teamAdded, before)
      },
      guardianError,
      () => approveTeam(ready),
      { kind: 'guardian-ready', ready },
    )

  // A new passkey created on this device, on the Safe now, that the Worker has not recorded (a write that failed, then a
  // reload): the panel offers to finish it.
  const pending = mod?.pendingPasskeys(accountKey).find((p) => sec.unusableOwners.includes(p.proxy.toLowerCase()))
  const stranded: Extract<Flow, { kind: 'unrecorded' }> | null = pending ? { kind: 'unrecorded', second: pending } : null
  const flowOf = (item: Run['item']): Flow => {
    const own: Flow = run?.item === item ? run.flow : { kind: 'idle' }
    if (item !== 'signer') return own
    // Nothing under way: a passkey left to record first (recording asks the other networks too), then what another network needs.
    if (own.kind === 'idle') return stranded ?? behind ?? own
    if (own.kind !== 'error' || own.follow) return own
    return stranded ? { ...stranded, error: own.text } : (behind ?? own)
  }
  const fileFlow = flowOf('file')
  const safeFlow = flowOf('safe')
  const teamFlow = flowOf('team')
  // One at a time: the file's end, the owner's own Safe, or the team.
  // One that is ready and that the account does not take any more is dropped: what is on it now is shown instead.
  const guardianFlow = [teamFlow, safeFlow, fileFlow].find((f) => f.kind !== 'idle' && (f.kind !== 'guardian-ready' || (canAdd && (f !== teamFlow || offered === f.ready.guardian.toLowerCase())))) ?? ({ kind: 'idle' } as Flow)
  // Added, and the account not read again yet: nothing else is started from a list without it.
  const settling = guardianFlow.kind === 'done' && addedOver === facts.on.join()
  const signerFlow = passkeyAddedFlow(flowOf('signer'), sec)
  // Of the recovery it was started for, and of no other that takes its place on screen: neither its approval nor its "cancelled".
  const cancelFlow: Flow = cancelOf === waitingId ? flowOf('cancel') : { kind: 'idle' }
  // A prompt that was closed is about what was on screen then, and does not come back with it.
  const stale = !!problem && (problem.of !== waitingId || ((problem.item === 'team' || problem.item === 'safe') && !canAdd))
  const shownProblem = stale ? null : problem
  useEffect(() => {
    if (stale) setProblem(null)
  }, [stale])
  // The file's steps end when the account stops taking one, and it says so: they do not come back by themselves.
  useEffect(() => {
    if (!fileSetup || canAdd) return
    setFileSetup(false)
    setRun({ item: 'file', flow: { kind: 'error', text: securityCopy.changed } })
  }, [fileSetup, canAdd])
  const dialog = <PasskeyProblemDialog problem={shownProblem?.problem ?? null} onClose={() => setProblem(null)} {...(shownProblem?.retry ? { onRetry: shownProblem.retry } : {})} />

  // ---- which step is in view: the first still open, then the next one a moment after a step is done.
  const [at, setAt] = useState<SecurityItem['id']>(first ?? nextStep(sec))
  const [back, setBack] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const goTo = (id: SecurityItem['id']) => {
    leaving.current = false
    setBack(SECURITY_STEPS.indexOf(id) < SECURITY_STEPS.indexOf(at))
    setAt(id)
  }
  const doneKey = SECURITY_STEPS.map((id) => Number(isDone(sec, id))).join('')
  const seenDone = useRef(doneKey)
  // The step just done, until its own work ends (its signer on another network still to approve, a passkey to finish).
  const leaving = useRef(false)
  const openWork = run !== null && run.flow.kind !== 'idle' && run.flow.kind !== 'done'
  const fixed = sec.reason === 'held-by-others' || sec.reason === 'unknown-module' || !!sec.recoveryWaiting
  useEffect(() => {
    if (seenDone.current !== doneKey) {
      const i = SECURITY_STEPS.indexOf(at)
      leaving.current = seenDone.current[i] === '0' && doneKey[i] === '1'
      seenDone.current = doneKey
    }
    if (!leaving.current || openWork || fixed) return
    // The button that had the focus is gone: the reader's place stays on the step's title.
    const title = () => root.current?.querySelector<HTMLElement>('[data-step-title]')
    if (document.activeElement === document.body) title()?.focus({ preventScroll: true })
    const next = nextStep(sec)
    if (isDone(sec, next)) return void (leaving.current = false)
    const t = setTimeout(() => {
      leaving.current = false
      // Only for a reader still on the step that goes: one who moved on to another control stays there.
      const here = document.activeElement
      const follows = here === document.body || (here instanceof HTMLElement && here.closest('.ink-step') !== null)
      setBack(false)
      setAt(next)
      if (follows) requestAnimationFrame(() => title()?.focus({ preventScroll: true }))
    }, 1100)
    return () => clearTimeout(t)
  }, [doneKey, openWork, at, fixed])

  // Held by others, or a recovery started while it was open: the steps are no buttons any more, and one may have had the focus.
  useEffect(() => {
    if (fixed && document.activeElement === document.body) root.current?.querySelector<HTMLElement>('[data-title]')?.focus({ preventScroll: true })
  }, [fixed])

  if (fileSetup && address && credential && canAdd) {
    const safe = address
    return (
      <div className="ink-sheet" data-ink-sheet="" data-plain="" data-testid="security-file-setup">
        <header>
          <h2 className="ink-title" tabIndex={-1} data-title="">
            {securityCopy.file}
          </h2>
          {onClose ? (
            <button type="button" className="ink-x" onClick={onClose} aria-label="Close">
              <CloseMark />
            </button>
          ) : null}
        </header>
        <div className="ink-body">
          <SecondWayIn
            credentialId={credential}
            onCreated={() => undefined}
            existing={{
              approveBody: securityCopy.fileApprove,
              onBack: () => setFileSetup(false),
              prepare: async (file, password) => {
                const id = gate.current
                const g = await inTime(loadGuardianLib())
                // The panel was closed, or it is another account's by now: nothing is prepared.
                if (gate.current !== id) throw new Error(securityCopy.changed)
                const ready = await rereads(async () => g.alongWith(await g.prepareGuardianSetup(accountKey, safe, file, password), now.current.on))
                return {
                  expiresAt: ready.prepared.expiresAt,
                  // Said before the prompt, as for the team: how long it waits, and what moves with it.
                  notes: [waitNote(ready), ...staysOf(ready)].filter((n): n is string => !!n),
                  sign: async () => {
                    const signature = await rereads(async () => {
                      stillGood(g, ready)
                      return g.signGuardianSetup(safe, ready, credential)
                    })
                    return {
                      expiresAt: ready.prepared.expiresAt,
                      send: async () => {
                        const before = now.current.on.join()
                        await rereads(async () => {
                          stillGood(g, ready)
                          await g.sendAndConfirm(accountKey, ready, signature)
                        })
                        setFileSetup(false)
                        setRun({ item: 'file', flow: addedGuardian(securityCopy.fileAdded, before) })
                      },
                    }
                  },
                }
              },
            }}
          />
        </div>
      </div>
    )
  }

  // Nothing here to sign: the owners are not this account's, or a module nobody can vouch for acts on it.
  const held = sec.reason === 'held-by-others' || sec.reason === 'unknown-module'
  const steps: InkStep[] = SECURITY_STEPS.map((id) => ({ id, name: securityCopy.short[id], label: sec.items.length ? `${stepTitle[id]}, ${(isDone(sec, id) ? securityCopy.set : securityCopy.missing).toLowerCase()}` : stepTitle[id], done: isDone(sec, id) }))
  const complete = steps.every((s) => s.done)
  // One that is on and does not pass its checks is listed without the word.
  const counted = sec.recoveryFile || facts.checked
  const missing = !isDone(sec, at)
  const then = levelWith(sec, at)
  const lifts = missing && then > sec.level ? securityCopy.lifts(securityCopy.levels[then]) : undefined
  // Out of order: the ink fills now, the level's name waits for what the rule asks.
  const early = at === 'passkey-backup' && !lifts && sec.level < 2 && sec.reason !== 'unknown-guardian' ? securityCopy.early(!sec.secondSigner && !sec.recoveryFile ? securityCopy.needEither : !sec.secondSigner ? securityCopy.needSigner : securityCopy.needRecovery) : null
  const approveButton = (onClick: () => unknown, testid: string) => (
    <div className="ink-acts">
      <button type="button" className="ink-act" disabled={!canApprove} onClick={() => void onClick()} data-testid={testid}>
        {securityCopy.approve}
      </button>
    </div>
  )
  // The same signer on another network of the account: one approval each, whether it counts already or not.
  const follow = signerFlow.kind === 'follow-ready' ? (
    <>
      <p>{securityCopy.approveFollow(shortAddress(signerFlow.follow.prepared.backup), signerFlow.follow.network)}</p>
      {approveButton(() => approveTheFollow(signerFlow.follow, signerFlow.after), 'security-follow-approve')}
    </>
  ) : null

  const detail = held ? (
    <section className="ink-step" data-testid="security-held">
      <h3 tabIndex={-1} data-step-title="">
        {sec.reason === 'unknown-module' ? securityCopy.moduleTitle : securityCopy.heldTitle}
      </h3>
      <div className="ink-flow">
        <a className="ink-lk" href="/help">
          {securityCopy.support}
        </a>
      </div>
    </section>
  ) : sec.recoveryWaiting ? (
    <section className="ink-step" data-testid="security-item-recovery-waiting">
      <h3 className="ink-err-title" tabIndex={-1} data-step-title="">
        {securityCopy.waiting}
      </h3>
      <p className="ink-sub">{securityCopy.waitingSub(whenOf(sec.recoveryWaiting.executeAfter))}</p>
      {facts.notAll ? (
        <p className="ink-note" data-testid="security-waiting-not-all">
          {securityCopy.waitingNotAll}
        </p>
      ) : null}
      <div className="ink-flow">
        {cancelFlow.kind === 'cancel-ready' ? (
          <>
            <p>{securityCopy.approveCancel}</p>
            {approveButton(() => approveTheCancel(cancelFlow.prepared), 'security-cancel-approve')}
          </>
        ) : cancelFlow.kind === 'done' ? null : (
          <div className="ink-acts">
            <button type="button" className="ink-act" data-red="" disabled={!canApprove} onClick={() => void cancel(sec.recoveryWaiting!)} data-testid="security-cancel">
              {securityCopy.cancelRecovery}
            </button>
          </div>
        )}
        <FlowLine flow={cancelFlow} />
      </div>
    </section>
  ) : at === 'passkey' ? (
    <Step key={at} id={at} back={back} title={securityCopy.passkey} done={!missing} sub={securityCopy.passkeySub} />
  ) : at === 'second-signer' ? (
    <Step key={at} id={at} back={back} title={securityCopy.signer} done={sec.secondSigner} lifts={lifts} sub={sec.secondSigner ? securityCopy.signerDone : securityCopy.signerMissing}>
      {!sec.secondSigner && sec.unusable > 0 ? (
        <p className="ink-note" data-testid="security-passkey-pending">
          {securityCopy.passkeyPending}: {passkeyPendingText(sec.partial)}
        </p>
      ) : null}
      <div className="ink-flow">
        {signerFlow.kind === 'error' && signerFlow.follow ? (
          // Before any other signer: the Worker takes no new one while a network of the account is behind.
          <div className="ink-acts">
            <button type="button" className="ink-alt" disabled={!can || !mod} onClick={() => void checkFollow(signerFlow.after)} data-testid="security-follow-retry">
              {securityCopy.retry}
            </button>
          </div>
        ) : follow ? (
          follow
        ) : !oneSignature ? (
          sec.secondSigner ? null : (
            <p className="ink-note" data-testid="security-threshold-off">
              {securityCopy.thresholdOff}
            </p>
          )
        ) : signerFlow.kind === 'ready' ? (
          <>
            <p>{signerFlow.ready.kind === 'passkey' ? securityCopy.approvePasskey : securityCopy.approveAdd(shortAddress(signerFlow.ready.backup))}</p>
            {approveButton(() => approve(signerFlow.ready), 'security-approve')}
          </>
        ) : signerFlow.kind === 'unrecorded' ? (
          <>
            <p>{securityCopy.passkeyNotKept}</p>
            {signerFlow.error ? (
              <p className="ink-err" role="alert">
                {signerFlow.error}
              </p>
            ) : null}
            <div className="ink-acts">
              <button type="button" className="ink-act" disabled={!can || !mod} onClick={() => void record(signerFlow.second)} data-testid="security-record-passkey">
                {securityCopy.finishPasskey}
              </button>
            </div>
          </>
        ) : signerFlow.kind === 'created' ? (
          <>
            <p>{securityCopy.confirmPasskeyBody}</p>
            <div className="ink-acts">
              <button type="button" className="ink-act" disabled={!canApprove} onClick={() => void confirmPasskey(signerFlow.created)} data-testid="security-confirm-passkey">
                {securityCopy.confirmPasskey}
              </button>
            </div>
          </>
        ) : signerFlow.kind === 'done' || signerFlow.kind === 'busy' ? null : looking ? (
          <Waiting>{securityCopy.readingAccount}</Waiting>
        ) : (
          <>
            {sec.secondSigner && (wallets.length || !sec.unusable) ? (
              <p className="ink-note" data-testid="security-another-signer">
                {securityCopy.signerMore}
              </p>
            ) : null}
            <div className="ink-acts">
              {/* With no wallet to add on this browser, the passkey leads. */}
              {wallets.map((c, i) =>
                c.kind === 'walletconnect' ? (
                  <button key="walletconnect" type="button" className={i ? 'ink-alt' : 'ink-act'} disabled={!canApprove} onClick={() => void addWalletConnect(c.projectId)} data-testid="security-add-wallet">
                    {securityCopy.addWallet}
                  </button>
                ) : (
                  <button key={c.wallet.id} type="button" className={i ? 'ink-alt' : 'ink-act'} disabled={!canApprove} onClick={() => void addWallet(c.wallet)} data-testid="security-add-wallet">
                    {wallets.length === 1 ? securityCopy.addWallet : securityCopy.addWalletNamed(c.wallet.name)}
                  </button>
                ),
              )}
              {sec.unusable > 0 ? null : (
                <button type="button" className={wallets.length ? 'ink-alt' : 'ink-act'} disabled={!canApprove} onClick={() => void addPasskey()} data-testid="security-add-passkey">
                  {securityCopy.addPasskey}
                </button>
              )}
            </div>
          </>
        )}
        {oneSignature && !looking && wallets.length === 0 && signerFlow.kind === 'idle' ? <p className="ink-note">{sec.unusable > 0 ? securityCopy.noWalletOnly : securityCopy.noWallet}</p> : null}
        <FlowLine flow={signerFlow} />
      </div>
    </Step>
  ) : at === 'recovery-file' ? (
    <Step key={at} id={at} back={back} title={securityCopy.recovery} done={sec.recoveryFile} lifts={canAdd ? lifts : undefined} sub={securityCopy.recoverySub(guardianFlow.kind === 'guardian-ready' ? daysOf(guardianFlow.ready.waitSeconds) : shownWait)}>
      {!fileOffered && !facts.found.length && !facts.own && !facts.team?.on ? (
        <p className="ink-note" data-testid="security-file-off">
          {securityCopy.fileOff}
        </p>
      ) : guardianFlow.kind === 'guardian-ready' ? (
        <div className="ink-flow">
          <p>{teamFlow.kind === 'guardian-ready' ? securityCopy.approveTeam(guardianFlow.ready.guardian) : securityCopy.approveSafe(guardianFlow.ready.guardian)}</p>
          {/* Every guardian the approval puts on the account is said before the prompt, the ones that move with it too. */}
          {[guardianFlow.ready.from ? waitNote(guardianFlow.ready) : null, ...staysOf(guardianFlow.ready)].filter(Boolean).map((n) => (
            <p key={n} className="ink-note">
              {n}
            </p>
          ))}
          {approveButton(() => (teamFlow.kind === 'guardian-ready' ? approveTeam(guardianFlow.ready) : approveSafe(guardianFlow.ready)), teamFlow.kind === 'guardian-ready' ? 'security-team-approve' : 'security-safe-approve')}
        </div>
      ) : guardianFlow.kind === 'busy' ? null : (
        <div className="ink-ways">
          {facts.found.map((g) => (
            <div key={g} className="ink-way" data-testid="security-found-guardian">
              <div>
                <h4>{securityCopy.found}</h4>
                <p>{securityCopy.foundSub(shortAddress(g))}</p>
              </div>
            </div>
          ))}
          {facts.own ? (
            <div className="ink-way" data-testid="security-own-recovery">
              <div>
                <h4>{securityCopy.ownOn}</h4>
                <p>{shortAddress(facts.own)}</p>
              </div>
              {counted ? <span className="ink-on">{securityCopy.on}</span> : null}
            </div>
          ) : canAdd ? (
            <div className="ink-way">
              <div>
                <h4>{securityCopy.file}</h4>
                <p>{securityCopy.fileSub}</p>
              </div>
              <button type="button" className="ink-act ink-sm" disabled={!canStart || settling} onClick={() => setFileSetup(true)} data-testid="security-set-up-file">
                {securityCopy.setUpFile}
              </button>
            </div>
          ) : null}
          {facts.team && (facts.team.on || canAdd) ? (
            <div className="ink-way" data-testid="security-team">
              <div>
                <h4>
                  {securityCopy.team}
                  {facts.team.on ? null : <small> {securityCopy.optional}</small>}
                </h4>
                <p>{securityCopy.teamSub}</p>
              </div>
              {facts.team.on ? (
                // On the account and not counted (a guardian that no longer passes its checks): the level says it.
                counted ? <span className="ink-on">{securityCopy.on}</span> : null
              ) : (
                <button type="button" className="ink-alt ink-sm" disabled={!canStart || settling} aria-label={securityCopy.teamAddName} onClick={() => void addTeam()} data-testid="security-add-team">
                  {securityCopy.teamAdd}
                </button>
              )}
            </div>
          ) : null}
          {!canAdd || facts.own || facts.team?.on ? null : (
            <div className="ink-more">
              <button type="button" className="ink-lk" disabled={!canStart || settling} aria-expanded={safeOpen} onClick={() => setSafeOpen((o) => !o)} data-testid="security-use-safe">
                {securityCopy.advanced}
              </button>
              {safeOpen ? (
                <form
                  className="ink-field"
                  ref={intoView}
                  onSubmit={(e) => {
                    e.preventDefault()
                    void checkSafe()
                  }}
                >
                  <label htmlFor="sec-safe">{securityCopy.safeLabel}</label>
                  <p className="ink-note">{securityCopy.safeIntro}</p>
                  <div className="ink-row">
                    <input id="sec-safe" type="text" inputMode="text" autoComplete="off" spellCheck={false} placeholder="0x…" value={safeInput} onChange={(e) => setSafeInput(e.target.value)} data-testid="security-safe-input" />
                    <button type="submit" className="ink-alt ink-sm" disabled={!canStart || settling || safeInput.trim().length < 42} data-testid="security-safe-check">
                      {securityCopy.safeCheck}
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          )}
        </div>
      )}
      {guardianFlow.kind === 'busy' || guardianFlow.kind === 'error' || guardianFlow.kind === 'done' ? (
        <div className="ink-flow">
          <FlowLine flow={guardianFlow} />
        </div>
      ) : null}
    </Step>
  ) : (
    <Step key={at} id={at} back={back} title={securityCopy.backup} done={sec.passkeyBackup} lifts={lifts} sub={securityCopy.backupSub}>
      <label className="ink-tick">
        <input type="checkbox" checked={sec.passkeyBackup} disabled={!act || backupBusy || (!sec.passkeyBackup && !session?.passkeyRef)} onChange={(e) => void setBackup(e.target.checked)} data-testid="security-backup-tick" />
        <i aria-hidden="true">
          <CheckMark />
        </i>
        {securityCopy.backupTick}
      </label>
      {backupError ? (
        <p className="ink-err ink-note" role="alert">
          {backupError}
        </p>
      ) : null}
      <PasskeyBackupHelp label={securityCopy.help} />
      {early ? <p className="ink-note">{early}</p> : null}
    </Step>
  )

  return (
    <div className="ink-sheet" ref={root} data-ink-sheet="" data-testid="security-panel" data-level={sec.level}>
      <InkHead title={securityCopy.title} onClose={onClose} heading={securityCopy.levels[sec.level]} why={securityCopy.why[sec.reason]} headingTestid="security-level" risk={held || !!sec.recoveryWaiting} wash={!!sec.recoveryWaiting} seal steps={steps} {...(held || sec.recoveryWaiting ? {} : { at, onPick: (id: string) => goTo(id as SecurityItem['id']) })} />
      <div className="ink-body">
        {act && !credential ? (
          <p className="ink-note ink-warn" data-testid="security-no-credential">
            {securityCopy.noCredential}
          </p>
        ) : null}
        {detail}
      </div>
      <footer className="ink-foot">
        <span>{securityCopy.foot}</span>
        {onClose ? (
          <button type="button" className="ink-lk" onClick={onClose} data-testid="security-not-now">
            {complete && !sec.recoveryWaiting ? securityCopy.done : securityCopy.notNow}
          </button>
        ) : null}
      </footer>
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
  // otto/mamoru#632: the body mounts once the code its buttons run is here, so none is drawn off to wake up by itself. An /ops view
  // has no action to wait for.
  const code = useSigningCode(open && !readOnly)
  const sec = read.sec
  const changed = () => {
    void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
    void qc.invalidateQueries({ queryKey: queryKeys.session })
  }
  return (
    <Modal open={open} onClose={closeSecurityPanel} title={securityCopy.title} sheet={sec?.known === true}>
      {sec?.known && !readOnly && !code.ready ? (
        code.failed ? (
          <div className="grid gap-3" data-testid="security-code-failed">
            <p className="m-0">{signingCodeFailed}</p>
            <div>
              <button type="button" className="chipbtn" onClick={() => location.reload()}>
                {securityCopy.reload}
              </button>
            </div>
          </div>
        ) : (
          <Waiting>{securityCopy.loadingCode}</Waiting>
        )
      ) : sec?.known ? (
        // Keyed: what one account prepared, asked or left open never shows under another (as the signers list).
        <SecurityPanelBody key={`${accountKey}:${address?.toLowerCase() ?? ''}`} sec={sec} facts={read.facts} accountKey={accountKey} address={address} act={!readOnly} wallets={wallets} walletConnect={walletConnect} onChanged={changed} onClose={closeSecurityPanel} />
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
      {sec?.known ? <SecurityGauge sec={sec} /> : null}
      <button type="button" className="chipbtn sec-review sec-open" onClick={onOpen} data-testid="settings-security">
        {securityCopy.review}
      </button>
    </>
  )
}
