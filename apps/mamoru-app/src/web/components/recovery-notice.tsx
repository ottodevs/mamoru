// otto/mamoru#512, behind the /ops flag recovery_alert_banner: a recovery request pending on one of the owner's Safes (the
// 7-day recovery module, the recovery file as guardian), as the operator's watch reported it. One frame note per request
// on Home, with the live passkey's cancel when the request is on the Base Safe (the only cancel the app has: the same two
// steps as the Security panel, lib/account-security.ts prepareCancel + approveCancel). A cancel that went through is
// written back by the Worker, so the note goes on the next read.
import type { Address, RecoveryRequestView } from '@mamoru/domain'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import type { GuardianToSign } from '../lib/guardian.ts'
import { errorText } from '../lib/owner-flow.ts'
import { storedCredential } from '../lib/passkey-sign.ts'
import { Waiting } from './ui.tsx'

type Lib = typeof import('../lib/account-security.ts')
const lib = (): Promise<Lib> => import('../lib/account-security.ts')

const day = (iso: string) => {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : iso
}

export const recoveryNoticeCopy = {
  started: (startedAt: string, executeAfter: string) => `A recovery was started for this account on ${day(startedAt)}; it completes on ${day(executeAfter)}. If it was not you, cancel it.`,
  cancel: 'Cancel recovery',
  approveCancel: 'Approve cancelling the recovery.',
  approve: 'Approve with passkey',
  preparing: 'Preparing',
  waitingPasskey: 'Waiting for passkey',
  cancelled: 'Recovery cancelled.',
  noCredential: 'This device does not know your account passkey. Sign in with it on this device first.',
}

/** The pending requests, read only while the flag covers the account (`accountKey` undefined: nothing is read). */
export function useRecoveryRequests(accountKey: string | undefined) {
  const api = useApi()
  return useQuery({ queryKey: queryKeys.recoveryRequests(accountKey ?? ''), queryFn: () => api.recoveryRequests(accountKey!), enabled: !!accountKey, staleTime: 60_000, refetchInterval: 5 * 60_000, retry: 1 })
}

type Flow = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'ready'; prepared: GuardianToSign } | { kind: 'done' } | { kind: 'error'; text: string }

/**
 * One pending request. `cancelOn`: the Base Safe's address when this request is on it and the viewer may act (the owner,
 * not an /ops view); otherwise the note has no button.
 */
export function RecoveryNotice({ request, accountKey, cancelOn }: { request: RecoveryRequestView; accountKey: string; cancelOn: Address | null }) {
  const api = useApi()
  const qc = useQueryClient()
  const [flow, setFlow] = useState<Flow>({ kind: 'idle' })
  const gate = useRef(0)
  const [mod, setMod] = useState<Lib | null>(null)
  const cancellable = !!cancelOn && request.chainId === 8453 && request.safe.toLowerCase() === cancelOn.toLowerCase()
  useEffect(() => {
    if (!cancellable) return
    let live = true
    lib().then(
      (m) => live && setMod(m),
      () => undefined,
    )
    return () => {
      live = false
      gate.current++
    }
  }, [cancellable])
  const credential = storedCredential(accountKey)
  const canSign = cancellable && !!mod && !!credential && flow.kind !== 'busy'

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
  const prepare = () => mod && cancelOn && step(recoveryNoticeCopy.preparing, async () => ({ kind: 'ready', prepared: await mod.prepareCancel(api, accountKey, cancelOn) }))
  const approve = (prepared: GuardianToSign) =>
    mod &&
    cancelOn &&
    step(recoveryNoticeCopy.waitingPasskey, async () => {
      await mod.approveCancel(api, accountKey, cancelOn, prepared, credential)
      void qc.invalidateQueries({ queryKey: queryKeys.recoveryRequests(accountKey) })
      void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
      return { kind: 'done' }
    })

  return (
    <span className="grid gap-2" data-testid="recovery-note" data-chain={request.chainId}>
      <span className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-[0.85rem]">{recoveryNoticeCopy.started(request.startedAt, request.executeAfter)}</span>
        {cancellable && flow.kind !== 'ready' && flow.kind !== 'done' ? (
          <button type="button" className="act" disabled={!canSign} onClick={() => void prepare()} data-testid="recovery-cancel">
            {recoveryNoticeCopy.cancel}
          </button>
        ) : null}
      </span>
      {flow.kind === 'ready' ? (
        <span className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-[0.85rem]">{recoveryNoticeCopy.approveCancel}</span>
          <button type="button" className="act" disabled={!canSign} onClick={() => void approve(flow.prepared)} data-testid="recovery-cancel-approve">
            {recoveryNoticeCopy.approve}
          </button>
        </span>
      ) : null}
      {flow.kind === 'busy' ? <Waiting>{flow.what}</Waiting> : null}
      {flow.kind === 'done' ? (
        <span className="text-[0.85rem]" role="status">
          {recoveryNoticeCopy.cancelled}
        </span>
      ) : null}
      {flow.kind === 'error' ? (
        <span className="err" role="alert">
          {flow.text}
        </span>
      ) : null}
      {cancellable && !credential ? <span className="text-[0.85rem]">{recoveryNoticeCopy.noCredential}</span> : null}
    </span>
  )
}
