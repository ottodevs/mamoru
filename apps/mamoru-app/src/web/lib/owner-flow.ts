import type { Hex0x, OpView, OwnerSignature, OwnerTxToSign, TransferPlan, TransferRequest } from '@mamoru/domain'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { sentRow } from './at-once.ts'
import { approveOnce, beforeNext, isOver, lostLine, lostSends, SearchOver, useLostHere, usePrompt, useSaidHere } from './lost-answer.ts'
import { failedLine } from './ops.ts'
import { PasskeyError } from './passkey.ts'
import { askedFor, isPromptCancel, signOwnerTx, storedCredential } from './passkey-sign.ts'
import { promptProblemOf, usePasskeyReporter } from './passkey-problem.ts'

const USDC_DECIMALS = 6

export const flowCopy = {
  cancelled: 'Passkey closed. Nothing was signed.',
  apiFailed: 'Mamoru did not answer. Try again.',
}

/** "12.5" USDC to base units. Null when the text is not a positive amount with at most 6 decimals. */
export function parseUsdc(text: string): string | null {
  const t = text.trim()
  if (!/^\d+(\.\d{0,6})?$/.test(t)) return null
  const [whole = '0', frac = ''] = t.split('.')
  const raw = (whole + frac.padEnd(USDC_DECIMALS, '0')).replace(/^0+(?=\d)/, '')
  return /^0+$/.test(raw) ? null : raw
}

export function isAddress(s: string): s is Hex0x {
  return /^0x[0-9a-fA-F]{40}$/.test(s.trim())
}

export function errorText(e: unknown): string {
  if (isPromptCancel(e)) return flowCopy.cancelled
  if (e instanceof ApiRequestError || e instanceof PasskeyError) return e.message
  return e instanceof Error && e.message && e.name !== 'TimeoutError' ? e.message : flowCopy.apiFailed
}

export type OwnerKind = 'activate' | 'transfer' | 'stop' | 'renew'
type Prepared = { tx: OwnerTxToSign; reduce?: TransferPlan['reduce']; receive?: TransferPlan['receive']; divergence?: TransferPlan['divergence']; held?: TransferPlan['held'] }

const SUBMIT: Record<OwnerKind, (api: ApiClient) => ApiClient['activate']> = {
  activate: (api) => api.activate,
  transfer: (api) => api.transfer,
  stop: (api) => api.stop,
  renew: (api) => api.renew,
}

/** What each one is in the account's history. */
const SENT_AS = { activate: 'activate', transfer: 'transfer', stop: 'exit', renew: 'renew' } as const satisfies Record<OwnerKind, string>

const toPrepared = (plan: TransferPlan): Prepared => ({ tx: plan.ownerTx, reduce: plan.reduce, receive: plan.receive, divergence: plan.divergence, held: plan.held })

/**
 * otto/mamoru#155 (security review on 1c54819): the only thing ever allowed out of `accept` and into the submit
 * body is its `acceptDivergence` field — never a spread of `accept` itself. `approve`'s `accept` parameter is
 * typed narrowly, but nothing stops a caller from passing something else at runtime (Review's buttons call
 * `onApprove()` with no arguments precisely so this never happens from a click, but this is the last line of
 * defense regardless): accessing `.acceptDivergence` on an unrelated object such as a React SyntheticEvent is
 * simply `undefined`, safely ignored, never spread into the request — no leaked event internals, no circular
 * refs reaching `JSON.stringify`.
 */
export function withAcceptance(sig: OwnerSignature, accept?: Pick<OwnerSignature, 'acceptDivergence'>): OwnerSignature {
  const acceptDivergence = (accept as { acceptDivergence?: OwnerSignature['acceptDivergence'] } | null | undefined)?.acceptDivergence
  return acceptDivergence ? { ...sig, acceptDivergence } : sig
}

/**
 * A withdrawal refused because what the owner reviewed is no longer what it would do: the price moved past the accepted
 * quote, or (otto/mamoru#618, spec 020 HB-14) the engine bought or sold held bitcoin meanwhile. Nothing was sent: the review
 * shows the new numbers.
 */
