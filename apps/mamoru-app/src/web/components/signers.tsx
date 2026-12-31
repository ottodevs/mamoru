// otto/mamoru#594: Settings > Security > Signers. Every signer of the account (the passkey that signs in, a second
// passkey, a wallet, the recovery file) read from the Base Safe, and the way to remove one. Nothing sensitive happens in
// one tap: a removal the account rule would not allow is refused here with the reason and a way to add a signer first;
// an allowed one opens a dialog that says what changes and what the account keeps, and goes on only once the owner types
// REMOVE. Then the account's passkey approves it on Base and, one approval each, on the account's other networks: the steps
// of components/approval-steps.tsx, which go on when the dialog is closed and are here to continue (otto/mamoru#675).
import type { Address } from '@mamoru/domain'
import { FIRST_PASSKEY_SIGNER, passkeyMissingOn, removalVerdict, signersOf, unknownGuardians, type SecurityStatus, type Signer } from '@mamoru/account/security'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import type { SessionView } from '@mamoru/domain'
import { errorText } from '../lib/owner-flow.ts'
import { shortAddress } from '../lib/passkey.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { knowNetworks, leaveRun, networkList, openRun, press, resumeRun, runKept, runKey, startRemoval, unfinished, useSignerRun, type RunDeps, type SignerRun } from '../lib/signer-run.ts'
import type { ReadyRemoval } from '../lib/signers.ts'
import { ApprovalSteps, linesOf, runTitle } from './approval-steps.tsx'
import { passkeyProblemCopy, passkeyProblemOf } from './passkey-problem.tsx'
import { openSecurityPanel, readSignersAgain, recoveryFacts, recoveryOffered, useSignerNetworks } from './account-security.tsx'
import { inTime, loadAccountSecurityLib, loaded, loadSignersLib } from '../lib/signing-code.ts'
import { Modal, Waiting } from './ui.tsx'
import '../signers.css'

type Lib = { signers: typeof import('../lib/signers.ts'); account: typeof import('../lib/account-security.ts') }
const lib = async (): Promise<Lib> => {
  const [signers, account] = await Promise.all([loadSignersLib(), loadAccountSecurityLib()])
  return { signers, account }
}

/** SafeWebAuthnSharedSigner (the same address on every chain): the owner that is the account's passkey. */
export const PASSKEY_SIGNER = FIRST_PASSKEY_SIGNER
/** The word the owner types to confirm a removal. */
export const REMOVE_WORD = 'REMOVE'

export const signersCopy = {
  title: 'Signers',
  primary: 'Your passkey',
  primarySub: 'Signs in and approves. It cannot remove itself.',
  passkey: 'Second passkey',
  first: 'First passkey',
  wallet: 'Wallet',
  signer: 'Other signer',
  // Which of the two it is, the status does not say.
  file: 'Recovery file or Safe',
  found: 'Unknown guardian',
  team: 'Mamoru Team',
  fileSub: (days: number | null) => `Can start a recovery of your account${days === null ? '' : `, which waits ${days} days`}.`,
  signerSub: 'Can approve on its own.',
  unusable: 'Cannot approve in Mamoru yet.',
  unusableOn: (networks: string) => `Cannot approve on ${networks} yet.`,
  remove: 'Remove',
  loading: 'Reading your signers',
  notRead: 'Could not read your signers just now.',
  retry: 'Try again',
  // Refused.
  refusedTitle: 'Add another signer first',
  staysTitle: 'This passkey stays for now',
  addSigner: 'Add a signer',
  close: 'Close',
  // Confirm.
  confirmTitle: (what: string) => `Remove ${what}?`,
  consequenceOwner: (who: string) => `${who} will no longer be able to approve anything on your account, on every network your account uses.`,
  consequenceFile: 'It will no longer be able to recover your account, for you or for anyone who has it.',
  consequenceFound: 'This guardian will no longer be able to start a recovery of your account.',
  consequenceTeam: 'Mamoru Team will no longer be able to start a recovery of your account.',
  keeps: (signers: number, file: boolean) => `After this, your account keeps ${signers === 1 ? 'one way' : `${signers} ways`} to sign${file ? ' and a recovery method' : ''}.`,
  undo: 'To undo it, you add the signer again.',
  typeLabel: `Type ${REMOVE_WORD} to confirm`,
  keep: 'Keep it',
  next: 'Continue',
  // Steps.
  preparing: 'Preparing',
  waitingPasskey: 'Waiting for passkey',
  approveFile: 'Approve removing this recovery method with your passkey.',
  approveTeam: 'Approve removing Mamoru Team with your passkey.',
  approveFound: 'Approve removing this guardian with your passkey.',
  approve: 'Approve with passkey',
  // A change that is not on every network yet: no other one begins.
  leaving: 'Removing a signer',
  adding: 'Adding a signer',
  finishFirst: 'Finish it before you remove a signer.',
  goOn: 'Continue',
  fileRemoved: 'Recovery method removed.',
  teamRemoved: 'Mamoru Team removed.',
  foundRemoved: 'Guardian removed.',
  noCredential: 'This device does not know your account passkey. Sign in with it on this device first.',
}

