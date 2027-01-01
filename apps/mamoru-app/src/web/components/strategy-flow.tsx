// otto/mamoru#617 (spec 019 T5b, T7): the strategies stage on a real account. What it says is read (lib/strategy-choice.ts);
// what it does is one passkey: an assertion over the Worker's challenge, or, for the first `70 / 30`, the signature of the
// transaction that puts the account on its policy. Either is asked for as soon as a strategy is picked, so it is there when
// the review opens (otto/mamoru#634), and nothing is requested between the hold and the passkey prompt.
import type { FundingView, OpView, StrategyView } from '@mamoru/domain'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys, readNow } from '../api/queries.ts'
import { askNow, beforeNext, isOver, lostLine, lostSends, useLostSends, useSaidHere, type LostSend } from '../lib/lost-answer.ts'
import { usd } from '../lib/money.ts'
import { errorText } from '../lib/owner-flow.ts'
import { usePasskeyReporter } from '../lib/passkey-problem.ts'
import { strategiesCopy as copy, type StrategyCheck, type StrategyCost, type StrategyId } from '../lib/strategies.ts'
import { approveStrategy, askToSign, outcomeOf, RENEW_MS, signWithPasskey, stillGood, taken, type Asked } from '../lib/strategy-approve.ts'
import { canChoose, mixAfter, mixNow, needsMove, strategyCost, strategyNow, vaultOf } from '../lib/strategy-choice.ts'
import { pendingApproval, type Sent } from '../lib/strategy-sent.ts'
import { Strategies } from './strategies.tsx'
import { showToast } from './toast.tsx'

const cents = (raw: bigint): string => (raw === 0n ? '0' : usd(((raw + 9_999n) / 10_000n) * 10_000n))

export type StrategyFlowProps = {
  accountKey: string
  /** The account as its operator reads it now. */
  f: FundingView
  /** Its history; null while it was not read. */
  ops: readonly OpView[] | null
  byPool: { pool: string; monthlyPct: number | null }[] | undefined
  view: StrategyView
  /** The one whose approval is being sent, from here or from another tab. */
  sent: Sent | null
  from: 'portfolio' | 'positions'
  onClose: () => void
}

