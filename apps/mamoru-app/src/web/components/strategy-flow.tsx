// otto/mamoru#617 (spec 019 T5b, T7): the strategies stage on a real account. What it says is read (lib/strategy-choice.ts);
// what it does is one passkey: an assertion over the Worker's challenge, or, for the first `70 / 30`, the signature of the
// transaction that puts the account on its policy. Either is asked for when the review opens, so nothing is requested between
// the hold and the passkey prompt.
import type { FundingView, OpView, StrategyView } from '@mamoru/domain'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { usd } from '../lib/money.ts'
import { errorText } from '../lib/owner-flow.ts'
import { usePasskeyReporter } from '../lib/passkey-problem.ts'
import { strategiesCopy as copy, type StrategyCheck, type StrategyCost, type StrategyId } from '../lib/strategies.ts'
import { approveStrategy, askToSign, signWithPasskey, stillGood } from '../lib/strategy-approve.ts'
import { mixNow, needsMove, strategyCost, strategyNow, vaultOf } from '../lib/strategy-choice.ts'
import { Strategies } from './strategies.tsx'

/** Asked for again this often while the review is open: what is signed is good for five minutes or more. */
const RENEW_MS = 4 * 60_000

const cents = (raw: bigint): string => (raw === 0n ? '0' : usd(((raw + 9_999n) / 10_000n) * 10_000n))

export type StrategyFlowProps = {
  accountKey: string
  /** The account as its operator reads it now. */
  f: FundingView
  /** Its history; null while it was not read. */
  ops: readonly OpView[] | null
  byPool: { pool: string; monthlyPct: number | null }[] | undefined
  view: StrategyView
  from: 'portfolio' | 'positions'
  onClose: () => void
}

export function StrategyFlow({ accountKey, f, ops, byPool, view, from, onClose }: StrategyFlowProps) {
  const api = useApi()
  const qc = useQueryClient()
  const { report } = usePasskeyReporter()
  const [review, setReview] = useState<StrategyId | null>(null)
  const [busy, setBusy] = useState(false)
  const [reading, setReading] = useState(false)
  // Back to where it was opened from; to the page's title when what opened it is gone (the notice, once a choice is made).
  const [opener] = useState(() => (typeof document === 'undefined' ? null : document.activeElement))
  useEffect(
    () => () => {
      const title = document.querySelector<HTMLElement>('main h1')
      const back = opener instanceof HTMLElement && opener.isConnected && opener !== document.body ? opener : title
      if (back === title) title?.setAttribute('tabindex', '-1')
      back?.focus({ preventScroll: true })
    },
    [opener],
  )
  const move = review !== null && needsMove(review, f)
  const checkKey = ['strategy-check', accountKey, review, move] as const
  const check = useQuery({
    queryKey: checkKey,
    queryFn: () => askToSign(api, accountKey, review!, move),
    enabled: review !== null && !busy,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchInterval: (q) => (q.state.data ? RENEW_MS : false),
    // A tab that slept past it.
    refetchOnWindowFocus: (q) => (q.state.data && !stillGood(q.state.data) ? 'always' : false),
    refetchOnReconnect: false,
  })
  const asked = check.data?.strategy === review && check.data ? check.data : null

  const shown = ((): StrategyCheck => {
    const terms = move ? { terms: [] } : {}
    if (check.isError && !check.isFetching) return { state: 'refused', message: errorText(check.error) }
    if (check.isError || !asked) return { state: 'loading', ...terms }
    if (!('tx' in asked)) return { state: 'ready' }
    const [first, ...rest] = asked.tx.summary
    return asked.tx.strategyMove.pauseEnds && first ? { state: 'ready', warning: first, terms: rest } : { state: 'ready', terms: asked.tx.summary }
  })()

  const raw = review && ops ? strategyCost(review, f, ops) : null
  const cost: StrategyCost = reading ? { state: 'loading' } : raw === null ? { state: 'unavailable' } : { state: 'ready', usdc: cents(raw) }

  const retry = async () => {
    if (check.isError) void check.refetch()
    if (raw !== null) return
    setReading(true)
    await Promise.allSettled([qc.refetchQueries({ queryKey: queryKeys.funding(accountKey) }), qc.refetchQueries({ queryKey: queryKeys.ops(accountKey) })])
    setReading(false)
  }

  /** The strategy as the Worker has it now: what the app shows, whatever was just signed (ST-03). Null: it could not be read. */
  const readAgain = (): Promise<StrategyView | null> => qc.fetchQuery({ queryKey: queryKeys.strategy(accountKey), queryFn: () => api.strategy(accountKey), staleTime: 0 }).catch(() => null)

  const approve = async (s: StrategyId, signal: AbortSignal): Promise<{ ok: true } | { ok: false; message: string | null }> => {
    if (asked?.strategy !== s) return { ok: false, message: copy.review.expired }
    setBusy(true)
    const done = await approveStrategy({ api, accountKey, asked, before: view.choice?.id ?? 0, signal, sign: () => signWithPasskey(accountKey, asked, signal), read: readAgain })
    if (!done.ok && done.prompt) report({ problem: done.prompt, step: 'sign' })
    // What was signed is spent, or too old: the next approval signs a new one.
    if (!done.ok && (done.sent || !stillGood(asked))) await qc.resetQueries({ queryKey: checkKey })
    if (done.sent) for (const queryKey of [queryKeys.funding(accountKey), queryKeys.ops(accountKey)]) void qc.invalidateQueries({ queryKey })
    setBusy(false)
    return done.ok ? { ok: true } : { ok: false, message: done.message }
  }

  const keep = () =>
    void api.strategyKeep(accountKey).then(
      (v) => qc.setQueryData(queryKeys.strategy(accountKey), v),
      // Not stored: the notice stays, and asks again.
      () => undefined,
    )

  return (
    <Strategies
      open
      onClose={onClose}
      {...(view.choice ? {} : { onKeep: keep })}
      now={mixNow(f)}
      current={strategyNow(view, f, ops ?? []).strategy}
      vault={vaultOf(f, byPool)}
      cost={cost}
      check={shown}
      onRetry={() => void retry()}
      onReview={setReview}
      onApprove={approve}
      from={from}
      initial={{ scene: from === 'positions' ? 'choose' : 'intro' }}
    />
  )
}
