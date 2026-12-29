// otto/mamoru#512, #497, behind the /ops flag recovery_alert_banner: a recovery started on one of the owner's Safes, as the
// operator's watch reported it. One band for all of them, the same as any other notice there, with the live passkey's cancel
// (the same two steps as the Security panel, lib/account-security.ts prepareCancel + approveCancel). Every Safe has its own
// request, and only the one on the Base Safe has its cancel here until the others get theirs (otto/mamoru#613). A cancel that went through is written back by the Worker, so
// the request goes on the next read; the band then says so until the owner moves on.
import type { Address, RecoveryRequestView } from '@mamoru/domain'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import type { GuardianToSign } from '../lib/guardian.ts'
import { errorText } from '../lib/owner-flow.ts'
import { listOf } from '../lib/recovery-flow.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { SignBanner } from './sign-banner.tsx'

type Lib = typeof import('../lib/account-security.ts')
const lib = (): Promise<Lib> => import('../lib/account-security.ts')

/** The day and the hour: it is a deadline to cancel. */
const when = (iso: string) => {
  if (!Number.isFinite(Date.parse(iso))) return iso
  const d = new Date(iso)
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })} at ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`
}
const over = (iso: string) => Date.parse(iso) <= Date.now()
const at = (iso: string) => (over(iso) ? 'At any moment' : `On ${when(iso)}`)

export const recoveryNoticeCopy = {
  kicker: 'Account recovery',
  title: 'Someone is recovering your account.',
  /** `chain` when more than one network waits: the date is the one of the network the button cancels. */
  sub: (executeAfter: string, chain?: string) => `${at(executeAfter)} a new passkey takes over${chain ? ` on ${chain}` : ''} and yours stops working${chain ? ' there' : ''}. If you did not start this, cancel it now.`,
  /** No cancel from here: another network, or an account that is only looked at. */
  subOnly: (chain: string, executeAfter: string) => `${at(executeAfter)} a new passkey takes over on ${chain} and the old ones stop working there.`,
  notMe: "It wasn't me: cancel",
  /** More than one network: the button says which one it cancels. */
  cancelOn: (chain: string) => `It wasn't me: cancel on ${chain}`,
  confirm: 'Confirm with passkey',
  preparing: 'Preparing',
  waitingPasskey: 'Waiting for passkey',
  on: (chain: string, executeAfter: string) => (over(executeAfter) ? `${chain}: at any moment` : `${chain}: until ${when(executeAfter)}`),
  offOn: (chain: string) => `${chain}: cancelled`,
  /** Only what was cancelled from here, by name: another request may have ended some other way. */
  cancelled: (chains: string) => `Cancelled on ${chains}.`,
  after: 'If you did not start it, someone may have your recovery file and its password. Replace the file in Security.',
  security: 'Open security',
  noCredential: 'This device does not know your account passkey. Sign in with it on this device first.',
}

/** The pending requests, read only while the flag covers the account (`accountKey` undefined: nothing is read). */
export function useRecoveryRequests(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.recoveryRequests(accountKey ?? ''), queryFn: () => api.recoveryRequests(accountKey!), enabled: !!accountKey, staleTime: 60_000, refetchInterval: 5 * 60_000, retry: 1 })
}

type Flow = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'ready'; of: string; prepared: GuardianToSign } | { kind: 'error'; text: string }
/** One request: another one on the same Safe has another date. */
export const recoveryIdOf = (r: RecoveryRequestView) => `${r.chainId}:${r.safe.toLowerCase()}:${r.executeAfter}`

/** What still waits once the ones cancelled from this page are out. */
export const stillWaiting = (requests: readonly RecoveryRequestView[], off: readonly RecoveryRequestView[]): RecoveryRequestView[] => requests.filter((r) => !off.some((o) => recoveryIdOf(o) === recoveryIdOf(r)))

/**
 * `cancelOn`: the Base Safe's address when the viewer may act (the owner, not an /ops view): the request on it has the cancel.
 * `off`: the requests cancelled from this page, kept by Home: they outlive this band, which goes when nothing waits.
 */