export const planIsStale = (e: unknown): boolean => e instanceof ApiRequestError && (e.code === 'PRICE_DIVERGENCE_STALE' || e.code === 'HOLD_STALE')

/**
 * otto/mamoru#155: what `approve()`'s catch does on a 409 PRICE_DIVERGENCE_STALE (the owner's accepted quote
 * moved past, between prepare and this submit). Clears the prepared plan FIRST, unconditionally, so there is
 * nothing left to submit while the re-prepare is in flight; if the re-prepare itself fails, `prepared` stays
 * cleared rather than reverting to the stale one, so nothing stays submittable either way. On success the UI
 * re-renders from the fresh plan's own `divergence` (a brand new object), which is never equal to whatever the
 * owner had ticked before, so the acceptance never carries over.
 */
export async function recoverFromStaleDivergence(
  accountKey: string,
  body: TransferRequest,
  transferPrepare: ApiClient['transferPrepare'],
  setPrepared: (p: Prepared | null) => void,
  setError: (e: string | null) => void,
): Promise<void> {
  setPrepared(null)
  try {
    setPrepared(toPrepared(await transferPrepare(accountKey, body)))
  } catch (e) {
    setError(errorText(e))
  }
}

/**
 * otto/mamoru#202: which prepare may still set state. Each prepare takes a new id; a reset (an edit of the form, a close)
 * moves past it, so a reply that lands after it is dropped instead of showing a plan, or an error, for an earlier request.
 */
export class RequestGate {
  private n = 0
  begin(): number {
    return ++this.n
  }
  cancel(): void {
    this.n++
  }
  current(id: number): boolean {
    return id === this.n
  }
}

/**
 * One owner action: the API prepares a Safe transaction, the passkey signs its safeTxHash, the API submits it.
 * Preparing and signing are two taps, so the passkey prompt always runs inside a user gesture.
 * otto/mamoru#682, `atOnce`: the result is there as soon as what the passkey signed leaves. One that was refused goes back to where it came from.
 */
