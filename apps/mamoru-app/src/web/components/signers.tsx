// otto/mamoru#594: Settings > Security > Signers. Every signer of the account (the passkey that signs in, a second
// passkey, a wallet, the recovery file) read from the Base Safe, and the way to remove one. Nothing sensitive happens in
// one tap: a removal the account rule would not allow is refused here with the reason and a way to add a signer first;
// an allowed one opens a dialog that says what changes and what the account keeps, and goes on only once the owner types
// REMOVE. Then the account's passkey approves it on Base and, one approval each, on the account's other networks.
import type { Address } from '@mamoru/domain'
import { FIRST_PASSKEY_SIGNER, passkeyMissingOn, removalVerdict, signersOf, unknownGuardians, type SecurityStatus, type Signer } from '@mamoru/account/security'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import type { SessionView } from '@mamoru/domain'
import type { ReadyFollow } from '../lib/account-security.ts'
import { errorText } from '../lib/owner-flow.ts'
import { shortAddress } from '../lib/passkey.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import type { ReadyRemoval } from '../lib/signers.ts'
import { passkeyProblemCopy, passkeyProblemOf } from './passkey-problem.tsx'
import { networkName, openSecurityPanel, recoveryFacts, recoveryOffered } from './account-security.tsx'
import { inTime, loadAccountSecurityLib, loadedSignersLib, loadSignersLib } from '../lib/signing-code.ts'
import { Modal, Waiting } from './ui.tsx'
import '../signers.css'

type Lib = typeof import('../lib/signers.ts') & Pick<typeof import('../lib/account-security.ts'), 'nextFollow' | 'approveFollow'>
const lib = async (): Promise<Lib> => {
  const [s, a] = await Promise.all([loadSignersLib(), loadAccountSecurityLib()])
  return { ...s, nextFollow: a.nextFollow, approveFollow: a.approveFollow }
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
  approveOwner: (who: string) => `Approve removing ${who} with your passkey.`,
  approveFile: 'Approve removing this recovery method with your passkey.',
  approveTeam: 'Approve removing Mamoru Team with your passkey.',
  approveFound: 'Approve removing this guardian with your passkey.',
  approve: 'Approve with passkey',
  approveFollow: (network: string) => `Removed on Base. Approve removing it on ${network} too.`,
  removed: 'Signer removed.',
  fileRemoved: 'Recovery method removed.',
  teamRemoved: 'Mamoru Team removed.',
  foundRemoved: 'Guardian removed.',
  followFailed: 'Removed on Base. Mamoru could not finish your other networks just now. Try again.',
  noCredential: 'This device does not know your account passkey. Sign in with it on this device first.',
}

const labelOf = (s: Signer) => (s.kind === 'recovery-file' ? (s.team ? signersCopy.team : s.found ? signersCopy.found : signersCopy.file) : s.primary ? signersCopy.primary : s.kind === 'passkey' ? (s.address.toLowerCase() === PASSKEY_SIGNER.toLowerCase() ? signersCopy.first : signersCopy.passkey) : s.kind === 'wallet' ? signersCopy.wallet : signersCopy.signer)
// The passkey this device signed in with can be missing on a network too, or not count because one could not be read: both
// come before "signs in and approves".
const subOf = (s: Signer, missing: number[], waitDays: number | null) =>
  s.kind === 'recovery-file' ? signersCopy.fileSub(waitDays) : missing.length ? signersCopy.unusableOn(missing.map(networkName).join(' and ')) : !s.usable ? signersCopy.unusable : s.primary ? signersCopy.primarySub : signersCopy.signerSub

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
  | { kind: 'follow'; follow: ReadyFollow }
  | { kind: 'done'; text: string }
  | { kind: 'error'; text: string; follow?: boolean }

