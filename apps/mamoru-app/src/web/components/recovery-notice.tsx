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

export const recoveryNoticeCopy = {
  kicker: 'Account recovery',
  title: 'Someone is recovering your account.',
  sub: (executeAfter: string) => `${over(executeAfter) ? 'At any moment' : `On ${when(executeAfter)}`} a new passkey takes over and yours stops working. If you did not start this, cancel it now.`,
  /** No cancel from here: another network, or an account that is only looked at. */
  subOnly: (chain: string, executeAfter: string) => `${over(executeAfter) ? 'At any moment' : `On ${when(executeAfter)}`} a new passkey takes over on ${chain} and the old ones stop working there.`,
  /** This device started it: the new passkey may be the one that signed in, while other networks still wait. */
  mine: 'Your recovery is not finished yet.',
  mineSub: (chain: string, executeAfter: string) => (over(executeAfter) ? `Your new passkey works on ${chain} at any moment.` : `Your new passkey works on ${chain} on ${when(executeAfter)}.`),
  mineCancel: (chain: string) => `Cancel it on ${chain}`,
  notMe: "It wasn't me: cancel",
  /** More than one network: the button says which one it cancels. */
  cancelOn: (chain: string) => `It wasn't me: cancel on ${chain}`,
  confirm: 'Confirm with passkey',
  preparing: 'Preparing',
  waitingPasskey: 'Waiting for passkey',
  on: (chain: string, executeAfter: string) => (over(executeAfter) ? `${chain}: at any moment` : `${chain}: until ${when(executeAfter)}`),
  offOn: (chain: string) => `${chain}: cancelled`,
  cancelled: 'Cancelled. Your account stays as it was.',
  /** Another request ended while this was open, and not by a cancel from here. */
  cancelledOn: (chains: string) => `Cancelled on ${chains}.`,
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
const idOf = (r: RecoveryRequestView) => `${r.chainId}:${r.safe.toLowerCase()}:${r.executeAfter}`

/**
 * `cancelOn`: the Base Safe's address when the viewer may act (the owner, not an /ops view): the request on it has the cancel.
 * `mine`: this device started the recovery. `onCancelled` keeps the band on the page once nothing waits any more, `onSecurity`
 * leaves it.
 */
export function RecoveryNotice({ requests, accountKey, cancelOn, mine = false, onCancelled, onSecurity }: { mine?: boolean; requests: readonly RecoveryRequestView[]; accountKey: string; cancelOn: Address | null; onCancelled: () => void; onSecurity: () => void }) {
  const api = useApi()
  const qc = useQueryClient()
  const [step, setStep] = useState<Flow>({ kind: 'idle' })
  // Cancelled here: said at once, before the watch reads the chain again.
  const [off, setOff] = useState<readonly RecoveryRequestView[]>([])
  const gate = useRef(0)
  const [mod, setMod] = useState<Lib | null>(null)
  const waiting = requests.filter((r) => !off.some((o) => idOf(o) === idOf(r)))
  const target = waiting.find((r) => !!cancelOn && r.chainId === 8453 && r.safe.toLowerCase() === cancelOn.toLowerCase()) ?? null
  const can = target !== null
  // A cancel is for the request it was prepared for: another one on the same Safe starts over.
  const flow: Flow = step.kind === 'ready' && (!target || step.of !== idOf(target)) ? { kind: 'idle' } : step
  const known = useRef(new Set<string>())
  for (const r of requests) known.current.add(idOf(r))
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
  const prepare = (request: RecoveryRequestView) => mod && cancelOn && void run(recoveryNoticeCopy.preparing, async () => ({ kind: 'ready', of: idOf(request), prepared: await mod.prepareCancel(api, accountKey, cancelOn) }))
  const approve = (request: RecoveryRequestView, prepared: GuardianToSign) =>
    mod &&
    cancelOn &&
    void run(recoveryNoticeCopy.waitingPasskey, async () => {
      await mod.approveCancel(api, accountKey, cancelOn, prepared, credential)
      setOff((o) => [...o, request])
      onCancelled()
      void qc.invalidateQueries({ queryKey: queryKeys.recoveryRequests(accountKey) })
      void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
      return { kind: 'idle' }
    })

  if (!waiting.length)
    return (
      <SignBanner testid="recovery-note" kicker={recoveryNoticeCopy.kicker} sentence={<span role="status">{known.current.size > off.length ? recoveryNoticeCopy.cancelledOn(listOf(off.map((r) => r.chain))) : recoveryNoticeCopy.cancelled}</span>} sub={recoveryNoticeCopy.after} label={recoveryNoticeCopy.security} onSign={onSecurity} btnTestid="recovery-security" icon={<path d="m5 11.5 4 4 8-9" />} />
    )
  const first = waiting.reduce((a, r) => (Date.parse(r.executeAfter) < Date.parse(a.executeAfter) ? r : a))
  const lines = [...off.map((r) => ({ r, text: recoveryNoticeCopy.offOn(r.chain) })), ...waiting.map((r) => ({ r, text: recoveryNoticeCopy.on(r.chain, r.executeAfter) }))]
  return (
    <SignBanner
      testid="recovery-note"
      kicker={recoveryNoticeCopy.kicker}
      sentence={mine ? recoveryNoticeCopy.mine : recoveryNoticeCopy.title}
      sub={mine ? recoveryNoticeCopy.mineSub(first.chain, first.executeAfter) : can ? recoveryNoticeCopy.sub(first.executeAfter) : recoveryNoticeCopy.subOnly(first.chain, first.executeAfter)}
      label={flow.kind === 'ready' ? recoveryNoticeCopy.confirm : mine && target ? recoveryNoticeCopy.mineCancel(target.chain) : lines.length > 1 && target ? recoveryNoticeCopy.cancelOn(target.chain) : recoveryNoticeCopy.notMe}
      busy={flow.kind === 'busy' ? flow.what : null}
      disabled={!mod || !credential}
      btnTestid={flow.kind === 'ready' ? 'recovery-cancel-approve' : 'recovery-cancel'}
      icon={<path d="M11 6v6l3.5 2M11 2.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z" />}
      {...(target ? { onSign: () => (flow.kind === 'ready' ? approve(target, flow.prepared) : prepare(target)) } : {})}
    >
      {lines.length > 1 || flow.kind === 'error' || (can && !credential) ? (
        <span className="grid gap-1">
          {lines.length > 1 ? lines.map(({ r, text }) => <span key={idOf(r)}>{text}</span>) : null}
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
