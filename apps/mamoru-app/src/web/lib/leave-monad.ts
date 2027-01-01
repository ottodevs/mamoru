import type { OpView, OwnerTxToSign, WhatsNew } from '@mamoru/domain'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiRequestError, useApi } from '../api/client.ts'
import { queryKeys, useOps } from '../api/queries.ts'
import { approveOnce, beforeNext, isOver, lostLine, lostSends, SearchOver, useLostSends, usePrompt, useSaidHere } from './lost-answer.ts'
import { errorText } from './owner-flow.ts'
import { askedFor, signOwnerTx, storedCredential } from './passkey-sign.ts'

/**
 * otto/mamoru#428 (spec 014): leaving Monad. One screen, one decision, one passkey prompt per step: first on Monad (the
 * Safe there ends Mamoru's access and sends its USDC home), then on Base (the account moves to the Base-only mix). A
 * passkey assertion signs one Safe transaction and a Safe's transaction hash names its chain, so each chain takes its
 * own prompt; a Safe on Monad whose engine cannot sell the WMON it holds takes one more, the sale, before its return.
 *
 * Every step is prepared before its button is live, so a tap goes straight to the passkey (a prompt must run inside a
 * user gesture) and the lines shown are exactly the ones about to be signed (spec 014 threats S17).
 */
export type LeaveKind = 'monad-sell' | 'return-home' | 'renew'
export type LeaveStep = WhatsNew['steps'][number] & { kind: LeaveKind }

/** The steps of a base-v8 offer that names a Monad step, or null: anything else is not this screen's. */
export function leaveSteps(w: WhatsNew | undefined | null): LeaveStep[] | null {
  if (!w || w.policy !== 'base-v8') return null
  const steps = w.steps.filter((s): s is LeaveStep => s.kind === 'monad-sell' || s.kind === 'return-home' || s.kind === 'renew')
  if (steps.length !== w.steps.length || !steps.some((s) => s.chain === 'monad')) return null
  return steps
}

export const leaveMonadCopy = {
  // C1, the Home card.
  cardTitle: 'Bring your Monad funds to Base',
  cardBody: 'Mamoru has moved your Monad position to USDC. Approve to bring it to your Safe on Base and put it to work in USDC/cbBTC.',
  review: 'Review',
  // C2, the authorization screen.
  title: 'Leave Monad',
  onMonad: 'On Monad',
  onBase: 'On Base',
  approve: (k: LeaveKind) => (k === 'monad-sell' ? 'Approve sale on Monad' : k === 'return-home' ? 'Approve on Monad' : 'Approve on Base'),
  approved: 'Approved',
  preparing: 'Preparing',
  signing: 'Waiting for passkey',
  sending: 'Sending',
  failed: 'That step did not go through. Nothing moved. You can approve it again.',
  // C3, progress and done.
  stepDone: (n: number, of: number) => (n === 1 && of === 2 ? 'Step 1 of 2 done. Your USDC is on its way to Base' : `Step ${n} of ${of} done`),
  done: 'Done. Mamoru will put it to work when it arrives',
  unwinding: 'Mamoru is still moving your Monad position to USDC. Try again in a few minutes',
  expired: 'That approval expired. Tap again to refresh it.',
}

/** A prepared approval past its time, or one whose time cannot be read: never signed, prepared again. */
export function expired(tx: Pick<OwnerTxToSign, 'expiresAt'>, now = Date.now()): boolean {
  const at = Date.parse(tx.expiresAt)
  return !(at > now)
}

/**
 * Where a step stands. `done` only on the chain's word: the operator's view marks it, or the operation this screen sent
 * for it is confirmed. A signature that was sent is `sent` until then, and open again if its operation failed.
 */
export type StepState = 'open' | 'sent' | 'done'
export function stepState(step: Pick<LeaveStep, 'done'>, sent: Pick<OpView, 'opId' | 'state'> | undefined, ops: readonly Pick<OpView, 'opId' | 'state'>[]): StepState | 'failed' {
  if (step.done) return 'done'
  if (!sent) return 'open'
  const now = ops.find((o) => o.opId === sent.opId) ?? sent
  return now.state === 'confirmed' ? 'done' : now.state === 'failed' ? 'failed' : 'sent'
}

/** What each step is when its answer is lost (otto/mamoru#680). */
const SENT_AS = { 'monad-sell': 'sale', 'return-home': 'return', renew: 'renew' } as const