const labelOf = (s: Signer) => (s.kind === 'recovery-file' ? (s.team ? signersCopy.team : s.found ? signersCopy.found : signersCopy.file) : s.primary ? signersCopy.primary : s.kind === 'passkey' ? (s.address.toLowerCase() === PASSKEY_SIGNER.toLowerCase() ? signersCopy.first : signersCopy.passkey) : s.kind === 'wallet' ? signersCopy.wallet : signersCopy.signer)
// The passkey this device signed in with can be missing on a network too, or not count because one could not be read: both
// come before "signs in and approves".
const subOf = (s: Signer, missing: number[], waitDays: number | null) =>
  s.kind === 'recovery-file' ? signersCopy.fileSub(waitDays) : missing.length ? signersCopy.unusableOn(networkList(missing)) : !s.usable ? signersCopy.unusable : s.primary ? signersCopy.primarySub : signersCopy.signerSub

/**
 * otto/mamoru#613 (spec 018 RC-07): the owner this device's passkey is on Base, from the passkeys the status says approve
 * there; the first passkey when the status names none (only that one signs in). It is the one that signs, so the one that
 * cannot remove itself. Null: this device's passkey is not one of them, so none of the list is called yours.
 */
export function deviceSigner(status: SecurityStatus, credential: string | undefined): string | null {
  if (!status.passkeysOn) return PASSKEY_SIGNER
  const home = status.passkeysOn.find((s) => s.chainId === 8453)
  return home?.passkeys.find((p) => p.credentialId === credential)?.owner.toLowerCase() ?? null
}
const whoOf = (s: Signer) => (s.kind === 'recovery-file' ? (s.team ? signersCopy.team : s.found ? `the guardian ${shortAddress(s.address)}` : 'this recovery method') : `${labelOf(s).toLowerCase()} ${shortAddress(s.address)}`)

type Flow =
  /** `stays`: another signer would not change it. */
  | { kind: 'refused'; text: string; stays: boolean }
  | { kind: 'confirm'; typed: string }
  | { kind: 'busy'; what: string }
  | { kind: 'ready'; ready: ReadyRemoval }
  /** A signer: its approvals, network by network. */
  | { kind: 'steps' }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string }

/** The removals are this list's; an add belongs to the Security panel. An earlier change that a removal waits for goes on here, before it. */
const isRemoval = (run: SignerRun | undefined): run is SignerRun => run?.op === 'remove' || run?.then?.op === 'remove'