export function useOwnerAction(accountKey: string | undefined, kind: OwnerKind, opts: { /** What did not happen, where the default ("nothing was signed and nothing changed") would be false. */ lead?: string; /** False: its screen is closed, and says nothing of it. */ open?: boolean; /** What it shows next does not need Mamoru's answer. A screen that does not say so waits for it. */ atOnce?: boolean } = {}) {
  const api = useApi()
  const qc = useQueryClient()
  const [prepared, setPrepared] = useState<Prepared | null>(null)
  const [busy, setBusy] = useState<null | 'preparing' | 'signing' | 'checking'>(null)
  const [error, setError] = useState<string | null>(null)
  // otto/mamoru#587: the step stopped on a passkey prompt that is told in the dialog, not in `error`.
  const [stopped, setStopped] = useState(false)
  const [result, setResult] = useState<OpView | null>(null)
  // otto/mamoru#680: the approval whose answer this screen lost. What it says of it is what is known by now.
  const [lostId, setLostId] = useState<string | null>(null)
  const lost = useLostHere(accountKey, lostId, opts.open)
  const said = useRef(lost)
  said.current = lost
  // It was taken and did not go through: nothing is on its way, and it can be approved again.
  const [failed, setFailed] = useState<OpView | null>(null)
  useSaidHere([opts.open === false ? null : failed?.opId])
  // otto/mamoru#155: kept so a PRICE_DIVERGENCE_STALE on submit can re-prepare with the same inputs and show
  // the fresh warning, instead of just failing. Irrelevant, and never read, for any kind but 'transfer'.
  const lastTransferBody = useRef<TransferRequest | undefined>(undefined)
  const gate = useRef(new RequestGate())
  const prompt = usePrompt()
  // A flow that left the page says nothing more; what became of a lost send is then Home's to say.
  useEffect(() => () => gate.current.cancel(), [])
  // otto/mamoru#587: the passkey dialog this flow opened goes with the flow: unmounted, or its plan moved on.
  const { report, forget } = usePasskeyReporter()
  const latest = useRef({ accountKey, prepared })
  latest.current = { accountKey, prepared }
  useEffect(() => forget, [accountKey, prepared, forget])

  /** otto/mamoru#680: nothing of this kind is approved while nobody knows what came of the last one. */
  const waits = useCallback((): boolean => {
    const other = accountKey ? lostSends.open(accountKey, SENT_AS[kind]) : undefined
    if (other) setError(lostLine(other))
    return !!other
  }, [accountKey, kind])

  const prepare = useCallback(
    async (body?: TransferRequest) => {
      if (!accountKey) return null
      if (waits()) return null
      const id = gate.current.begin()
      setError(null)
      setStopped(false)
      setBusy('preparing')
      setLostId(null)
      setFailed(null)
      lostSends.dropNever(accountKey, SENT_AS[kind])
      // otto/mamoru#155: clear whatever was prepared (and so whatever was ticked) before requesting a fresh
      // plan. Normally already null here (the form isn't shown while a Review is up), but this makes it true
      // unconditionally rather than assumed.
      setPrepared(null)
      try {
        const said = await beforeNext(api, qc, accountKey, SENT_AS[kind])
        if (!gate.current.current(id)) return null
        if (said) {
          setError(said)
          return null
        }
        let p: Prepared
        if (kind === 'transfer') {
          if (!body) throw new Error('Enter an address and an amount.')
          lastTransferBody.current = body
          p = toPrepared(await api.transferPrepare(accountKey, body))
        } else {
          p = { tx: kind === 'activate' ? await api.activatePrepare(accountKey) : kind === 'renew' ? await api.renewPrepare(accountKey) : await api.stopPrepare(accountKey) }
        }
        if (!gate.current.current(id)) return null
        setPrepared(p)
        return p
      } catch (e) {
        if (gate.current.current(id)) setError(errorText(e))
        return null
      } finally {
        if (gate.current.current(id)) setBusy(null)
      }
    },
    [accountKey, api, kind, qc, waits],
  )

  /** `accept`: PriceDivergenceWarning.acceptDivergence, present only when the owner ticked the warning box. */
  const approve = useCallback(
    async (accept?: Pick<OwnerSignature, 'acceptDivergence'>) => {
      if (!accountKey || !prepared || waits()) return null
      if (Date.parse(prepared.tx.expiresAt) < Date.now()) {
        setPrepared(null)
        setError('That approval expired. Tap again to refresh it.')
        return null
      }
      setError(null)
      setStopped(false)
      setBusy('signing')
      const id = gate.current.begin()
      const shown = () => gate.current.current(id)
      const body = kind === 'transfer' ? lastTransferBody.current : undefined
      try {
        const op = await approveOnce({
          api,
          qc,
          what: { id: prepared.tx.prepareId, accountKey, kind: SENT_AS[kind], ...(body ? { amountUsdc: body.amountUsdc } : {}) },
          signal: prompt.next(),
          sign: (signal) => signOwnerTx(prepared.tx, askedFor(prepared.tx, storedCredential(accountKey)), signal),
          send: (sig) => SUBMIT[kind](api)(accountKey, withAcceptance(sig, accept)),
          onSend: () => {
            if (!opts.atOnce || !shown()) return
            setResult(sentRow({ id: prepared.tx.prepareId, kind: SENT_AS[kind], at: Date.now(), state: 'sent', ...(body ? { amountUsdc: body.amountUsdc } : {}) }))
            setBusy(null)
          },
          onLost: () => {
            if (!shown()) return
            setLostId(prepared.tx.prepareId)
            setBusy('checking')
          },
        })
        if (shown()) {
          setPrepared(null)
          setResult(op.state === 'failed' ? null : op)
          if (op.state === 'failed') setFailed(op)
        }
        await Promise.all([
          qc.invalidateQueries({ queryKey: queryKeys.funding(accountKey) }),
          qc.invalidateQueries({ queryKey: queryKeys.ops(accountKey) }),
        ])
        return op
      } catch (e) {
        // otto/mamoru#587: only the prompt may open the passkey dialog. A submit that fails after the signature is not "you closed the
        // prompt", and Try again must never sign and send twice.
        const problem = promptProblemOf(e)
        if (problem) {
          if (shown()) setStopped(true)
          report(
            { problem, step: 'sign', retry: () => void approveRef.current?.(accept), ...(opts.lead ? { lead: opts.lead } : {}) },
            () => latest.current.accountKey === accountKey && latest.current.prepared === prepared,
          )
          return null
        }
        // Closed meanwhile: Home says what came of it.
        if (!shown()) return null
        setResult(null)
        const no = e instanceof SearchOver ? e.refusal : undefined
        if (e instanceof SearchOver) {
          // It is spent. What is said of it is why it was refused, or what is kept of it for as long as it is so.
          setPrepared(null)
          if (!no) return null
        }
        // otto/mamoru#155: the accepted quote went stale between prepare and this submit. Never refused and
        // never executed at a worse price than what was shown; never left submittable on the old numbers
        // either. See recoverFromStaleDivergence for exactly what "cleared first" means here.
        if (kind === 'transfer' && planIsStale(no) && lastTransferBody.current) {
          await recoverFromStaleDivergence(accountKey, lastTransferBody.current, api.transferPrepare, setPrepared, setError)
          return null
        }
        // otto/mamoru#618 (H-06): a Stop prepared before the engine bought or sold held bitcoin. It is prepared again, for the owner to read and sign.
        if (kind === 'stop' && planIsStale(no)) {
          await prepare()
          return null
        }
        setError(errorText(no ?? e))
        return null
      } finally {
        if (shown()) setBusy(null)
      }
    },
    [accountKey, api, kind, prepare, prepared, prompt, qc, report, opts.lead, opts.atOnce],
  )

  const approveRef = useRef<typeof approve | null>(null)
  approveRef.current = approve

  const reset = useCallback(() => {
    gate.current.cancel()
    prompt.close()
    // Read here: not said again on Home.
    if (said.current && isOver(said.current)) lostSends.close(said.current.id)
    setLostId(null)
    setFailed(null)
    setPrepared(null)
    setError(null)
    setStopped(false)
    setResult(null)
    setBusy(null)
  }, [prompt])

  const why = error ?? (failed ? failedLine(failed) : lost && isOver(lost) ? lostLine(lost) : null)
  return { prepared, busy, error: why, stopped: stopped || why !== null, result, prepare, approve, reset }
}

