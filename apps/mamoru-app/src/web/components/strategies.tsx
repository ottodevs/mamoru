// otto/mamoru#617, #661 (spec 019): an owner chooses the strategy of the account. One full-screen stage and four scenes:
// introduction, choice, review, close. Under their words a thousand grains draw the capital (strategy-grains.tsx): they go
// around the introduction, split into the two strategies, become the one picked, and the approval gathers them into it. Its
// facts show only once it is picked. Each scene leaves room for the drawing (`Art`); every place is in strategies.css.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { TURN } from '../lib/grains.ts'
import { useScrollLock } from '../lib/scroll-lock.ts'
import { MIX_OF, mixLine, mixParts, reviewNote, STRATEGIES, strategiesCopy as copy, strategyFacts, type Mix, type StrategyCheck, type StrategyCost, type StrategyId, type StrategyScene, type StrategyVault } from '../lib/strategies.ts'
import { HoldButton } from './hold-button.tsx'
import { reducedMotion } from './motion.tsx'
import { StrategyGrains } from './strategy-grains.tsx'
import '../strategies.css'

const SCENES: readonly StrategyScene[] = ['intro', 'choose', 'review', 'done']

/** How long the words of a scene take to go, and the stage to close (strategies.css, `data-out` and `data-closing`). */
const OUT_MS = 180
/** The share of each part, written in the drawing: the grains leave room for it. The rows say it to who does not see it. */
function Figure({ of, onPick }: { of: StrategyId; /** One of the two before a choice: a tap on it picks it. */ onPick?: () => void }) {
  const [core, ring] = mixParts(MIX_OF[of])
  const side = onPick !== undefined
  return (
    <div className="sg-fig" {...(side ? { 'data-choose': of, onClick: onPick } : { 'data-fig': of })}>
      <span className="sg-tag is-core">
        <b>{core!.pct}%</b>
        {side ? null : <span>{copy.drawn.vault}</span>}
      </span>
      {ring ? (
        <span className="sg-tag is-ring">
          <b>{ring.pct}%</b>
          {side ? null : <span>{copy.drawn.bitcoin}</span>}
        </span>
      ) : null}
    </div>
  )
}
/** The room a scene leaves for the drawing. */
const Art = ({ children }: { children: ReactNode }) => (
  <div className="sg-art" aria-hidden="true">
    {children}
  </div>
)

/** The same picture at the size of an icon: ninety grains, as paths. */
const MINI = 90
const grainPaths = (from: number, to: number, out: number): string =>
  Array.from({ length: to - from }, (_, n) => {
    const i = from + n
    const r = 2.05 * Math.sqrt(i + 0.5) + out
    return `M${(r * Math.cos(i * TURN) - 1.45).toFixed(1)} ${(r * Math.sin(i * TURN)).toFixed(1)}a1.45 1.45 0 1 0 2.9 0a1.45 1.45 0 1 0-2.9 0`
  }).join('')
const MINIS = Object.fromEntries(
  STRATEGIES.map((s) => {
    const lent = (MINI * MIX_OF[s].vault) / 10_000
    return [s, { vault: grainPaths(0, lent, 0), bitcoin: grainPaths(lent, MINI, 1.6) }]
  }),
) as Record<StrategyId, { vault: string; bitcoin: string }>

function MixBar({ mix }: { mix: Mix }) {
  return (
    <span className="sg-bar" aria-hidden="true">
      {mixParts(mix).map(({ part, pct }) => (
        <i key={part} data-part={part} style={{ flexGrow: pct }} />
      ))}
    </span>
  )
}

export type StrategiesProps = {
  onClose: () => void
  /** The owner says no to both: the account stays as it is. Absent when there are no pools to keep. */
  onKeep?: () => void
  /** Where the account's capital is today. */
  now: Mix
  /** Where it will be with each strategy, when it is not the plain mix. */
  after?: Record<StrategyId, Mix>
  /** The strategy in force, which is no change to choose again. */
  current?: StrategyId | null
  /** The one whose transaction is not on chain yet. */
  next?: StrategyId | null
  /** What was signed is on its way: closing no longer stops it. */
  sending?: boolean
  vault: StrategyVault
  cost: StrategyCost
  check: StrategyCheck
  /** Reads again what the review is missing: its cost, or whether the account may choose. */
  onRetry: () => void
  /** The strategy under review, so what the passkey signs is asked for before the hold; null when none is. */
  onReview?: (s: StrategyId | null) => void
  /**
   * Asks for the passkey and sends the choice. Resolves once the choice is taken. `message` is what the review says when
   * it was not; null when the owner has already been told (the passkey dialog). `signal` aborts when the stage closes.
   */
  onApprove: (s: StrategyId, signal: AbortSignal) => Promise<{ ok: true } | { ok: false; message: string | null }>
  /** The tab it was opened from, which is where it goes back to. */
  from?: 'portfolio' | 'positions'
  /** Where it opens (the catalogue and the tests; an owner always starts at the introduction). */
  initial?: { scene: StrategyScene; pick?: StrategyId }
}