/** The list and its removal dialog. `status`: the Base Safe's guardian status (with unusableOwners and ownerKinds). */
export function SignersList({ accountKey, address, status, act, onChanged, guardiansOffered = false }: { /** A file or a Safe can be set up on this account now, so one that is removed can come back. */ guardiansOffered?: boolean; accountKey: string; address: Address | undefined; status: SecurityStatus & { ownerKinds?: Record<string, 'wallet' | 'passkey'> }; act: boolean; onChanged: () => void }) {
  const api = useApi()
  const [target, setTarget] = useState<Signer | null>(null)
  const [flow, setFlow] = useState<Flow | null>(null)
  const [mod, setMod] = useState<Lib | null>(() => {
    const { signers, account } = loaded()
    return signers && account ? { signers, account } : null
  })
  const gate = useRef(0)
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
  const credential = storedCredential(accountKey)
  const me = deviceSigner(status, credential) ?? ''
  const signers = signersOf(status, me, { ...status.ownerKinds, [PASSKEY_SIGNER]: 'passkey' })
  const wait = recoveryFacts(status).waitDays
  const waitDays = typeof wait === 'number' ? wait : null
  const canPutBack = (s: Extract<Signer, { kind: 'recovery-file' }>) => guardiansOffered && !s.team && status.state === 'deployed' && !status.moduleProblem && !status.heldByOthers && !unknownGuardians(status).length
  // otto/mamoru#675: a change under way is the account's, not this dialog's.
  const key = address ? runKey(accountKey, address) : ''
  const change = useSignerRun(key)
  const removing = isRemoval(change) ? change : null
  const networks = useSignerNetworks(accountKey, act && !!address)
  const deps = (m: Lib): RunDeps => ({ api, lib: m.account, removal: m.signers, accountKey, home: address!, credential, beta: false, changed: onChanged })
  const kept = useMemo(() => runKept(accountKey), [accountKey])
  const stillNeeds = kept || !!networks.data?.networks.some((n) => n.state === 'behind' || n.state === 'behind-remove' || n.state === 'pending')
  useEffect(() => {
    if (!networks.data || networks.isFetching) return
    knowNetworks(key, networks.data)
    if (mod && address && act && credential && !change && stillNeeds) resumeRun(deps(mod), networks.data, null)
  }, [networks.data, networks.isFetching, change, !!mod, stillNeeds])
  useLayoutEffect(() => {
    openRun(key)
    return () => leaveRun(key, 'signers')
  }, [key])
  const close = () => {
    gate.current++
    setTarget(null)
    setFlow(null)
    leaveRun(key, 'signers')
  }
  const step = async (what: string, fn: (live: () => boolean) => Promise<Flow>) => {
    const id = ++gate.current
    setFlow({ kind: 'busy', what })
    try {
      const next = await fn(() => gate.current === id)
      if (gate.current === id) setFlow(next)
    } catch (e) {
      const p = passkeyProblemOf(e)
      if (gate.current === id) setFlow({ kind: 'error', text: p ? (p.kind === 'cancelled' ? passkeyProblemCopy.cancelled : passkeyProblemCopy.failedHint) : errorText(e) })
    }
  }
  const finished = (text: string): Flow => {
    onChanged()
    return { kind: 'done', text }
  }
  const start = (s: Signer) => {
    setTarget(s)
    const v = removalVerdict(status, me, { kind: s.kind === 'recovery-file' ? 'recovery-file' : 'owner', address: s.address }, false)
    setFlow(v.ok ? { kind: 'confirm', typed: '' } : { kind: 'refused', text: v.message, stays: v.code === 'SIGNER_FIRST_PASSKEY' })
  }
  const ensure = async (): Promise<Lib> => mod ?? (await inTime(lib()).then((m) => (setMod(m), m)))
  // otto/mamoru#632: this tap only prepares (no passkey): when the code is still on its way, it is kept and waits for it, busy.
  const prepare = (s: Signer) =>
    address &&
    step(signersCopy.preparing, async (live) => {
      const m = await ensure()
      // The dialog was closed (or the account changed) while the code came: no prepare goes out for it.
      if (!live()) return { kind: 'confirm', typed: '' }
      if (s.kind !== 'recovery-file') {
        // Another one began meanwhile: the list says which.
        return startRemoval(deps(m), s.address, s.kind === 'passkey' ? 'passkey' : 'wallet', networks.data) ? { kind: 'steps' } : { kind: 'error', text: signersCopy.finishFirst }
      }
      return { kind: 'ready', ready: await m.signers.prepareFileRemoval(api, accountKey, address, s.address as Address, status.state === 'deployed' ? (status.guardians as Address[]) : [], status.state === 'deployed' ? status.module : null) }
    })
  const approve = (ready: ReadyRemoval) =>
    mod &&
    address &&
    step(signersCopy.waitingPasskey, async () => {
      try {
        await mod.signers.approveRemoval(api, accountKey, address, ready, credential)
      } catch (e) {
        // Refused, it may be gone by now (another tab): the account is read again.
        onChanged()
        throw e
      }
      return finished(target?.kind !== 'recovery-file' ? signersCopy.fileRemoved : target.team ? signersCopy.teamRemoved : target.found ? signersCopy.foundRemoved : signersCopy.fileRemoved)
    })
  const after = target && flow?.kind === 'confirm' ? removalVerdict(status, me, { kind: target.kind === 'recovery-file' ? 'recovery-file' : 'owner', address: target.address }, false) : null
  const canPrepare = act && !!address && !!credential
  const canSign = canPrepare && !!mod
  // Half way, with its dialog closed: said above the list, with the way back to it. The signer may be gone from the list by then.
  const half = unfinished(change) && !(removing && flow?.kind === 'steps') ? change : null
  const halfAt = half ? linesOf(half, credential).find((l) => l.state === 'now' || l.state === 'waiting') : undefined

  return (
    <div className="sgn" data-testid="signers">
      <p className="rep-lbl">{signersCopy.title}</p>
      <ul className="sgn-list">
        {half ? (
          <li className="sgn-row" data-testid="signer-half-way">
            <div className="sgn-main">
              <p className="sgn-name">
                <span>{half.op === 'remove' ? signersCopy.leaving : signersCopy.adding}</span>
                {half.who ? <span className="sgn-addr">{shortAddress(half.who.toLowerCase())}</span> : null}
              </p>
              <p className="sgn-sub">
                {halfAt?.text}. {signersCopy.finishFirst}
              </p>
            </div>
            <button type="button" className="chipbtn sgn-rm" onClick={() => (removing ? setFlow({ kind: 'steps' }) : openSecurityPanel())} data-testid="signer-go-on">
              {signersCopy.goOn}
            </button>
          </li>
        ) : null}
        {signers.map((s) => (
          <li key={`${s.kind}-${s.address}`} className="sgn-row" data-testid={`signer-${s.kind}`} data-primary={s.kind !== 'recovery-file' && s.primary ? true : undefined}>
            <div className="sgn-main">
              <p className="sgn-name">
                <span>{labelOf(s)}</span>
                <span className="sgn-addr">{shortAddress(s.address)}</span>
              </p>
              <p className="sgn-sub">{subOf(s, passkeyMissingOn(status, s.address), waitDays)}</p>
            </div>
            {s.kind !== 'recovery-file' && s.primary ? null : (
              <button type="button" className="chipbtn sgn-rm" disabled={!act || !address || !!half} onClick={() => start(s)} data-testid="signer-remove">
                {signersCopy.remove}
              </button>
            )}
          </li>
        ))}
      </ul>
      <Modal open={!!flow && (!!target || flow.kind === 'steps')} onClose={close} title={flow?.kind === 'steps' ? (removing ? runTitle(removing) : signersCopy.title) : flow?.kind === 'refused' ? (flow.stays ? signersCopy.staysTitle : signersCopy.refusedTitle) : target ? signersCopy.confirmTitle(whoOf(target)) : signersCopy.title}>
        {flow?.kind === 'steps' ? (
          <div className="grid gap-3" data-testid="signer-dialog" data-step="steps">
            {removing ? <ApprovalSteps run={removing} credential={credential} can={canSign} act="act" onPress={() => mod && press(deps(mod))} /> : <p className="m-0">{mod?.account.OTHER_CHANGE}</p>}
            {!removing || removing.at === 'end' ? (
              <div className="sheet-acts">
                <button type="button" className="chipbtn" onClick={close} data-testid="signer-done">
                  {signersCopy.close}
                </button>
              </div>
            ) : null}
          </div>
        ) : target && flow ? (
          <div className="grid gap-3" data-testid="signer-dialog" data-step={flow.kind}>
            {flow.kind === 'refused' ? (
              <>
                <p className="m-0" role="alert">
                  {flow.text}
                </p>
                <div className="sheet-acts flex flex-wrap gap-2 pt-1">
                  {flow.stays ? null : (
                    <button
                      type="button"
                      className="act"
                      onClick={() => {
                        close()
                        openSecurityPanel()
                      }}
                      data-testid="signer-add-first"
                    >
                      {signersCopy.addSigner}
                    </button>
                  )}
                  <button type="button" className="chipbtn" onClick={close}>
                    {signersCopy.close}
                  </button>
                </div>
              </>
            ) : flow.kind === 'confirm' ? (
              <>
                <p className="m-0 sgn-warn" role="alert">
                  {target.kind === 'recovery-file' ? (target.team ? signersCopy.consequenceTeam : target.found ? signersCopy.consequenceFound : signersCopy.consequenceFile) : signersCopy.consequenceOwner(whoOf(target).replace(/^./, (c) => c.toUpperCase()))}
                </p>
                {after?.ok ? <p className="m-0">{signersCopy.keeps(after.after.signing, after.after.recoveryFile)}</p> : null}
                {target.kind === 'recovery-file' && !canPutBack(target) ? null : <p className="m-0 text-[0.85rem] text-muted">{signersCopy.undo}</p>}
                {!credential ? <p className="sec-off">{signersCopy.noCredential}</p> : null}
                <label className="sgn-type">
                  <span>{signersCopy.typeLabel}</span>
                  <input type="text" autoComplete="off" autoCapitalize="characters" spellCheck={false} value={flow.typed} onChange={(e) => setFlow({ kind: 'confirm', typed: e.target.value })} data-testid="signer-confirm-input" />
                </label>
                <div className="sheet-acts flex flex-wrap gap-2 pt-1">
                  <button type="button" className="act" disabled={flow.typed.trim().toUpperCase() !== REMOVE_WORD || !canPrepare} onClick={() => void prepare(target)} data-testid="signer-confirm">
                    {signersCopy.next}
                  </button>
                  <button type="button" className="chipbtn sheet-out" onClick={close} data-testid="signer-keep">
                    {signersCopy.keep}
                  </button>
                </div>
              </>
            ) : flow.kind === 'busy' ? (
              <Waiting>{flow.what}</Waiting>
            ) : flow.kind === 'ready' ? (
              <>
                <p className="m-0">{target.kind !== 'recovery-file' ? signersCopy.approveFile : target.team ? signersCopy.approveTeam : target.found ? signersCopy.approveFound : signersCopy.approveFile}</p>
                <div className="sheet-acts">
                  <button type="button" className="act" disabled={!canSign} onClick={() => void approve(flow.ready)} data-testid="signer-approve">
                    {signersCopy.approve}
                  </button>
                </div>
              </>
            ) : flow.kind === 'done' ? (
              <>
                <p className="m-0" role="status">
                  {flow.text}
                </p>
                <div className="sheet-acts">
                  <button type="button" className="chipbtn" onClick={close} data-testid="signer-done">
                    {signersCopy.close}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="err" role="alert">
                  {flow.text}
                </p>
                <div className="sheet-acts flex flex-wrap gap-2 pt-1">
                  <button type="button" className="chipbtn" onClick={close}>
                    {signersCopy.close}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : null}
      </Modal>
    </div>
  )
}

/** Settings > Security: reads the Base Safe (the same query as the gauge) and lists its signers. */
export function SignersSetting({ accountKey, address, act = true }: { accountKey: string; address: Address | undefined; act?: boolean }) {
  const api = useApi()
  const qc = useQueryClient()
  const q = useQuery({ queryKey: queryKeys.guardianStatus(accountKey), queryFn: () => api.guardianStatus(accountKey), staleTime: 60_000, retry: 1 })
  const changed = () => readSignersAgain(qc, accountKey)
  if (q.isPending) return <Waiting>{signersCopy.loading}</Waiting>
  const status = q.data as (SecurityStatus & { ownerKinds?: Record<string, 'wallet' | 'passkey'> }) | undefined
  // A status about another Safe than the session's says nothing.
  if (q.isError || !status || status.state !== 'deployed' || !address || status.safe.toLowerCase() !== address.toLowerCase()) {
    if (status?.state === 'not-deployed') return null
    return (
      <div className="sgn" data-testid="signers-unknown">
        <p className="sec-off">{signersCopy.notRead}</p>
        <button type="button" className="chipbtn" onClick={() => void q.refetch()}>
          {signersCopy.retry}
        </button>
      </div>
    )
  }
  return <SignersList key={`${accountKey}:${address.toLowerCase()}`} guardiansOffered={recoveryOffered(qc.getQueryData<SessionView>(queryKeys.session))} accountKey={accountKey} address={address} status={status} act={act} onChanged={changed} />
}
