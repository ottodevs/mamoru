// otto/mamoru#512, #497, behind the /ops flag recovery_alert_banner: a recovery started on one of the owner's Safes, as the
// operator's watch reported it. One band for all of them, the same as any other notice there, with the live passkey's cancel
// (the same two steps as the Security panel, lib/account-security.ts prepareCancel + approveCancel; on the account's other Safes
// those of lib/guardian-safes.ts, otto/mamoru#652). Every Safe has its own request: the button cancels one, first the one on the
// Base Safe and then the one that ends first. When a cancel fails, the button is of the next one, so that one network that does not
// answer keeps nobody from the others. A cancel that went through is written back by the Worker, so the request goes on the next
// read; the band then says so until the owner moves on.
import type { Address, RecoveryRequestView } from '@mamoru/domain'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { errorText } from '../lib/owner-flow.ts'
import { listOf } from '../lib/recovery-flow.ts'
import { isPromptCancel, storedCredential } from '../lib/passkey-sign.ts'
import { inTime, loaded, loadAccountSecurityLib, loadGuardianSafesLib } from '../lib/signing-code.ts'
import { SignBanner } from './sign-banner.tsx'

type Lib = { home: typeof import('../lib/account-security.ts') } | { there: typeof import('../lib/guardian-safes.ts') }
const HOME = 8453
/** The code that cancels on that network. */
const lib = async (chainId: number): Promise<Lib> => (chainId === HOME ? { home: await loadAccountSecurityLib() } : { there: await loadGuardianSafesLib() })
const here = (chainId: number): Lib | null => {
  const { account, safes } = loaded()
  return chainId === HOME ? (account ? { home: account } : null) : safes ? { there: safes } : null
}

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
  /** `chain` when more than one network waits, or one that is not Base: the date is the one of the network the button cancels. */
  sub: (executeAfter: string, chain?: string) => `${at(executeAfter)} a new passkey takes over${chain ? ` on ${chain}` : ''} and yours stops working${chain ? ' there' : ''}. If you did not start this, cancel it now.`,
  /** No cancel from here: an account that is only looked at, or a Safe that is not its own. */
  subOnly: (chain: string, executeAfter: string) => `${at(executeAfter)} a new passkey takes over on ${chain} and the old ones stop working there.`,
  notMe: "It wasn't me: cancel",
  /** The same: the button says which one it cancels. */
  cancelOn: (chain: string) => `It wasn't me: cancel on ${chain}`,
  confirm: 'Confirm with passkey',
  preparing: 'Preparing',
  waitingPasskey: 'Waiting for passkey',
  on: (chain: string, executeAfter: string) => (over(executeAfter) ? `${chain}: at any moment` : `${chain}: until ${when(executeAfter)}`),
  offOn: (chain: string) => `${chain}: cancelled`,
  /** Its cancel did not go through, and the button is of another one. */
  failedOn: (chain: string, why: string) => `${chain}: not cancelled. ${why}`,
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

/** The passkey's approval of what was prepared, and its sending. */
type Approve = (credentialId: string | undefined) => Promise<unknown>
type Flow = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'ready'; approve: Approve } | { kind: 'error'; text: string }
/** One request: another one on the same Safe has another date, or waits on another recovery module. A Worker from before a rollback names none. */
const recoveryIdOf = (r: Omit<RecoveryRequestView, 'module'> & { module?: string }) => `${r.chainId}:${r.safe.toLowerCase()}:${r.module?.toLowerCase() ?? ''}:${r.executeAfter}`

/** One cancelled from this page: `at`, when the cancel went through; `told`, once the owner has gone on to Security or another request waited there. */
export type CancelledRequest = { request: RecoveryRequestView; at: number; told: boolean }
/** How long the watch may still list a request that was cancelled. Listed by a later read, it waits again: the chain decides. */
export const WATCH_LAG_MS = 2 * 60_000

/** What the band shows, from the watch's list (read at `readAt`) and what was cancelled from this page. */
export function recoveryBand(requests: readonly RecoveryRequestView[], cancelled: readonly CancelledRequest[], readAt: number): { waiting: RecoveryRequestView[]; off: RecoveryRequestView[] } {
  const waiting = requests.filter((r) => !cancelled.some((c) => recoveryIdOf(c.request) === recoveryIdOf(r) && readAt < c.at + WATCH_LAG_MS))
  // A cancel is news until it is read, and never beside a new request on the same Safe.
  const off = toldBy(cancelled, waiting).filter((c) => !c.told).map((c) => c.request)
  return { waiting, off }
}

