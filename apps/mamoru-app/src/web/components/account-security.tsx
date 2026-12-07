// otto/mamoru#493, behind the /ops flag account_security: how secure and recoverable the account is, and the way to fix it.
// The level comes from @mamoru/account/security over the Base Safe's guardian status (read from chain by the operator)
// and the session's recoverySaved; nothing else is assumed. Three places show it: a frame note at level 0 (urgent) and 1
// (softer), the security panel (the app's Modal: gauge, checklist, an action per missing item) and Settings > Security.
// The panel is mounted once, in the top bar; anything opens it with openSecurityPanel().
import type { SessionView } from '@mamoru/domain'
import type { Address } from '@mamoru/domain'
import { useKitCopy } from '../lib/kit-copy.ts'
import { accountSecurity, securityNotice, type AccountSecurity, type SecurityReason } from '@mamoru/account/security'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import type { ReadyAdd } from '../lib/account-security.ts'
import { downloadJson, kitFilename } from '../lib/download.ts'
import type { GuardianToSign } from '../lib/guardian.ts'
import { errorText } from '../lib/owner-flow.ts'
import { shortAddress } from '../lib/passkey.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { useInjectedWallets, type InjectedWallet } from '../lib/wallets.ts'
import { Modal, Waiting } from './ui.tsx'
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
    'no-second-signer': 'Your recovery file can recover the account. Add a second signer too.',
    'no-recovery-file': 'Two ways to sign. A recovery file would add a way back if both are lost.',
    'no-kit': 'Two ways to sign and a recovery file. Save the recovery kit too.',
    complete: 'Two ways to sign, a recovery file, and the recovery kit saved.',
  } satisfies Record<SecurityReason, string>,
  // The frame note.
  noteUrgentKicker: 'At risk',
  noteSoftKicker: 'Security',
  noteUrgent: 'Your account has one way to sign. Add another signer or a recovery method.',
  noteWaiting: 'A recovery of your account is waiting. If you did not start it, cancel it.',
  noteSoft: 'Add one more method to protect your account.',
  review: 'Review',
  // The checklist.
  set: 'Set',
  missing: 'Missing',
  passkey: 'Passkey',
  passkeySub: 'Signs in and approves.',
  signer: 'Second signer',
  signerDone: 'Another signer is on your account.',
  signerMissing: 'Your own wallet, so losing your passkey still leaves a way to sign.',
  thresholdOff: 'Not offered here: your account needs more than one signature to approve.',
  // Same text as lib/account-security.ts NO_CREDENTIAL (kept apart so this file does not load that one).
  noCredential: 'This device does not know your account passkey. Sign in with it on this device first.',
  addWallet: 'Add a wallet',
  addWalletNamed: (name: string) => `Add ${name}`,
  noWallet: 'No browser wallet found.',
  file: 'Recovery file',
  fileDone: 'Can recover your account after a 7-day wait.',
  fileMissing: 'Recovers your account after a 7-day wait that your passkey can cancel.',
  setUpFile: 'Set up recovery file',
  fileOff: 'Not offered for this account yet.',
  fileApprove: 'Last step: your passkey approves adding this recovery file to your account. Withdrawals keep working meanwhile.',
  fileAdded: 'Recovery file added.',
  kit: 'Recovery kit',
  kitDone: 'Saved.',
  kitMissing: 'Lets you reach your account without Mamoru.',
  saveKit: 'Save recovery kit',
  savingKit: 'Saving recovery kit',
  kitSaved: 'Recovery kit saved.',
  kitFailed: 'Could not save the recovery kit. Try again.',
  waiting: 'Recovery waiting',
  waitingSub: (when: string) => `It can finish after ${when}. Your passkey can cancel it until then.`,
  cancelRecovery: 'Cancel recovery',
  cancelled: 'Recovery cancelled.',
  // Steps.
  readingAccount: 'Reading your account',
  waitingWallet: 'Waiting for your wallet',
  preparing: 'Preparing',
  approveAdd: (who: string) => `Approve adding ${who} as a signer.`,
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
export function useAccountSecurity(accountKey: string | undefined, kitSaved: boolean | undefined, address: string | undefined) {
  const api = useApi()
  const q = useQuery({ queryKey: queryKeys.guardianStatus(accountKey ?? ''), queryFn: () => api.guardianStatus(accountKey!), enabled: !!accountKey, staleTime: 60_000, retry: 1 })
  const sec = useMemo<AccountSecurity | undefined>(() => {
    if (!accountKey || !q.data || q.isError) return undefined
    // A status about another chain or another Safe than the session's (or a session without its address) says nothing.
    if (q.data.chainId !== 8453 || !address || q.data.safe.toLowerCase() !== address.toLowerCase()) return { known: false, why: 'not-read' }
    return accountSecurity(q.data, kitSaved)
  }, [accountKey, q.data, q.isError, kitSaved, address])
  return { sec, failed: q.isError, pending: !!accountKey && q.isPending, refetch: q.refetch }
}

