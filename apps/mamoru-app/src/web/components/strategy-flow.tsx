// otto/mamoru#617 (spec 019 T5b, T7): the strategies stage on a real account. What it says is read (lib/strategy-choice.ts);
// what it does is one passkey: an assertion over the Worker's challenge, or, for the first `70 / 30`, the signature of the
// transaction that puts the account on its policy. Either is asked for as soon as a strategy is picked, so it is there when
// the review opens (otto/mamoru#634), and nothing is requested between the hold and the passkey prompt.
import type { FundingView, OpView } from '@mamoru/domain'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys, readNow, readStrategy, type StrategyRead } from '../api/queries.ts'
import { askNow, beforeNext, isOver, lostLine, lostSends, useLostSends, useSaidHere, type LostSend } from '../lib/lost-answer.ts'
import { usd } from '../lib/money.ts'
import { errorText } from '../lib/owner-flow.ts'
import { usePasskeyReporter } from '../lib/passkey-problem.ts'
import { strategiesCopy as copy, type StageFrom, type StrategyCheck, type StrategyCost, type StrategyId } from '../lib/strategies.ts'
import { approveStrategy, askToSign, RENEW_MS, signWithPasskey, stillGood, type Approval, type Asked } from '../lib/strategy-approve.ts'
import { canChoose, mixAfter, mixNow, needsMove, strategyCost, strategyNow, vaultOf } from '../lib/strategy-choice.ts'
import { pendingApproval, settle, undecided, useSettle, type Pending, type Sent, type Which } from '../lib/strategy-sent.ts'
import { Strategies } from './strategies.tsx'

/** What is noted of an approval once it was answered. A refusal is kept for who closed the stage over it: one that is open has it. */
function endOf(its: Which & { at: number }, done: Approval, closed: boolean): Pending | null {
  if (done.ok) return { ...its, state: 'done' }
  if (!done.sent || done.lost) return null
  if (done.unsure) return { ...its, state: 'unsure', message: done.message, since: Date.now(), ...(done.why ? { why: done.why } : {}) }
  return closed ? { ...its, state: 'refused', message: done.message, ...(done.line ? { line: done.line } : {}) } : null
}

const cents = (raw: bigint): string => (raw === 0n ? '0' : usd(((raw + 9_999n) / 10_000n) * 10_000n))

export type StrategyFlowProps = {
  accountKey: string
  /** The account as its operator reads it now. */
  f: FundingView
  /** Its history; null while it was not read. */
  ops: readonly OpView[] | null
  byPool: { pool: string; monthlyPct: number | null }[] | undefined
  view: StrategyRead
  /** The one whose approval is being sent, from here or from another tab. */
  sent: Sent | null
  from: StageFrom
  /** The strategy it opens on, to approve it again. */
  at?: StrategyId
  onClose: () => void
}