/** Codes that mean the Monad position is not all USDC yet (or its transaction is on its way): the step waits. */
const UNWINDING = new Set(['MONAD_UNWIND_PENDING', 'STOP_IN_FLIGHT'])
const said = (e: unknown): string => (e instanceof ApiRequestError && e.code && UNWINDING.has(e.code) ? leaveMonadCopy.unwinding : errorText(e))

type Held = { tx: OwnerTxToSign | null; error: string | null; preparing: boolean }
const EMPTY: Held = { tx: null, error: null, preparing: false }

/**
 * `baseKey`: the Base account. `monadKey`: the same owner's account on Monad. `home`: the Base Safe's address, where the
 * Monad Safe's USDC goes (the Worker refuses any other). `steps`: the operator's view, re-read as the flow moves.
 */
export function useLeaveMonad(baseKey: string, monadKey: string, home: string, steps: LeaveStep[], open: boolean) {
  const api = useApi()
  const qc = useQueryClient()
  const [held, setHeld] = useState<Partial<Record<LeaveKind, Held>>>({})
  /** The operation each signature became, as the operator answered the submit. */
  const [sent, setSent] = useState<Partial<Record<LeaveKind, OpView>>>({})
  const [signing, setSigning] = useState<LeaveKind | null>(null)
  // otto/mamoru#680: the steps whose answer was lost, in this page or in one before it: each waits until it is known.
  const lostMonad = useLostSends(monadKey)
  const lostBase = useLostSends(baseKey)
  const lostOf = useCallback((kind: LeaveKind) => (kind === 'renew' ? lostBase : lostMonad).find((l) => l.kind === SENT_AS[kind] && l.state !== 'asked'), [lostBase, lostMonad])
  const keyOf = useCallback((kind: LeaveKind) => (kind === 'renew' ? baseKey : monadKey), [baseKey, monadKey])
  // One that this screen is sending is `signing`; one that it sent before it was closed is not.
  const isChecking = useCallback((kind: LeaveKind): boolean => {
    const l = lostOf(kind)
    return signing === kind ? !!l && !isOver(l) : lostSends.checking(keyOf(kind), SENT_AS[kind])
  }, [keyOf, lostOf, signing])
  useSaidHere(open ? steps.map((s) => lostOf(s.kind)?.id) : [])
  const asking = useRef(new Set<LeaveKind>())
  const prompt = usePrompt()
  useEffect(() => void (open || prompt.close()), [open, prompt])
  const monadOps = useOps(monadKey, open).data?.ops
  const baseOps = useOps(baseKey, open).data?.ops
  const stateOf = useCallback((s: LeaveStep) => stepState(s, sent[s.kind], (s.chain === 'monad' ? monadOps : baseOps) ?? []), [baseOps, monadOps, sent])

  const refresh = useCallback(() => {
    void Promise.all([baseKey, monadKey].flatMap((k) => [qc.invalidateQueries({ queryKey: queryKeys.funding(k) }), qc.invalidateQueries({ queryKey: queryKeys.ops(k) })]))
  }, [baseKey, monadKey, qc])

  const prepare = useCallback(
    async (kind: LeaveKind) => {
      if (asking.current.has(kind)) return
      asking.current.add(kind)
      setHeld((h) => ({ ...h, [kind]: { tx: h[kind]?.tx ?? null, error: null, preparing: true } }))
      try {
        const before = await beforeNext(api, qc, keyOf(kind), SENT_AS[kind])
        if (before) return setHeld((h) => ({ ...h, [kind]: { tx: null, error: lostSends.checking(keyOf(kind), SENT_AS[kind]) ? null : before, preparing: false } }))
        const tx = kind === 'monad-sell' ? await api.monadSellPrepare(monadKey) : kind === 'return-home' ? await api.returnHomePrepare(monadKey, home) : await api.renewPrepare(baseKey)
        setHeld((h) => ({ ...h, [kind]: { tx, error: null, preparing: false } }))
      } catch (e) {
        setHeld((h) => ({ ...h, [kind]: { tx: null, error: said(e), preparing: false } }))
      } finally {
        asking.current.delete(kind)
      }
    },
    [api, baseKey, home, keyOf, monadKey, qc],
  )

  const isDone = useCallback((s: LeaveStep) => stateOf(s) === 'done', [stateOf])
  const isSent = useCallback((s: LeaveStep) => stateOf(s) === 'sent', [stateOf])
  /** The steps that can be prepared now: the first Monad step still to do (the return waits for the sale) and the Base one; none that is on its way. */
  const preparable = useCallback((): LeaveKind[] => {
    const monad = steps.find((s) => s.chain === 'monad' && !isDone(s))
    const base = steps.find((s) => s.chain === 'base' && !isDone(s))
    const ready = (s: LeaveStep) => stateOf(s) === 'open' && !isChecking(s.kind)
    return [...(monad && !monad.waiting && ready(monad) ? [monad.kind] : []), ...(base && ready(base) ? [base.kind] : [])]
  }, [isChecking, isDone, stateOf, steps])

  // An operation that failed after it was sent: the step is open again and says so; nothing is counted as done.
  const failed = steps.filter((s) => stateOf(s) === 'failed').map((s) => s.kind).join(',')
  useEffect(() => {
    if (!failed) return
    const kinds = failed.split(',') as LeaveKind[]
    setSent((x) => Object.fromEntries(Object.entries(x).filter(([k]) => !kinds.includes(k as LeaveKind))))
    setHeld((h) => ({ ...h, ...Object.fromEntries(kinds.map((k) => [k, { tx: null, preparing: false, error: leaveMonadCopy.failed }])) }))
  }, [failed])

  // Prepared as soon as the screen is open and whenever a step becomes the next one: never from a tap that must sign.
  const wanted = open ? preparable().join(',') : ''
  useEffect(() => {
    for (const k of wanted ? (wanted.split(',') as LeaveKind[]) : []) {
      if (!held[k]?.tx && !held[k]?.error && !held[k]?.preparing) void prepare(k)
    }
  }, [wanted, held, prepare])

  /** One tap on a step's button: its passkey prompt when it is prepared and fresh, else it is prepared again (no prompt). */
  const approve = useCallback(
    async (kind: LeaveKind) => {
      const cur = held[kind]
      if (signing || cur?.preparing || sent[kind] || isChecking(kind)) return
      const accountKey = keyOf(kind)
      // Read by who taps: a step is also prepared by itself, which takes nothing away.
      lostSends.dropNever(accountKey, SENT_AS[kind])
      if (!cur?.tx) return void prepare(kind)
      if (expired(cur.tx)) {
        setHeld((h) => ({ ...h, [kind]: { ...EMPTY } }))
        await prepare(kind)
        setHeld((h) => ({ ...h, [kind]: { tx: h[kind]?.tx ?? null, preparing: false, error: h[kind]?.error ?? leaveMonadCopy.expired } }))
        return
      }
      setSigning(kind)
      const { tx } = cur
      try {
        const op = await approveOnce({
          api,
          qc,
          what: { id: tx.prepareId, accountKey, kind: SENT_AS[kind] },
          sign: (signal) => signOwnerTx(tx, askedFor(tx, storedCredential(baseKey)), signal),
          send: (sig) => (kind === 'monad-sell' ? api.monadSell(monadKey, sig) : kind === 'return-home' ? api.returnHome(monadKey, sig) : api.renew(baseKey, sig)),
          signal: prompt.next(),
        })
        setSent((x) => ({ ...x, [kind]: op }))
        setHeld((h) => ({ ...h, [kind]: { ...EMPTY } }))
      } catch (e) {
        // It is spent, and is prepared again; what is said of it is why it was refused, or what is kept.
        const no = e instanceof SearchOver ? e.refusal : e
        setHeld((h) => ({ ...h, [kind]: { tx: e instanceof SearchOver ? null : tx, preparing: false, error: no ? said(no) : null } }))
      } finally {
        setSigning(null)
        refresh()
      }
    },
    [api, baseKey, held, isChecking, keyOf, monadKey, prepare, prompt, qc, refresh, sent, signing],
  )

  const total = steps.length
  const doneCount = steps.filter(isDone).length
  /** What was said of a step that did not arrive, or of one that failed. */
  const errorOf = (kind: LeaveKind): string | null => {
    const l = lostOf(kind)
    return held[kind]?.error ?? (l && isOver(l) ? lostLine(l) : null)
  }
  return { held, signing, isChecking, errorOf, approve, isDone, isSent, total, doneCount, finished: doneCount === total }
}

export type LeaveMonad = ReturnType<typeof useLeaveMonad>