/** A request that waits on a Safe ends the news of an earlier cancel there, for good: when it goes, "cancelled" is not about it. */
export function toldBy(cancelled: readonly CancelledRequest[], waiting: readonly RecoveryRequestView[]): readonly CancelledRequest[] {
  const passed = (c: CancelledRequest) => !c.told && waiting.some((r) => r.chainId === c.request.chainId && r.safe.toLowerCase() === c.request.safe.toLowerCase())
  return cancelled.some(passed) ? cancelled.map((c) => (passed(c) ? { ...c, told: true } : c)) : cancelled
}

/**
 * The one that the button cancels: on the Base Safe if it waits there, else the one that ends first. `failed` has a request once for each
 * time that its cancel did not go through: the ones that failed least go first. Which Safe is the account's on Monad is the Worker's to
 * say, by the account it names: with none named, there is no cancel for that one.
 */
export function toCancel(requests: readonly RecoveryRequestView[], cancelOn: Address | null, accountKey: string, failed: readonly string[] = []): RecoveryRequestView | null {
  if (!cancelOn) return null
  const at = (r: RecoveryRequestView) => r.safe.toLowerCase() === cancelOn.toLowerCase()
  const mine = requests.filter((r) => (r.accountKey ?? accountKey) === accountKey && (r.chainId === 143 ? !!r.accountKey : (r.chainId === HOME || r.chainId === 1) && at(r)))
  const times = (r: RecoveryRequestView) => failed.filter((id) => id === recoveryIdOf(r)).length
  const least = Math.min(...mine.map(times))
  const next = mine.filter((r) => times(r) === least)
  return next.find((r) => r.chainId === HOME) ?? firstOf(next)
}
const firstOf = (requests: readonly RecoveryRequestView[]) => requests.reduce<RecoveryRequestView | null>((a, r) => (!a || Date.parse(r.executeAfter) < Date.parse(a.executeAfter) ? r : a), null)

/** What the first tap prepares, for that request and no other: the approval that the second one gives. */
export async function cancelOf(m: Lib, api: ApiClient, accountKey: string, home: Address, request: RecoveryRequestView): Promise<Approve> {
  const due = String(Math.floor(Date.parse(request.executeAfter) / 1000))
  if ('home' in m) {
    const prepared = await m.home.prepareCancel(api, accountKey, home, { module: request.module, due })
    return (id) => m.home.approveCancel(api, accountKey, home, prepared, id)
  }
  const prepared = await m.there.prepareCancelOn(accountKey, home, { chainId: request.chainId as 1 | 143, safe: request.safe as Address }, { module: request.module as Address, executeAfter: due })
  return (id) => m.there.approveThere(accountKey, prepared, id)
}

/**
 * `cancelOn`: the Base Safe's address when the viewer may act (the owner, not an /ops view): the account's requests have the cancel.
 * `requests` and `off` as `recoveryBand` gives them. Home keeps what was cancelled: it outlives this band, which goes when
 * nothing waits. Home mounts one for each account (its `key`), so what did not go through on one is not said on another.
 */