export function RecoveryNotice({ requests, off, accountKey, cancelOn, onCancelled, onSecurity }: { requests: readonly RecoveryRequestView[]; off: readonly RecoveryRequestView[]; accountKey: string; cancelOn: Address | null; onCancelled: (r: RecoveryRequestView) => void; onSecurity: () => void }) {
  const api = useApi()
  const qc = useQueryClient()
  const [step, setStep] = useState<Flow>({ kind: 'idle' })
  const gate = useRef(0)
  const [mod, setMod] = useState<Lib | null>(null)
  // Cancelled here: said at once, before the watch reads the chain again.
  const waiting = stillWaiting(requests, off)
  const target = waiting.find((r) => !!cancelOn && r.chainId === 8453 && r.safe.toLowerCase() === cancelOn.toLowerCase()) ?? null
  const can = target !== null
  // A cancel is for the request it was prepared for: another one on the same Safe starts over.
  const flow: Flow = step.kind === 'ready' && (!target || step.of !== recoveryIdOf(target)) ? { kind: 'idle' } : step
  useEffect(() => {
    if (!can) return
    let live = true
    lib().then(
      (m) => live && setMod(m),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [can])
  useEffect(() => () => void gate.current++, [])
  const credential = storedCredential(accountKey)

  const run = async (what: string, fn: () => Promise<Flow>) => {
    const id = ++gate.current
    setStep({ kind: 'busy', what })
    try {
      // fn runs synchronously up to its first await: a passkey prompt inside it starts straight from the tap.
      const next = await fn()
      if (gate.current === id) setStep(next)
    } catch (e) {
      if (gate.current === id) setStep({ kind: 'error', text: errorText(e) })
    }
  }
  const prepare = (request: RecoveryRequestView) => mod && cancelOn && void run(recoveryNoticeCopy.preparing, async () => ({ kind: 'ready', of: recoveryIdOf(request), prepared: await mod.prepareCancel(api, accountKey, cancelOn) }))
  const approve = (request: RecoveryRequestView, prepared: GuardianToSign) =>
    mod &&
    cancelOn &&
    void run(recoveryNoticeCopy.waitingPasskey, async () => {
      await mod.approveCancel(api, accountKey, cancelOn, prepared, credential)
      onCancelled(request)
      void qc.invalidateQueries({ queryKey: queryKeys.recoveryRequests(accountKey) })
      void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
      return { kind: 'idle' }
    })

  if (!waiting.length)
    return (
      <SignBanner testid="recovery-note" kicker={recoveryNoticeCopy.kicker} sentence={<span role="status">{recoveryNoticeCopy.cancelled(listOf(off.map((r) => r.chain)))}</span>} sub={recoveryNoticeCopy.after} label={recoveryNoticeCopy.security} onSign={onSecurity} btnTestid="recovery-security" icon={<path d="m5 11.5 4 4 8-9" />} />
    )
  // The date of the request the button cancels; with none, the first one that ends.
  const first = target ?? waiting.reduce((a, r) => (Date.parse(r.executeAfter) < Date.parse(a.executeAfter) ? r : a))
  const lines = [...off.map((r) => ({ r, text: recoveryNoticeCopy.offOn(r.chain) })), ...waiting.map((r) => ({ r, text: recoveryNoticeCopy.on(r.chain, r.executeAfter) }))]
  return (
    <SignBanner
      testid="recovery-note"
      kicker={recoveryNoticeCopy.kicker}
      sentence={recoveryNoticeCopy.title}
      sub={can ? recoveryNoticeCopy.sub(first.executeAfter, lines.length > 1 ? first.chain : undefined) : recoveryNoticeCopy.subOnly(first.chain, first.executeAfter)}
      label={flow.kind === 'ready' ? recoveryNoticeCopy.confirm : lines.length > 1 && target ? recoveryNoticeCopy.cancelOn(target.chain) : recoveryNoticeCopy.notMe}
      busy={flow.kind === 'busy' ? flow.what : null}
      disabled={!mod || !credential}
      btnTestid={flow.kind === 'ready' ? 'recovery-cancel-approve' : 'recovery-cancel'}
      icon={<path d="M11 6v6l3.5 2M11 2.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z" />}
      {...(target ? { onSign: () => (flow.kind === 'ready' ? approve(target, flow.prepared) : prepare(target)) } : {})}
    >
      {lines.length > 1 || flow.kind === 'error' || (can && !credential) ? (
        <span className="grid gap-1">
          {lines.length > 1 ? lines.map(({ r, text }) => <span key={recoveryIdOf(r)}>{text}</span>) : null}
          {flow.kind === 'error' ? (
            <span className="err" role="alert">
              {flow.text}
            </span>
          ) : null}
          {can && !credential ? <span>{recoveryNoticeCopy.noCredential}</span> : null}
        </span>
      ) : null}
    </SignBanner>
  )
}