export function Strategies({ open, ...props }: StrategiesProps & { open: boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  const { onClose } = props
  useScrollLock(open, onClose)
  // Before the stage's own effects: its first title takes the focus once the dialog is open.
  useLayoutEffect(() => {
    const d = ref.current
    if (open && d && !d.open) d.showModal?.()
    if (!open && d?.open) d.close()
  }, [open])
  // `close` also comes, later, for our own d.close(): only a close the browser made is news to the caller.
  return (
    <dialog ref={ref} className="sg" aria-label={copy.label} onClose={() => (open && !ref.current?.open ? onClose() : undefined)} data-testid="strategies">
      {open ? <Stage {...props} dialog={ref} /> : null}
    </dialog>
  )
}

function Stage({ dialog, onClose, onKeep, now, after = MIX_OF, current: inForce = null, next = null, sending = false, vault, cost, check, onRetry, onReview, onApprove, from = 'portfolio', initial = { scene: 'intro' } }: StrategiesProps & { dialog: { readonly current: HTMLDialogElement | null } }) {
  const [scene, setScene] = useState<StrategyScene>(initial.scene)
  const [pick, setPick] = useState<StrategyId | null>(initial.pick ?? null)
  /** The scene whose words are on their way out, under the ones coming in. */
  const [leaving, setLeaving] = useState<StrategyScene | null>(null)
  const [closing, setClosing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** `Continue` was pressed with nothing picked: it says so until one is. */
  const [first, setFirst] = useState(false)
  const title = useRef<HTMLHeadingElement>(null)
  const costLine = useRef<HTMLElement>(null)
  const alert = useRef<HTMLParagraphElement>(null)
  /** The approval in flight. A ref, not state: a second tap reads it before the first has rendered. */
  const request = useRef<AbortController | null>(null)
  // The caller's newest onClose, so its renders never start the fade out again.
  const close = useRef(onClose)
  close.current = onClose
  const titleId = useId()
  const factsId = useId()

  const go = (to: StrategyScene) => {
    setLeaving(reducedMotion() ? null : scene)
    setScene(to)
    setError(null)
    setFirst(false)
  }
  useEffect(() => {
    if (!leaving) return
    const t = setTimeout(() => setLeaving(null), OUT_MS)
    return () => clearTimeout(t)
  }, [leaving, scene])

  // Each scene starts at its title: a screen reader reads it, and Enter approves nothing by accident.
  useEffect(() => {
    title.current?.closest('.sg-scene')?.scrollTo(0, 0)
    title.current?.focus({ preventScroll: true })
  }, [scene])

  const leave = useCallback(() => {
    request.current?.abort()
    if (reducedMotion()) close.current()
    else setClosing(true)
  }, [])
  useEffect(() => {
    if (!closing) return
    const t = setTimeout(() => close.current(), OUT_MS)
    return () => clearTimeout(t)
  }, [closing])
  // Escape fades out like Close does. A browser that insists closes the dialog itself (its `close` event).
  useEffect(() => {
    const d = dialog.current
    const cancel = (e: Event) => {
      if (e.target !== d) return
      e.preventDefault()
      leave()
    }
    d?.addEventListener('cancel', cancel)
    return () => d?.removeEventListener('cancel', cancel)
  }, [dialog, leave])
  useEffect(() => () => request.current?.abort(), [])

  const review = useRef(onReview)
  review.current = onReview
  const reviewed = scene === 'review' && !closing ? pick : null
  useEffect(() => {
    review.current?.(reviewed)
    return () => review.current?.(null)
  }, [reviewed])

  // Read again, the approval that nobody answered turned out to be taken.
  const settled = check.state === 'taken' && scene === 'review'
  useEffect(() => {
    if (settled) go('done')
  }, [settled])

  // The approval gives its place to a refusal: whoever was on it goes to what it says.
  const refused = check.state === 'refused'
  useEffect(() => {
    if (refused && (!document.activeElement || document.activeElement === document.body)) alert.current?.focus()
  }, [refused])

  const same = pick !== null && (pick === inForce || pick === next)
  const ready = cost.state === 'ready' && check.state === 'ready'
  const approve = async () => {
    if (!pick || request.current || !ready) return
    const mine = new AbortController()
    request.current = mine
    setBusy(true)
    setError(null)
    // Called at once, inside the gesture; an async function also turns a throw into a refusal.
    const ask = async () => onApprove(pick, mine.signal)
    const r = await ask().catch(() => ({ ok: false as const, message: copy.review.failed }))
    if (mine.signal.aborted) return
    request.current = null
    setBusy(false)
    if (r.ok) go('done')
    else setError(r.message)
  }

  const choose = (s: StrategyId) => {
    setPick(s)
    setFirst(false)
  }
  const heading = (text: string, current: boolean) => (
    <h2 ref={current ? title : undefined} tabIndex={-1} id={current ? titleId : undefined}>
      {text}
    </h2>
  )
  const words: Record<StrategyScene, (current: boolean) => ReactNode> = {
    intro: (current) => (
      <div className="sg-scene is-intro">
        <div className="sg-title">
          {heading(copy.intro.title, current)}
          <p>{copy.intro.line}</p>
          <div className="sg-go">
            <button type="button" className="sign-btn" onClick={() => go('choose')} data-testid="strategies-start">
              {copy.intro.go}
            </button>
            <button type="button" className="sg-link" onClick={leave}>
              {copy.intro.later}
            </button>
          </div>
        </div>
      </div>
    ),
    choose: (current) => (
      <form
        className="sg-scene is-split"
        data-first={first || undefined}
        onSubmit={(e) => {
          e.preventDefault()
          if (!pick) setFirst(true)
          else if (!same) go('review')
        }}
      >
        {heading(copy.choose.title, current)}
        <Art>
          <div className="sg-two">
            {STRATEGIES.map((s) => (
              <Figure key={s} of={s} onPick={() => choose(s)} />
            ))}
          </div>
          {STRATEGIES.map((s) => (
            <Figure key={s} of={s} />
          ))}
        </Art>
        <div className="sg-body">
          <div className="sg-cards" role="radiogroup" aria-labelledby={current ? titleId : undefined}>
            {STRATEGIES.map((s) => (
              <div key={s} data-card={s}>
                <label>
                  <input type="radio" name="strategy" value={s} className="sr-only" checked={pick === s} onChange={() => choose(s)} aria-describedby={pick === s && current ? factsId : undefined} />
                  <svg className="sg-mini" viewBox="-24 -24 48 48" aria-hidden="true">
                    <path data-part="vault" d={MINIS[s].vault} />
                    <path data-part="bitcoin" d={MINIS[s].bitcoin} />
                  </svg>
                  <span className="sg-name">{copy.of[s].name}</span> <span className="sg-line">{copy.of[s].line}</span>
                  <i className="sg-dot" />
                </label>
              </div>
            ))}
          </div>
          <p className="sg-soon">{copy.choose.soon}</p>
          {/* Before a choice they only keep their room. */}
          <dl className="sg-facts" id={current ? factsId : undefined} aria-hidden={pick === null}>
            {strategyFacts(pick ?? 'mix', vault).map(({ label, value, on }) => (
              <div key={label}>
                <dt>{label}</dt>{' '}
                <dd key={pick}>
                  {value} {on ? <small>{on}</small> : null}
                </dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="sg-foot">
          <button type="submit" className="sign-btn" disabled={same} data-testid="strategies-continue">
            {first ? copy.choose.first : !same ? copy.choose.go : pick === inForce ? copy.current : copy.confirming}
          </button>
          {onKeep ? (
            <button
              type="button"
              className="sg-link"
              onClick={() => {
                onKeep()
                leave()
              }}
              data-testid="strategies-keep"
            >
              {copy.choose.keep}
            </button>
          ) : null}
          <p className="sr-only" role="status">
            {first ? copy.choose.first : ''}
          </p>
        </div>
      </form>
    ),
    review: (current) =>
      pick ? (
        <div className="sg-scene is-split">
          {heading(copy.review.title, current)}
          <Art>
            <Figure of={pick} />
          </Art>
          <div className="sg-body">
            <dl className="sg-rows">
              {([['now', now], ['after', after[pick]]] as const).map(([when, mix]) => (
                <div key={when}>
                  <dt>{copy.review[when]}</dt>
                  <dd>
                    <MixBar mix={mix} />
                    <span className="sg-mix">{mixLine(mix)}</span>
                  </dd>
                </div>
              ))}
              <div>
                <dt>{copy.review.cost}</dt>
                <dd>
                  <span role="status" ref={current ? costLine : undefined} tabIndex={-1}>
                    {cost.state === 'ready' ? copy.review.costOf(cost.usdc) : cost.state === 'loading' ? copy.review.costLoading : copy.review.costUnavailable}
                  </span>
                  {cost.state === 'unavailable' ? (
                    <button
                      type="button"
                      className="sg-link"
                      onClick={() => {
                        // The button goes while the cost is read again: the focus stays on the line that will say it.
                        costLine.current?.focus()
                        onRetry()
                      }}
                    >
                      {copy.review.retry}
                    </button>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt>{copy.review.later[0]}</dt>
                <dd>{copy.review.later[1]}</dd>
              </div>
            </dl>
            <p className="sg-note">{reviewNote(pick, now, after[pick])}</p>
            {check.state === 'ready' && check.warning ? (
              <p className="sg-note sg-warn" role="status" data-testid="strategies-warning">
                {check.warning}.
              </p>
            ) : null}
            {(check.state === 'ready' || check.state === 'loading') && check.terms ? (
              <details className="sg-terms" data-testid="strategies-terms">
                <summary>{copy.review.terms}</summary>
                {check.terms.length ? (
                  <ul>
                    {check.terms.map((line, i) => (
                      <li key={i}>{line}.</li>
                    ))}
                  </ul>
                ) : (
                  <p>{copy.review.costLoading}</p>
                )}
              </details>
            ) : null}
          </div>
          <div className="sg-foot">
            {error || check.state === 'refused' ? (
              <p className="sg-error" role="alert" ref={current ? alert : undefined} tabIndex={-1}>
                {check.state === 'refused' ? check.message : error}
              </p>
            ) : null}
            {check.state === 'refused' ? (
              <button
                type="button"
                className="sign-btn"
                onClick={() => {
                  title.current?.focus()
                  setError(null)
                  onRetry()
                }}
                data-testid="strategies-recheck"
              >
                {check.unsure ? copy.review.recheck : copy.review.retry}
              </button>
            ) : (
              <HoldButton label={copy.review.approve} more={copy.review.approveWith} letGo={copy.review.letGo} short={copy.review.short} busy={sending ? copy.review.sending : busy ? copy.review.approving : null} disabled={!ready} of={check.state === 'ready' ? check.of : undefined} onApprove={() => void approve()} testid="strategies-approve" />
            )}
            <button type="button" className="sg-link" disabled={busy} onClick={() => go('choose')}>
              {copy.review.back}
            </button>
          </div>
        </div>
      ) : null,
    done: (current) => (
      <div className="sg-scene is-done">
        <Art>
          <Figure of={pick ?? 'mix'} />
        </Art>
        <div className="sg-title">
          {heading(copy.done.title, current)}
          <p>{copy.done.line}</p>
          <div className="sg-go">
            <button type="button" className="sign-btn" onClick={leave} data-testid="strategies-finish">
              {copy.done.go[from]}
            </button>
          </div>
        </div>
      </div>
    ),
  }

  return (
    <div className="sg-stage" data-scene={scene} data-pick={pick ?? 'none'} data-closing={closing || undefined} inert={closing}>
      <StrategyGrains scene={scene} pick={pick} now={now} busy={busy || sending} />
      <button type="button" className="sg-close" onClick={leave} aria-label={copy.close}>
        <svg width="16" height="16" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
          <path d="M2 2l10 10M12 2L2 12" />
        </svg>
      </button>
      {SCENES.map((s) =>
        s === scene || s === leaving ? (
          <div key={s} className="sg-words" data-words={s} data-out={s !== scene || undefined} inert={s !== scene}>
            {words[s](s === scene)}
          </div>
        ) : null,
      )}
    </div>
  )
}