// ---- the gauge -------------------------------------------------------------------------------------------------------

export function SecurityGauge({ sec, compact = false }: { sec: Extract<AccountSecurity, { known: true }>; compact?: boolean }) {
  const kitCopy = useKitCopy()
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
      <p className="sec-why">{sec.reason === 'no-kit' ? (kitCopy.secNoKit ?? securityCopy.why[sec.reason]) : securityCopy.why[sec.reason]}</p>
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
        <span className="sec-note-text">{sec.recoveryWaiting ? securityCopy.noteWaiting : urgent ? securityCopy.noteUrgent : securityCopy.noteSoft}</span>
        <button type="button" className="chipbtn" onClick={onOpen} data-testid="security-review">
          {securityCopy.review}
        </button>
      </span>
    </>
  )
}

// ---- the panel -------------------------------------------------------------------------------------------------------

type Flow =
  | { kind: 'idle' }
  | { kind: 'busy'; what: string }
  | { kind: 'ready'; ready: ReadyAdd }
  | { kind: 'cancel-ready'; prepared: GuardianToSign }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string }
type Run = { item: 'signer' | 'kit' | 'cancel' | 'file'; flow: Flow }

const walletError = (e: unknown) => {
  const err = e as { code?: number; cause?: { code?: number } }
  return err?.code === 4001 || err?.cause?.code === 4001 ? securityCopy.walletCancelled : errorText(e)
}

const whenOf = (unixSeconds: string) => {
  const ms = Number(unixSeconds) * 1000
  return Number.isFinite(ms) ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : unixSeconds
}