export function StrategyFlow({ accountKey, f, ops, byPool, view, sent, from, at: opensOn, onClose }: StrategyFlowProps) {
  const api = useApi()
  const qc = useQueryClient()
  const { report } = usePasskeyReporter()
  /** The strategy the owner is on: picked, or under review. */
  const [review, setReview] = useState<StrategyId | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [reading, setReading] = useState(false)
  // Back to where it was opened from; to the page's title when what opened it is gone (the notice, once a choice is made).
  const [opener] = useState(() => (typeof document === 'undefined' ? null : document.activeElement))
  /** The refusal that is on screen. */
  const read = useRef<Pending | null>(null)
  useEffect(
    () => () => {
      const title = document.querySelector<HTMLElement>('main h1')
      const back = opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : title
      if (back === title) title?.setAttribute('tabindex', '-1')
      back?.focus({ preventScroll: true })
      // A refusal that was read here is not said again on Home.
      if (read.current) pendingApproval.end(accountKey, read.current, null)
      // What was asked for goes with the stage.
      qc.removeQueries({ queryKey: ['strategy-check', accountKey] })
    },
    [opener, accountKey, qc],
  )
  const moves = (s: StrategyId | null) => s !== null && needsMove(s, f)
  const move = moves(review)
  /** What is under the passkey now. The review shows this one until it ends, whatever else arrives. */
  const [signing, setSigning] = useState<Asked | null>(null)
  /** An approval that left, from this stage or from one closed before it. One that is over is of no matter to the other strategy; on the close none is looked at. */
  const left = useSyncExternalStore(pendingApproval.subscribe, () => pendingApproval.get(accountKey), () => null)
  const pending = (left?.state === 'done' || left?.state === 'refused') && review !== null && left.strategy !== review ? null : left
  useEffect(() => {
    // On the close no strategy is looked at: what was on screen until then is what was read.
    if (review !== null) read.current = reviewing && pending?.state === 'refused' ? pending : null
  }, [review, reviewing, pending])
  useSettle(accountKey, reading || !ops ? null : { view, f, ops })
  /** The strategy as the Worker has it now: what the app shows once an approval was answered, whatever it signed (ST-03). Null: it could not be read. */
  const readAgain = useCallback(async (): Promise<StrategyRead | null> => {
    const queryKey = queryKeys.strategy(accountKey)
    // One on its way may have left before the approval did: its answer is dropped.
    await qc.cancelQueries({ queryKey })
    return qc.fetchQuery({ queryKey, queryFn: () => readStrategy(api, accountKey), staleTime: 0, retry: 2, retryDelay: 600, networkMode: 'always' }).catch(() => null)
  }, [qc, api, accountKey])
  /** The account and its history as they were last read. */
  const account = () => ({ f: qc.getQueryData<FundingView>(queryKeys.funding(accountKey)) ?? f, ops: qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(accountKey))?.ops ?? [] })
  // otto/mamoru#680: the answer to a transaction was lost, in this page or in one before it. Nothing is signed while it is looked for,
  // and the stage says what came of it. One that did not arrive is of no matter to a choice that takes no transaction.
  const found = useLostSends(accountKey).find((l) => l.kind === 'strategy' && l.state !== 'asked')
  const lost = found && isOver(found) && (!move || found.closed) ? undefined : found
  useSaidHere([lost?.id, pending?.state === 'refused' ? pending.line : null])
  const [was, setWas] = useState<LostSend>()
  useEffect(() => {
    setWas(found)
    if (!was || found) return
    // Another one that left since, or a refusal that nobody has read yet, is not written over: of this one the history and the strategy say the rest.
    const now = pendingApproval.get(accountKey)
    if (!account().ops.some((o) => o.prepareId === was.id) || (now && now.state !== 'done' && now.op !== was.id)) return
    const its = { strategy: 'mix', at: was.at, op: was.id } as const
    // It was sent. What it became is what the history and the Worker say, as after any other answer (ST-03).
    const end = (view?: StrategyRead): Pending | null => settle({ state: 'unsure', ...its, message: copy.unsaved, since: Date.now() }, { view, ...account() })
    // By what was read before it is over, where another strategy was chosen after it, or it did not go through. Anything else waits for a reading that began after it was found.
    const known = end(qc.getQueryData<StrategyRead>(queryKeys.strategy(accountKey)))
    if (!known) return now?.op === was.id ? pendingApproval.set(accountKey, null) : undefined
    if (known.state === 'refused') return pendingApproval.set(accountKey, known)
    const sending: Pending = { state: 'sending', ...its }
    pendingApproval.set(accountKey, sending)
    void readAgain().then((v) => pendingApproval.end(accountKey, sending, end(v ?? undefined)))
  }, [found, was, accountKey, qc, readAgain])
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
    // Nor while it is not known yet what came of one that was found: preparing another one would hold the account's engine over it.
    enabled: review !== null && signing === null && pending === null && !lost && !(was && !found) && !reading && runs,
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
    if (pending?.state === 'done' || (pending?.state === 'sending' && pending.strategy === review)) return { state: 'taken', approval: pending.at }
    if (signing) return ready(signing)
    if (pending?.state === 'refused') return { state: 'refused', message: pending.message, approval: pending.at }
    if (lost) return reading ? { state: 'loading' } : { state: 'refused', message: lostLine(lost), ...(isOver(lost) ? {} : { unsure: true }) }
    if (pending?.state === 'unsure') return reading ? { state: 'loading' } : { state: 'refused', message: pending.message, unsure: true, approval: pending.at }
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
    if (pending?.state === 'refused') return pendingApproval.end(accountKey, pending, null)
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
    if (pending && v && read)
      pendingApproval.end(accountKey, pending, settle(pending, { view: v, ...account() }))
    setReading(false)
  }

  const approve = async (s: StrategyId, signal: AbortSignal): Promise<{ ok: true } | { ok: false; message: string | null }> => {
    if (asked?.strategy !== s || pending || undecided(pendingApproval.get(accountKey)) || (found && !isOver(found))) return { ok: false, message: copy.review.expired }
    const before = view.choice?.id ?? 0
    const left: { now: Pending | null } = { now: null }
    setSigning(asked)
    // A renewal on its way is dropped: this is the one that was read. Nothing is waited for before the prompt.
    void qc.cancelQueries({ queryKey: checkKey })
    const done = await approveStrategy({ api, qc, accountKey, asked, before, signal, sign: (closes) => signWithPasskey(accountKey, asked, closes), onSend: () => pendingApproval.set(accountKey, (left.now = { state: 'sending', strategy: s, at: Date.now(), ...('tx' in asked ? { op: asked.tx.prepareId, newestWhenSigned: before } : { before }) })), read: readAgain })
    if (!done.ok && !done.sent && done.prompt) report({ problem: done.prompt, step: 'sign' })
    // What was signed is spent, or too old: the next approval signs a new one. The other strategy's was over the account before it.
    if (done.sent) qc.removeQueries({ queryKey: ['strategy-check', accountKey], type: 'inactive' })
    if (done.sent || (!done.ok && done.spent) || !stillGood(asked)) await qc.resetQueries({ queryKey: checkKey })
    if (done.sent) {
      for (const queryKey of [queryKeys.funding(accountKey), queryKeys.ops(accountKey)]) void qc.invalidateQueries({ queryKey })
      // Only what this one left: signed out meanwhile, there is nothing to say; found meanwhile, it is said already.
      if (left.now) pendingApproval.end(accountKey, left.now, endOf(left.now, done, signal.aborted))
    }
    setSigning(null)
    return done.ok ? { ok: true } : { ok: false, message: done.message }
  }

  const keep = () =>
    void api.strategyKeep(accountKey).then(
      // Only that: a choice made meanwhile is newer than this answer.
      (v) => qc.setQueryData<StrategyRead>(queryKeys.strategy(accountKey), (old) => old && { ...old, keptPools: v.keptPools }),
      // Not stored: the notice stays, and asks again.
      () => undefined,
    )

  return (
    <Strategies
      open
      onClose={onClose}
      {...(view.choice ? {} : { onKeep: keep })}
      now={mixNow(f)}
      after={{ vault: mixAfter('vault', f, ops ?? []), mix: mixAfter('mix', f, ops ?? []) }}
      // The one in force is that until another one is taken: it is no change to choose it while another one is being sent.
      current={strategyNow(view, f, ops ?? []).strategy}
      next={strategyNow(view, f, ops ?? [], Date.now(), sent).next ?? null}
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
        // Seen: another review of it starts from what the Worker says. Its close is not one.
        const had = pendingApproval.get(accountKey)
        if (s && had?.state === 'done' && had.strategy === s) pendingApproval.end(accountKey, had, null)
      }}
      onApprove={approve}
      from={from}
      initial={opensOn ? { scene: 'review', pick: opensOn } : { scene: from === 'positions' ? 'choose' : 'intro' }}
    />
  )
}