/** The operator holds no such approval any more (it ran out, or the operator started again): nothing was sent, and the same file takes a new one. */
export const approvalGone = (e: unknown): boolean => ['PREPARE_EXPIRED', 'PREPARE_NOT_FOUND'].includes(codeOf(e))
const codeOf = (e: unknown): string => String((e as { code?: unknown } | null)?.code)

/**
 * otto/mamoru#615: what the operator refuses on what a node just told it, before it uses the approval. The node may be behind, so
 * the very same approval can pass a moment later.
 */
const MAY_BE_BEHIND = ['GUARDIAN_STALE', 'RECOVERY_PENDING', 'NO_RECOVERY_PENDING', 'GUARDIAN_READ_UNAVAILABLE']
/** The operator says that this approval is used up (it has no field for it yet): it is not sent again. */
const usedUp = (e: unknown): boolean => /\bused up\b/i.test(e instanceof Error ? e.message : '')
/** The operator says itself that nothing changed and that nothing of it can land later, also with a status that would leave it open. */
export const toldUnchanged = (e: unknown): boolean => [...MAY_BE_BEHIND, 'GUARDIAN_SEND_FAILED'].includes(codeOf(e))

/**
 * Sends an approval of the recovery (set-up, removal, cancel), and once more after `waitMs` when the refusal may be a node behind:
 * no second passkey prompt for it. The operator uses an approval once, so the second send never makes a second transaction. When it
 * had been used up after all, what the first answer said stands.
 */
export async function sendApproval<T>(send: () => Promise<T>, waitMs = 3_000): Promise<T> {
  try {
    return await send()
  } catch (first) {
    if (!MAY_BE_BEHIND.includes(codeOf(first)) || usedUp(first)) throw first
    await new Promise((r) => setTimeout(r, waitMs))
    return send().catch((e: unknown) => {
      throw approvalGone(e) ? first : e
    })
  }
}