export function RecoveryNotice({ requests, off, accountKey, cancelOn, onCancelled, onSecurity }: { requests: readonly RecoveryRequestView[]; off: readonly RecoveryRequestView[]; accountKey: string; cancelOn: Address | null; onCancelled: (r: RecoveryRequestView) => void; onSecurity: () => void }) {
  const api = useApi()
  const qc = useQueryClient()
  // Of one request (`of`): what was prepared, is being signed or failed for it says nothing about another on the same Safe.
  const [step, setStep] = useState<{ of: string; flow: Flow }>({ of: '', flow: { kind: 'idle' } })
  const gate = useRef(0)
  const [failed, setFailed] = useState<readonly string[]>([])
  const target = toCancel(requests, cancelOn, accountKey, failed)
  const can = target !== null
  const on = target?.chainId ?? HOME
  // otto/mamoru#632: the code is usually here already (preloaded while idle): the first render starts with it, so SIGN is never drawn off for it.
  const [got, setMod] = useState<Lib | null>(() => here(on))
  // The code of another network's cancel says nothing of this one's.
  const mod = got && 'home' in got === (on === HOME) ? got : here(on)
  const flow: Flow = target && step.of === recoveryIdOf(target) ? step.flow : { kind: 'idle' }
  // Said also when the button is of the next one by now, and by its network then.
  const wrong = step.flow.kind === 'error' ? { text: step.flow.text, of: requests.find((r) => recoveryIdOf(r) === step.of) } : null
  useEffect(() => {
    if (!can) return
    let live = true
    lib(on).then(
      (m) => live && setMod(m),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [can, on])
  useLayoutEffect(() => () => void gate.current++, [])
  // Another request (or account) than the one a step was started for: what it was doing is no longer wanted, nor shown if that
  // request comes back. Before the paint, so code that lands in between starts nothing.
  const targetId = target ? recoveryIdOf(target) : ''
  useLayoutEffect(() => {
    gate.current++
    setStep((s) => (s.flow.kind === 'idle' || s.flow.kind === 'error' ? s : { of: '', flow: { kind: 'idle' } }))
  }, [targetId, accountKey])
  const credential = storedCredential(accountKey)

  const run = async (request: RecoveryRequestView, what: string, fn: (live: () => boolean) => Promise<Flow>) => {
    const id = ++gate.current
    const of = recoveryIdOf(request)
    setStep({ of, flow: { kind: 'busy', what } })
    try {
      // fn runs synchronously up to its first await: a passkey prompt inside it starts straight from the tap.
      const next = await fn(() => gate.current === id)
      if (gate.current === id) setStep({ of, flow: next })
    } catch (e) {
      if (gate.current !== id) return
      setStep({ of, flow: { kind: 'error', text: errorText(e) } })
      // A passkey prompt that was closed is no answer of the network: the same one again.
      if (!isPromptCancel(e)) setFailed((f) => [...f, of])
    }
  }
  // The first tap prepares, no passkey yet: when the code is still on its way, the tap is kept and waits for it, busy ("Preparing").
  // The passkey tap (approve) comes after, with the code here by then (this step set it).
  const prepare = (request: RecoveryRequestView) =>
    cancelOn &&
    void run(request, recoveryNoticeCopy.preparing, async (live) => {
      const m = mod ?? (await inTime(lib(request.chainId)))
      setMod(m)
      // The request went, or the account changed, while the code came: no prepare goes out.
      if (!live()) return { kind: 'idle' }
      return { kind: 'ready', approve: await cancelOf(m, api, accountKey, cancelOn, request) }
    })
  const approve = (request: RecoveryRequestView, sign: Approve) =>
    void run(request, recoveryNoticeCopy.waitingPasskey, async () => {
      try {
        await sign(credential)
        // Also when the band is gone or shows another request by now: this one was cancelled, and Home says it by its own name.
        onCancelled(request)
      } finally {
        // Refused too: the request may be over by now, or another one may wait.
        void qc.invalidateQueries({ queryKey: queryKeys.recoveryRequests(accountKey) })
        void qc.invalidateQueries({ queryKey: queryKeys.guardianStatus(accountKey) })
      }
      return { kind: 'idle' }
    })

  if (!requests.length)
    return (
      <SignBanner testid="recovery-note" kicker={recoveryNoticeCopy.kicker} sentence={<span role="status">{recoveryNoticeCopy.cancelled(listOf([...new Set(off.map((r) => r.chain))]))}</span>} sub={recoveryNoticeCopy.after} label={recoveryNoticeCopy.security} onSign={onSecurity} btnTestid="recovery-security" icon={<path d="m5 11.5 4 4 8-9" />} />
    )
  // The date of the request the button cancels; with none, the first one that ends.
  const first = target ?? firstOf(requests)!
  const lines = [...off.map((r) => ({ r, text: recoveryNoticeCopy.offOn(r.chain) })), ...requests.map((r) => ({ r, text: recoveryNoticeCopy.on(r.chain, r.executeAfter) }))]
  // On Base alone it is the account; on another network, only what it has there.
  const named = lines.length > 1 || first.chainId !== HOME
  return (
    <SignBanner
      testid="recovery-note"
      kicker={recoveryNoticeCopy.kicker}
      sentence={recoveryNoticeCopy.title}
      sub={can ? recoveryNoticeCopy.sub(first.executeAfter, named ? first.chain : undefined) : recoveryNoticeCopy.subOnly(first.chain, first.executeAfter)}
      label={flow.kind === 'ready' ? recoveryNoticeCopy.confirm : named && target ? recoveryNoticeCopy.cancelOn(target.chain) : recoveryNoticeCopy.notMe}
      busy={flow.kind === 'busy' ? flow.what : null}
      disabled={!credential}
      btnTestid={flow.kind === 'ready' ? 'recovery-cancel-approve' : 'recovery-cancel'}
      icon={<path d="M11 6v6l3.5 2M11 2.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z" />}
      {...(target ? { onSign: () => (flow.kind === 'ready' ? approve(target, flow.approve) : prepare(target)) } : {})}
    >
      {lines.length > 1 || wrong?.of || (can && !credential) ? (
        <span className="grid gap-1">
          {lines.length > 1 ? lines.map(({ r, text }) => <span key={recoveryIdOf(r)}>{text}</span>) : null}
          {wrong?.of ? (
            <span className="err" role="alert">
              {wrong.of === target ? wrong.text : recoveryNoticeCopy.failedOn(wrong.of.chain, wrong.text)}
            </span>
          ) : null}
          {can && !credential ? <span>{recoveryNoticeCopy.noCredential}</span> : null}
        </span>
      ) : null}
    </SignBanner>
  )
}
