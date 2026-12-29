// otto/mamoru#512, #497, behind the /ops flag recovery_alert_banner: a recovery started on one of the owner's Safes, as the
// operator's watch reported it. One band for all of them, the same as any other notice there, with the live passkey's cancel
// (the same two steps as the Security panel, lib/account-security.ts prepareCancel + approveCancel). Every Safe has its own
// request, so each one is cancelled by itself, one after another. A cancel that went through is written back by the Worker, so
// the request goes on the next read; the band then says so until the owner moves on.
import type { Address, RecoveryRequestView } from '@mamoru/domain'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import type { GuardianToSign } from '../lib/guardian.ts'
import { errorText } from '../lib/owner-flow.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { SignBanner } from './sign-banner.tsx'

type Lib = typeof import('../lib/account-security.ts')
const lib = (): Promise<Lib> => import('../lib/account-security.ts')

const day = (iso: string) => (Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : iso)

export const recoveryNoticeCopy = {
  kicker: 'Account recovery',
  title: 'Someone is recovering your account.',
  sub: (executeAfter: string) => `On ${day(executeAfter)} a new passkey takes over and yours stops working. If you did not start this, cancel it now.`,
  /** No cancel from here: another network, or an account that is only looked at. */
  subOnly: (executeAfter: string) => `On ${day(executeAfter)} a new passkey takes over and the old one stops working.`,
  notMe: "It wasn't me: cancel",
  /** One Safe is cancelled and another still waits. */
  next: (chain: string) => `Cancel on ${chain} too`,
  confirm: 'Confirm with passkey',
  preparing: 'Preparing',
  waitingPasskey: 'Waiting for passkey',
  on: (chain: string, executeAfter: string) => `${chain}: until ${day(executeAfter)}`,
  offOn: (chain: string) => `${chain}: cancelled`,
  cancelled: 'Cancelled. Your account stays as it was.',
  after: 'If you did not start it, someone may have your recovery file and its password. Replace the file in Security.',
  security: 'Open security',
  noCredential: 'This device does not know your account passkey. Sign in with it on this device first.',
}

/** The pending requests, read only while the flag covers the account (`accountKey` undefined: nothing is read). */
export function useRecoveryRequests(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.recoveryRequests(accountKey ?? ''), queryFn: () => api.recoveryRequests(accountKey!), enabled: !!accountKey, staleTime: 60_000, refetchInterval: 5 * 60_000, retry: 1 })
}

type Flow = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'ready'; prepared: GuardianToSign } | { kind: 'error'; text: string }
const idOf = (r: RecoveryRequestView) => `${r.chainId}:${r.safe.toLowerCase()}:${r.executeAfter}`

/**
 * `cancelOn`: the Base Safe's address when the viewer may act (the owner, not an /ops view): the request on it has the cancel.
 * `onCancelled` keeps the band on the page once nothing waits any more, `onSecurity` leaves it.
 */
export function RecoveryNotice({ requests, accountKey, cancelOn, onCancelled, onSecurity }: { requests: readonly RecoveryRequestView[]; accountKey: string; cancelOn: Address | null; onCancelled: () => void; onSecurity: () => void }) {
  const api = useApi()
  const qc = useQueryClient()
  const [flow, setFlow] = useState<Flow>({ kind: 'idle' })
  // Cancelled here: said at once, before the watch reads the chain again.
  const [off, setOff] = useState<readonly RecoveryRequestView[]>([])
  const gate = useRef(0)
  const [mod, setMod] = useState<Lib | null>(null)
  const waiting = requests.filter((r) => !off.some((o) => idOf(o) === idOf(r)))
  const target = waiting.find((r) => !!cancelOn && r.chainId === 8453 && r.safe.toLowerCase() === cancelOn.toLowerCase()) ?? null
  const can = target !== null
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

  const step = async (what: string, fn: () => Promise<Flow>) => {
    const id = ++gate.current
    setFlow({ kind: 'busy', what })
    try {
      // fn runs synchronously up to its first await: a passkey prompt inside it starts straight from the tap.
      const next = await fn()
      if (gate.current === id) setFlow(next)
    } catch (e) {
      if (gate.current === id) setFlow({ kind: 'error', text: errorText(e) })
    }
  }
  const prepare = () => mod && cancelOn && void step(recoveryNoticeCopy.preparing, async () => ({ kind: 'ready', prepared: await mod.prepareCancel(api, accountKey, cancelOn) }))
  const approve = (request: RecoveryRequestView, prepared: GuardianToSign) =>
    mod &&
    cancelOn &&
    void step(recoveryNoticeCopy.waitingPasskey, async () => {
      await mod.approveCancel(api, accountKey, cancelOn, prepared, credential)
      setOff((o) => [...o, request])
      onCancelled()
      void qc.invalidateQueries({ queryKey: queryKeys.recoveryRequests(accountKey) })
      void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
      return { kind: 'idle' }
    })

  if (!waiting.length)
    return (
      <SignBanner testid="recovery-note" kicker={recoveryNoticeCopy.kicker} sentence={<span role="status">{recoveryNoticeCopy.cancelled}</span>} sub={recoveryNoticeCopy.after} label={recoveryNoticeCopy.security} onSign={onSecurity} btnTestid="recovery-security" icon={<path d="m5 11.5 4 4 8-9" />} />
    )
  const first = waiting.reduce((a, r) => (Date.parse(r.executeAfter) < Date.parse(a.executeAfter) ? r : a)).executeAfter
  const lines = [...off.map((r) => ({ r, text: recoveryNoticeCopy.offOn(r.chain) })), ...waiting.map((r) => ({ r, text: recoveryNoticeCopy.on(r.chain, r.executeAfter) }))]
  return (
    <SignBanner
      testid="recovery-note"
      kicker={recoveryNoticeCopy.kicker}
      sentence={recoveryNoticeCopy.title}
      sub={can ? recoveryNoticeCopy.sub(first) : recoveryNoticeCopy.subOnly(first)}
      label={flow.kind === 'ready' ? recoveryNoticeCopy.confirm : off.length && target ? recoveryNoticeCopy.next(target.chain) : recoveryNoticeCopy.notMe}
      busy={flow.kind === 'busy' ? flow.what : null}
      disabled={!mod || !credential}
      btnTestid={flow.kind === 'ready' ? 'recovery-cancel-approve' : 'recovery-cancel'}
      icon={<path d="M11 6v6l3.5 2M11 2.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z" />}
      {...(target ? { onSign: () => (flow.kind === 'ready' ? approve(target, flow.prepared) : prepare()) } : {})}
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