function Item({ id, title, done, sub, alert = false, children }: { id: string; title: string; done: boolean; sub: string; alert?: boolean; children?: ReactNode }) {
  return (
    <li className="sec-item" data-done={done} data-alert={alert || undefined} data-testid={`security-item-${id}`}>
      <span className="sec-mark" aria-hidden="true">
        {alert ? '!' : '✓'}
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

/** The panel's body for a known account. `act` false (an /ops view, no Safe address): every action is off. */
export function SecurityPanelBody({ sec, accountKey, address, act, wallets, onChanged }: { sec: Extract<AccountSecurity, { known: true }>; accountKey: string; address: Address | undefined; act: boolean; wallets: InjectedWallet[]; onChanged: () => void }) {
  const api = useApi()
  const kitCopy = useKitCopy()
  const qc = useQueryClient()
  const [run, setRun] = useState<Run | null>(null)
  // otto/mamoru#512: the recovery file steps (A2-A4 of the mock, as for a new account), shown in place of the checklist.
  const [fileSetup, setFileSetup] = useState(false)
  // Offered only where Mamoru runs the recovery and warns of one in the app (the Worker refuses otherwise too).
  const session = qc.getQueryData<SessionView>(queryKeys.session)
  const fileOffered = session?.guardianRecovery === true && session?.recoveryAlertBanner === true
  const gate = useRef(0)
  const [mod, setMod] = useState<Lib | null>(null)
  useEffect(() => {
    let live = true
    lib().then(
      (m) => live && setMod(m),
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
  // Every action but the kit is approved by the account's passkey: without its credential on this device, none starts.
  const canSign = can && !!mod && !!credential
  const oneSignature = sec.threshold === 1

  /** One step; a result that lands after the panel closed (or a newer step) is dropped. */
  const step = async (item: Run['item'], what: string, fn: () => Promise<Flow>, err: (e: unknown) => string = errorText) => {
    const id = ++gate.current
    setRun({ item, flow: { kind: 'busy', what } })
    try {
      // fn runs synchronously up to its first await: a passkey prompt inside it starts straight from the tap.
      const next = await fn()
      if (gate.current === id) setRun({ item, flow: next })
    } catch (e) {
      if (gate.current === id) setRun({ item, flow: { kind: 'error', text: err(e) } })
    }
  }
  const finished = (text: string): Flow => {
    onChanged()
    return { kind: 'done', text }
  }

  const addWallet = (w: InjectedWallet) => mod && address && step('signer', securityCopy.waitingWallet, async () => ({ kind: 'ready', ready: await mod.prepareWalletAdd(api, accountKey, address, w.provider) }), walletError)
  const approve = (ready: ReadyAdd) =>
    mod &&
    address &&
    step('signer', securityCopy.waitingPasskey, async () => {
      await mod.approveAdd(api, accountKey, address, ready, credential)
      return finished(securityCopy.added)
    })
  const saveKit = () =>
    step(
      'kit',
      securityCopy.savingKit,
      async () => {
        if (!address) throw new Error(securityCopy.kitFailed)
        downloadJson(kitFilename(address), await api.recoveryKit(accountKey))
        await api.ackRecovery(accountKey)
        await qc.invalidateQueries({ queryKey: queryKeys.session })
        return { kind: 'done', text: securityCopy.kitSaved }
      },
      () => securityCopy.kitFailed,
    )
  const cancel = () => mod && address && step('cancel', securityCopy.preparing, async () => ({ kind: 'cancel-ready', prepared: await mod.prepareCancel(api, accountKey, address) }))
  const approveTheCancel = (prepared: GuardianToSign) =>
    mod &&
    address &&
    step('cancel', securityCopy.waitingPasskey, async () => {
      await mod.approveCancel(api, accountKey, address, prepared, credential)
      return finished(securityCopy.cancelled)
    })

  const flowOf = (item: Run['item']): Flow => (run?.item === item ? run.flow : { kind: 'idle' })
  const fileFlow = flowOf('file')
  const signerFlow = flowOf('signer')
  const cancelFlow = flowOf('cancel')
  const kitFlow = flowOf('kit')
  const item = (id: string) => sec.items.find((i) => i.id === id)?.done === true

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
    <div data-testid="security-panel" data-level={sec.level}>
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
          {sec.secondSigner ? null : (
            <div className="sec-flow">
              {!oneSignature ? (
                <p className="sec-off" data-testid="security-threshold-off">
                  {securityCopy.thresholdOff}
                </p>
              ) : signerFlow.kind === 'ready' ? (
                <>
                  <p className="m-0">{securityCopy.approveAdd(shortAddress(signerFlow.ready.backup))}</p>
                  <div>
                    <button type="button" className="act" disabled={!canSign} onClick={() => void approve(signerFlow.ready)} data-testid="security-approve">
                      {securityCopy.approve}
                    </button>
                  </div>
                </>
              ) : signerFlow.kind === 'done' ? null : (
                <div className="flex flex-wrap items-center gap-2">
                  {wallets.length === 0 ? (
                    <button type="button" className="chipbtn" disabled title={securityCopy.noWallet} data-testid="security-add-wallet">
                      {securityCopy.addWallet}
                    </button>
                  ) : (
                    wallets.map((w) => (
                      <button key={w.id} type="button" className="chipbtn" disabled={!canSign} onClick={() => void addWallet(w)} data-testid="security-add-wallet">
                        {wallets.length === 1 ? securityCopy.addWallet : securityCopy.addWalletNamed(w.name)}
                      </button>
                    ))
                  )}
                </div>
              )}
              {oneSignature && wallets.length === 0 && signerFlow.kind === 'idle' ? <p className="sec-off">{securityCopy.noWallet}</p> : null}
              <FlowLine flow={signerFlow} />
            </div>
          )}
        </Item>
        <Item id="recovery-file" title={securityCopy.file} done={sec.recoveryFile} sub={sec.recoveryFile ? securityCopy.fileDone : securityCopy.fileMissing}>
          {sec.recoveryFile ? null : (
            <div className="sec-acts">
              {fileOffered ? (
                <button type="button" className="chipbtn" disabled={!canSign} onClick={() => setFileSetup(true)} data-testid="security-set-up-file">
                  {securityCopy.setUpFile}
                </button>
              ) : (
                <p className="sec-off" data-testid="security-file-off">
                  {securityCopy.fileOff}
                </p>
              )}
              {fileFlow.kind === 'done' ? <p className="sec-off">{fileFlow.text}</p> : null}
            </div>
          )}
        </Item>
        <Item id="kit" title={securityCopy.kit} done={sec.kitSaved} sub={sec.kitSaved ? (kitCopy.secKitDone ?? securityCopy.kitDone) : (kitCopy.secKitMissing ?? securityCopy.kitMissing)}>
          {sec.kitSaved ? null : (
            <div className="sec-flow">
              {kitFlow.kind === 'done' ? null : (
                <div>
                  <button type="button" className="chipbtn" disabled={!can} onClick={() => void saveKit()} data-testid="security-save-kit">
                    {securityCopy.saveKit}
                  </button>
                </div>
              )}
              <FlowLine flow={kitFlow} />
            </div>
          )}
        </Item>
      </ul>
      <p className="sec-foot">{securityCopy.foot}</p>
    </div>
  )
}

/** The panel in the app's Modal, mounted once (top bar). Reads only while it is open or the note needs it (shared query). */
export function SecurityPanelHost({ accountKey, address, kitSaved, readOnly }: { accountKey: string; address: Address | undefined; kitSaved: boolean | undefined; readOnly: boolean }) {
  const open = usePanelOpen()
  const qc = useQueryClient()
  // Log out unmounts this (no account), another account remounts it: either way the panel starts closed.
  useEffect(() => () => closeSecurityPanel(), [accountKey])
  const wallets = useInjectedWallets()
  const read = useAccountSecurity(open ? accountKey : undefined, kitSaved, address)
  const sec = read.sec
  const changed = () => {
    void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
    void qc.invalidateQueries({ queryKey: queryKeys.session })
  }
  return (
    <Modal open={open} onClose={closeSecurityPanel} title={securityCopy.title}>
      {sec?.known ? (
        <SecurityPanelBody sec={sec} accountKey={accountKey} address={address} act={!readOnly} wallets={wallets} onChanged={changed} />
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
export function SecuritySetting({ accountKey, address, kitSaved, onOpen }: { accountKey: string; address: Address | undefined; kitSaved: boolean | undefined; onOpen: () => void }) {
  const { sec } = useAccountSecurity(accountKey, kitSaved, address)
  return (
    <>
      {sec?.known ? <SecurityGauge sec={sec} compact /> : null}
      <button type="button" className="chipbtn sec-open" onClick={onOpen} data-testid="settings-security">
        {securityCopy.review}
      </button>
    </>
  )
}