/** The list and its removal dialog. `status`: the Base Safe's guardian status (with unusableOwners and ownerKinds). */
export function SignersList({ accountKey, address, status, act, onChanged, guardiansOffered = false }: { /** A file or a Safe can be set up on this account now, so one that is removed can come back. */ guardiansOffered?: boolean; accountKey: string; address: Address | undefined; status: SecurityStatus & { ownerKinds?: Record<string, 'wallet' | 'passkey'> }; act: boolean; onChanged: () => void }) {
  const api = useApi()
  const [target, setTarget] = useState<Signer | null>(null)
  const [flow, setFlow] = useState<Flow | null>(null)
  const [mod, setMod] = useState<Lib | null>(loadedSignersLib)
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
  const close = () => {
    gate.current++
    setTarget(null)
    setFlow(null)
  }
  const step = async (what: string, fn: (live: () => boolean) => Promise<Flow>, follow = false) => {
    const id = ++gate.current
    setFlow({ kind: 'busy', what })
    try {
      const next = await fn(() => gate.current === id)
      if (gate.current === id) setFlow(next)
    } catch (e) {
      const p = passkeyProblemOf(e)
      if (gate.current === id) setFlow({ kind: 'error', text: p ? (p.kind === 'cancelled' ? passkeyProblemCopy.cancelled : passkeyProblemCopy.failedHint) : errorText(e), follow })
    }
  }
  const finished = (text: string): Flow => {
    onChanged()
    return { kind: 'done', text }
  }
  /** After Base: the same removal on each other Safe of the account, one approval each; done when none is left. */
  const followOrDone = async (m: Lib, home: Address, text: string): Promise<Flow> => {
    let next: ReadyFollow | null
    try {
      next = await m.nextFollow(api, accountKey, home)
    } catch {
      onChanged()
      return { kind: 'error', text: signersCopy.followFailed, follow: true }
    }
    return next ? { kind: 'follow', follow: next } : finished(text)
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
      const ready =
        s.kind === 'recovery-file'
          ? await m.prepareFileRemoval(api, accountKey, address, s.address as Address, status.state === 'deployed' ? (status.guardians as Address[]) : [], status.state === 'deployed' ? status.module : null)
          : await m.prepareOwnerRemoval(api, accountKey, address, s.address as Address)
      return { kind: 'ready', ready }
    })
  const approve = (ready: ReadyRemoval) =>
    mod &&
    address &&
    step(signersCopy.waitingPasskey, async () => {
      try {
        await mod.approveRemoval(api, accountKey, address, ready, credential)
      } catch (e) {
        // Refused, it may be gone by now (another tab): the account is read again.
        onChanged()
        throw e
      }
      return ready.kind === 'owner' ? followOrDone(mod, address, signersCopy.removed) : finished(target?.kind !== 'recovery-file' ? signersCopy.fileRemoved : target.team ? signersCopy.teamRemoved : target.found ? signersCopy.foundRemoved : signersCopy.fileRemoved)
    })
  const approveFollow = (f: ReadyFollow) =>
    mod &&
    address &&
    step(
      signersCopy.waitingPasskey,
      async () => {
        await mod.approveFollow(api, accountKey, address, f, credential)
        return followOrDone(mod, address, signersCopy.removed)
      },
      true,
    )
  const retryFollow = () => mod && address && step(signersCopy.preparing, () => followOrDone(mod, address, signersCopy.removed), true)

  const after = target && flow?.kind === 'confirm' ? removalVerdict(status, me, { kind: target.kind === 'recovery-file' ? 'recovery-file' : 'owner', address: target.address }, false) : null
  const canPrepare = act && !!address && !!credential
  const canSign = canPrepare && !!mod

  return (
    <div className="sgn" data-testid="signers">
      <p className="rep-lbl">{signersCopy.title}</p>
      <ul className="sgn-list">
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
              <button type="button" className="chipbtn sgn-rm" disabled={!act || !address} onClick={() => start(s)} data-testid="signer-remove">
                {signersCopy.remove}
              </button>
            )}
          </li>
        ))}
      </ul>
      <Modal open={!!target && !!flow} onClose={close} title={flow?.kind === 'refused' ? (flow.stays ? signersCopy.staysTitle : signersCopy.refusedTitle) : target ? signersCopy.confirmTitle(whoOf(target)) : signersCopy.title}>
        {target && flow ? (
          <div className="grid gap-3" data-testid="signer-dialog" data-step={flow.kind}>
            {flow.kind === 'refused' ? (
              <>
                <p className="m-0" role="alert">
                  {flow.text}
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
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
                <div className="flex flex-wrap gap-2 pt-1">
                  <button type="button" className="act" disabled={flow.typed.trim().toUpperCase() !== REMOVE_WORD || !canPrepare} onClick={() => void prepare(target)} data-testid="signer-confirm">
                    {signersCopy.next}
                  </button>
                  <button type="button" className="chipbtn" onClick={close} data-testid="signer-keep">
                    {signersCopy.keep}
                  </button>
                </div>
              </>
            ) : flow.kind === 'busy' ? (
              <Waiting>{flow.what}</Waiting>
            ) : flow.kind === 'ready' ? (
              <>
                <p className="m-0">{flow.ready.kind === 'owner' ? signersCopy.approveOwner(whoOf(target)) : target.kind !== 'recovery-file' ? signersCopy.approveFile : target.team ? signersCopy.approveTeam : target.found ? signersCopy.approveFound : signersCopy.approveFile}</p>
                <div>
                  <button type="button" className="act" disabled={!canSign} onClick={() => void approve(flow.ready)} data-testid="signer-approve">
                    {signersCopy.approve}
                  </button>
                </div>
              </>
            ) : flow.kind === 'follow' ? (
              <>
                <p className="m-0">{signersCopy.approveFollow(flow.follow.network)}</p>
                <div>
                  <button type="button" className="act" disabled={!canSign} onClick={() => void approveFollow(flow.follow)} data-testid="signer-follow-approve">
                    {signersCopy.approve}
                  </button>
                </div>
              </>
            ) : flow.kind === 'done' ? (
              <>
                <p className="m-0" role="status">
                  {flow.text}
                </p>
                <div>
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
                <div className="flex flex-wrap gap-2 pt-1">
                  {flow.follow ? (
                    <button type="button" className="act" disabled={!canSign} onClick={() => void retryFollow()} data-testid="signer-follow-retry">
                      {signersCopy.retry}
                    </button>
                  ) : null}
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
  const changed = () => {
    void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
    void qc.invalidateQueries({ queryKey: queryKeys.session })
  }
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