export function StrategyFlow({ accountKey, f, ops, byPool, view, sent, from, onClose }: StrategyFlowProps) {
  const api = useApi()
  const qc = useQueryClient()
  const { report } = usePasskeyReporter()
  /** The strategy the owner is on: picked, or under review. */
  const [review, setReview] = useState<StrategyId | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [reading, setReading] = useState(false)
  // Back to where it was opened from; to the page's title when what opened it is gone (the notice, once a choice is made).
  const [opener] = useState(() => (typeof document === 'undefined' ? null : document.activeElement))
  useEffect(
    () => () => {
      const title = document.querySelector<HTMLElement>('main h1')
      const back = opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : title
      if (back === title) title?.setAttribute('tabindex', '-1')
      back?.focus({ preventScroll: true })
      if (pendingApproval.get(accountKey)?.state === 'done') pendingApproval.set(accountKey, null)
      // What was asked for goes with the stage.
      qc.removeQueries({ queryKey: ['strategy-check', accountKey] })
    },
    [opener, accountKey, qc],
  )
  const moves = (s: StrategyId | null) => s !== null && needsMove(s, f)
  const move = moves(review)
  /** What is under the passkey now. The review shows this one until it ends, whatever else arrives. */
  const [signing, setSigning] = useState<Asked | null>(null)
  /** An approval that left, from this stage or from one closed before it. One that is done is of no matter to the other strategy. */
  const left = useSyncExternalStore(pendingApproval.subscribe, () => pendingApproval.get(accountKey), () => null)
  const pending = left?.state === 'done' && left.strategy !== review ? null : left
  /** The strategy as the Worker has it now: what the app shows once an approval was answered, whatever it signed (ST-03). Null: it could not be read. */
  const readAgain = useCallback(async (): Promise<StrategyView | null> => {
    const queryKey = queryKeys.strategy(accountKey)
    // One on its way may have left before the approval did: its answer is dropped.
    await qc.cancelQueries({ queryKey })
    return qc.fetchQuery({ queryKey, queryFn: () => api.strategy(accountKey), staleTime: 0, retry: 2, retryDelay: 600, networkMode: 'always' }).catch(() => null)
  }, [qc, api, accountKey])
  // otto/mamoru#680: the answer to a transaction was lost, in this page or in one before it. Nothing is signed while it is looked for,
  // and the stage says what came of it. One that did not arrive is of no matter to a choice that takes no transaction.
  const found = useLostSends(accountKey).find((l) => l.kind === 'strategy' && l.state !== 'asked')
  const lost = found && isOver(found) && (!move || found.closed) ? undefined : found
  useSaidHere([lost?.id])
  const last = useRef<LostSend | undefined>(undefined)
  useEffect(() => {
    const was = last.current
    last.current = found
    if (!was || found) return
    const op = qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(accountKey))?.ops.find((o) => o.prepareId === was.id)
    if (!op) return
    if (op.state === 'failed') return pendingApproval.set(accountKey, { state: 'refused', message: copy.review.failed })
    // It was sent. What it became is what the Worker says, as after any other answer (ST-03).
    const before = (op.choice?.id ?? 1) - 1
    pendingApproval.set(accountKey, { state: 'sending', strategy: 'mix', at: Date.now() })
    void readAgain().then((v) =>
      pendingApproval.set(accountKey, taken(v, 'mix', before) ? { state: 'done', strategy: 'mix' } : { state: 'unsure', strategy: 'mix', before, move: true, message: copy.unsaved, at: Date.now() }),
    )
  }, [found, accountKey, qc, readAgain])
  const runs = canChoose(f)
  const keyOf = (s: StrategyId | null) => ['strategy-check', accountKey, s, moves(s)] as const
  const checkKey = keyOf(review)
  const check = useQuery({
    queryKey: checkKey,
    queryFn: async () => {
      const said = move ? await beforeNext(api, qc, accountKey, 'strategy') : null
      if (said) throw new Error(said)
      return askToSign(api, accountKey, review!, move)
    },
    enabled: review !== null && signing === null && pending === null && !lost && !reading && runs,
    staleTime: Infinity,
    // Going from one strategy to the other and back asks once: a transaction being prepared holds the account's engine.
    gcTime: RENEW_MS,
    retry: false,
    // Renewed only for who is about to sign it.
    refetchInterval: (q) => (reviewing && q.state.data && q.state.status === 'success' ? Math.max(1_000, q.state.data.askedAt + RENEW_MS - Date.now()) : false),
    // A tab that slept past it.
    refetchOnWindowFocus: (q) => (reviewing && q.state.data && !stillGood(q.state.data) ? 'always' : false),
    refetchOnReconnect: false,
  })
  const asked = signing ?? (check.data?.strategy === review && check.data ? check.data : null)

  const ready = (a: Asked): StrategyCheck => ({ state: 'ready', of: a.of, ...('tx' in a ? { terms: a.terms, ...(a.pauseEnds ? { warning: copy.review.pauseEnds } : {}) } : {}) })
  const shown = ((): StrategyCheck => {
    // otto/mamoru#682: what the owner had to do is done once it is signed. If it is refused or lost, the review is back and says it.
    if (pending?.state === 'done' || (pending?.state === 'sending' && pending.strategy === review)) return { state: 'taken' }
    if (signing) return ready(signing)
    if (pending?.state === 'refused') return { state: 'refused', message: pending.message }
    if (lost) return reading ? { state: 'loading' } : { state: 'refused', message: lostLine(lost), ...(isOver(lost) ? {} : { unsure: true }) }
    if (pending?.state === 'unsure') return reading ? { state: 'loading' } : { state: 'refused', message: pending.message, unsure: true }
    if (!runs) return { state: 'refused', message: copy.review.unavailable }
    if (check.isError && !check.isFetching) return { state: 'refused', message: errorText(check.error) }
    if (pending || check.isError || !asked) return { state: 'loading', ...(move ? { terms: [] } : {}) }
    return ready(asked)
  })()

  const raw = review && ops ? strategyCost(review, f, ops) : null
  const cost: StrategyCost = raw !== null ? { state: 'ready', usdc: cents(raw) } : reading || (!ops && qc.isFetching({ queryKey: queryKeys.ops(accountKey) }) > 0) ? { state: 'loading' } : { state: 'unavailable' }

  /** The account and its history, read after this call began. False when one of them was not. */
  const readAccount = async (): Promise<boolean> => {
    const read = await Promise.all([readNow(qc, queryKeys.funding(accountKey)), readNow(qc, queryKeys.ops(accountKey))])
    return read.every(Boolean)
  }

  const retry = async () => {
    if (pending?.state === 'refused') return pendingApproval.set(accountKey, null)
    if (lost && isOver(lost)) {
      lostSends.close(lost.id)
      // What was prepared before it ended did not ask about it.
      return void qc.resetQueries({ queryKey: checkKey })
    }
    if (lost) {
      // It is asked about all the time: now as well.
      askNow()
      setReading(true)
      await readAccount()
      return setReading(false)
    }
    if (pending && pending.state !== 'unsure') return
    if (check.isError && !pending) void check.refetch()
    if (!pending && runs && raw !== null) return
    setReading(true)
    const [v, read] = await Promise.all([pending ? readAgain() : null, readAccount()])
    if (pending && v && read) {
      const account = qc.getQueryData<FundingView>(queryKeys.funding(accountKey)) ?? f
      const at = strategyNow(v, account, qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(accountKey))?.ops ?? [])
      const outcome = outcomeOf(pending, v, at.strategy ?? at.next ?? null)
      if (outcome !== 'unsure') pendingApproval.set(accountKey, outcome === 'done' ? { state: 'done', strategy: pending.strategy } : null)
    }
    setReading(false)
  }

  const approve = async (s: StrategyId, signal: AbortSignal): Promise<{ ok: true } | { ok: false; message: string | null }> => {
    if (asked?.strategy !== s || pending || (found && !isOver(found))) return { ok: false, message: copy.review.expired }
    const before = view.choice?.id ?? 0
    setSigning(asked)
    // A renewal on its way is dropped: this is the one that was read. Nothing is waited for before the prompt.
    void qc.cancelQueries({ queryKey: checkKey })
    const done = await approveStrategy({ api, qc, accountKey, asked, before, signal, sign: (closes) => signWithPasskey(accountKey, asked, closes), onSend: () => pendingApproval.set(accountKey, { state: 'sending', strategy: s, at: Date.now() }), read: readAgain })
    if (!done.ok && !done.sent && done.prompt) report({ problem: done.prompt, step: 'sign' })
    // What was signed is spent, or too old: the next approval signs a new one. The other strategy's was over the account before it.
    if (done.sent) qc.removeQueries({ queryKey: ['strategy-check', accountKey], type: 'inactive' })
    if (done.sent || (!done.ok && done.spent) || !stillGood(asked)) await qc.resetQueries({ queryKey: checkKey })
    if (done.sent) {
      for (const queryKey of [queryKeys.funding(accountKey), queryKeys.ops(accountKey)]) void qc.invalidateQueries({ queryKey })
      pendingApproval.set(accountKey, done.ok ? { state: 'done', strategy: s } : done.unsure && !done.lost ? { state: 'unsure', strategy: s, before, move: 'tx' in asked, message: done.message, at: Date.now() } : null)
      // The stage was closed over it: what the page showed meanwhile is not so, and it is said there. Home has a line of its own for one that is looked for.
      if (signal.aborted && !done.ok && !done.lost) showToast({ text: done.message }, 8_000)
    }
    setSigning(null)
    return done.ok ? { ok: true } : { ok: false, message: done.message }
  }

  const keep = () =>
    void api.strategyKeep(accountKey).then(
      // Only that: a choice made meanwhile is newer than this answer.
      (v) => qc.setQueryData<StrategyView>(queryKeys.strategy(accountKey), (old) => (old ? { ...old, keptPools: v.keptPools } : v)),
      // Not stored: the notice stays, and asks again.
      () => undefined,
    )

  const at = strategyNow(view, f, ops ?? [], Date.now(), sent)
  return (
    <Strategies
      open
      onClose={onClose}
      {...(view.choice ? {} : { onKeep: keep })}
      now={mixNow(f)}
      after={{ vault: mixAfter('vault', f, ops ?? []), mix: mixAfter('mix', f, ops ?? []) }}
      current={at.strategy}
      next={at.next ?? null}
      sending={pending?.state === 'sending'}
      vault={vaultOf(f, byPool)}
      cost={cost}
      check={shown}
      onRetry={() => void retry()}
      onLook={(s, now) => {
        // Asked for a while ago: another one is on its way before the review shows it. Not before: nobody may sign it.
        const old = s && now ? qc.getQueryData<Asked>(keyOf(s)) : undefined
        if (old && !signing && Date.now() >= old.askedAt + RENEW_MS) void qc.resetQueries({ queryKey: keyOf(s), exact: true })
        setReview(s)
        setReviewing(now)
        // Seen: another review starts from what the Worker says.
        if (pendingApproval.get(accountKey)?.state === 'done') pendingApproval.set(accountKey, null)
      }}
      onApprove={approve}
      from={from}
      initial={{ scene: from === 'positions' ? 'choose' : 'intro' }}
    />
  )
}
