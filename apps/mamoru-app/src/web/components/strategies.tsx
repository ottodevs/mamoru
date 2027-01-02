// otto/mamoru#617, #661 (spec 019): an owner chooses the strategy of the account. One full-screen stage and four scenes:
// introduction, choice, review, close. Under their words a thousand grains draw the capital (strategy-grains.tsx): they go
// around the introduction, split into the two strategies, become the one picked, and the approval gathers them into it. Its
// facts show only once it is picked. Each scene leaves room for the drawing (`Art`); every place is in strategies.css.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { TURN } from '../lib/grains.ts'
import { useScrollLock } from '../lib/scroll-lock.ts'
import { MIX_OF, mixLine, mixParts, reviewNote, STRATEGIES, strategiesCopy as copy, strategyFacts, type Mix, type StageFrom, type StrategyCheck, type StrategyCost, type StrategyId, type StrategyScene, type StrategyVault } from '../lib/strategies.ts'
import { useBrowserBack, useSwipeBack } from '../lib/use-back.ts'
import { HoldButton } from './hold-button.tsx'
import { Key } from './key.tsx'
import { reducedMotion } from './motion.tsx'
import { StrategyGrains } from './strategy-grains.tsx'
import '../strategies.css'

const SCENES: readonly StrategyScene[] = ['intro', 'choose', 'review', 'done']

/** How long the words of a scene take to go, and the stage to close (strategies.css, `data-out` and `data-closing`). */
const OUT_MS = 180
/** A strategy that stays picked this long is one to ask about: arrows and quick taps go through others. */
const PICKED_MS = 150
/** The room a scene leaves for the drawing, `data-fig` for the strategy that is picked. The words say every share in it. */
const Art = ({ children }: { children?: ReactNode }) => (
  <div className="sg-art" aria-hidden="true">
    {children}
    <div data-fig />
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
  /** The one whose approval is being sent, or whose transaction is not on chain yet. */
  next?: StrategyId | null
  /** What was signed is on its way: closing no longer stops it. */
  sending?: boolean
  vault: StrategyVault
  cost: StrategyCost
  check: StrategyCheck
  /** Reads again what the review is missing: its cost, or whether the account may choose. */
  onRetry: () => void
  /**
   * The strategy the owner is on, so what the passkey signs is asked for before the hold: once it is picked, and `reviewing`
   * while it is under review. Null when there is none.
   */
  onLook?: (s: StrategyId | null, reviewing: boolean) => void
  /**
   * Asks for the passkey and sends the choice. Resolves once the choice is taken; the stage goes to its close before that, when `check` says so. `message` is what the review says when
   * it was not; null when the owner has already been told (the passkey dialog). `signal` aborts when the stage closes.
   */
  onApprove: (s: StrategyId, signal: AbortSignal) => Promise<{ ok: true } | { ok: false; message: string | null }>
  /** The tab it was opened from, which is where it goes back to. */
  from?: StageFrom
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

function Stage({ dialog, onClose, onKeep, now, after = MIX_OF, current: inForce = null, next = null, sending = false, vault, cost, check, onRetry, onLook, onApprove, from = 'portfolio', initial = { scene: 'intro' } }: StrategiesProps & { dialog: { readonly current: HTMLDialogElement | null } }) {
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

  /** Where it is now, for what was begun in the scene before. */
  const at = useRef(scene)
  at.current = scene
  const go = (to: StrategyScene) => {
    if (to === at.current) return
    setLeaving(reducedMotion() ? null : at.current)
    at.current = to
    setScene(to)
    setError(null)
    setFirst(false)
  }
  useEffect(() => {
    if (!leaving) return
    const t = setTimeout(() => setLeaving(null), OUT_MS)
    return () => clearTimeout(t)
  }, [leaving, scene])

  // Each scene starts at its title: a screen reader reads it, and Enter approves nothing by accident. A review that is back from its close
  // starts at why.
  const before = useRef(scene)
  useEffect(() => {
    title.current?.closest('.sg-scene')?.scrollTo(0, 0)
    const back = before.current === 'done' ? alert.current : null
    before.current = scene
    if (back) back.focus()
    else title.current?.focus({ preventScroll: true })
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
  /** One step back: from the review to the choice. The stage has nothing before the others, so there it closes. */
  const back = () => {
    if (scene !== 'review') leave()
    // Under the passkey prompt the review stays: Close calls it off.
    else if (!busy) go('choose')
  }
  useBrowserBack(back)
  const swipe = useSwipeBack(scene === 'review' && !busy && !closing, back)
  // Escape fades out like Close does; Android's back also arrives as `cancel`, with no key before it. A browser that insists
  // closes the dialog itself (its `close` event).
  const goBack = useRef(back)
  goBack.current = back
  useEffect(() => {
    const d = dialog.current
    let escaped = -1_000
    const key = (e: KeyboardEvent) => void (e.key === 'Escape' && (escaped = performance.now()))
    const cancel = (e: Event) => {
      if (e.target !== d) return
      e.preventDefault()
      if (performance.now() - escaped < 500) leave()
      else goBack.current()
    }
    document.addEventListener('keydown', key, true)
    d?.addEventListener('cancel', cancel)
    return () => {
      document.removeEventListener('keydown', key, true)
      d?.removeEventListener('cancel', cancel)
    }
  }, [dialog, leave])
  useEffect(() => () => request.current?.abort(), [])

  const same = pick !== null && (pick === inForce || pick === next)
  const look = useRef(onLook)
  look.current = onLook
  const reviewing = scene === 'review'
  const looked = closing || (!reviewing && (scene !== 'choose' || same)) ? null : pick
  useEffect(() => {
    if (!looked || reviewing) return look.current?.(looked, reviewing)
    const t = setTimeout(() => look.current?.(looked, false), PICKED_MS)
    return () => clearTimeout(t)
  }, [looked, reviewing])
  useEffect(() => () => look.current?.(null, false), [])

  // It is signed and on its way, or, read again, the one that nobody answered turned out to be taken.
  const settled = check.state === 'taken' && scene === 'review'
  /** The approval that the close is about. */
  const closed = useRef<number | null>(null)
  // And it was not taken: the review says why. Anything else that stops an approval now (an account that stopped) is of no matter to the close.
  const undone = check.state === 'refused' && check.approval !== undefined && check.approval === closed.current && scene === 'done' && pick !== null
  useEffect(() => {
    if (check.state === 'taken' && settled) {
      closed.current = check.approval
      go('done')
    } else if (undone) go('review')
  }, [settled, undone])

  // Chosen on another device while it was under review: there is nothing to approve, and its card says that it is the one, or is on its way.
  const moot = reviewing && same && !busy && !closing && check.state === 'ready'
  useEffect(() => {
    if (moot) go('choose')
  }, [moot])

  // The approval gives its place to a refusal: whoever was on it goes to what it says.
  const refused = check.state === 'refused'
  useEffect(() => {
    if (refused && (!document.activeElement || document.activeElement === document.body)) alert.current?.focus()
  }, [refused])

  const ready = cost.state === 'ready' && check.state === 'ready'
  /** Everything the review says, beside what is signed: a hold approves what was there when it began. */
  const onScreen = pick && ready ? [check.of, cost.usdc, mixLine(now), mixLine(after[pick]), check.warning].join('|') : undefined
  const approve = async () => {
    if (!pick || same || request.current || !ready || scene !== 'review' || closing) return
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
    go(r.ok ? 'done' : 'review')
    if (!r.ok) setError(r.message)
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
            <Key onClick={() => go('choose')} data-testid="strategies-start">
              {copy.intro.go}
            </Key>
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
          if (!pick) return setFirst(true)
          if (same) return
          // With the scene, not after it: its first frame is about this one.
          onLook?.(pick, true)
          go('review')
        }}
      >
        {heading(copy.choose.title, current)}
        <Art>
          <div className="sg-two">
            {STRATEGIES.map((s) => (
              <div key={s} data-choose={s} onClick={() => choose(s)} />
            ))}
          </div>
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
          <Key type="submit" disabled={same} data-testid="strategies-continue">
            {first ? copy.choose.first : !same ? copy.choose.go : pick === inForce ? copy.current : copy.row.moving}
          </Key>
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
          <Art />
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
              <Key
                onClick={() => {
                  title.current?.focus()
                  setError(null)
                  onRetry()
                }}
                data-testid="strategies-recheck"
              >
                {check.unsure ? copy.review.recheck : copy.review.retry}
              </Key>
            ) : (
              <HoldButton
                label={copy.review.approve}
                more={copy.review.approveWith}
                letGo={copy.review.letGo}
                short={copy.review.short}
                busy={sending ? copy.review.sending : busy ? copy.review.approving : null}
                waiting={ready || cost.state === 'unavailable' ? null : copy.review.costLoading}
                disabled={cost.state === 'unavailable'}
                of={onScreen}
                here={current && !closing}
                caution={check.state === 'ready' && !!check.warning}
                onApprove={() => void approve()}
                testid="strategies-approve"
              />
            )}
          </div>
        </div>
      ) : null,
    done: (current) => (
      <div className="sg-scene is-done">
        <Art />
        <div className="sg-title">
          {heading(copy.done.title, current)}
          <p>
            {pick ? `${copy.done.yours(pick)} ` : null}
            {copy.done.line}
          </p>
          <div className="sg-go">
            <Key onClick={leave} data-testid="strategies-finish">
              {copy.done.go[from]}
            </Key>
          </div>
        </div>
      </div>
    ),
  }

  return (
    <div className="sg-stage" data-scene={scene} data-pick={pick ?? 'none'} data-closing={closing || undefined} inert={closing}>
      <StrategyGrains scene={scene} pick={pick} now={now} busy={reviewing && (busy || sending)} />
      {reviewing ? (
        <button type="button" className="sg-round is-back" disabled={busy} onClick={back} aria-label={copy.review.back} data-testid="strategies-back">
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 9H3.5M8.5 4l-5 5 5 5" />
          </svg>
        </button>
      ) : null}
      <button type="button" className="sg-round is-close" onClick={leave} aria-label={copy.close}>
        <svg width="16" height="16" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
          <path d="M2 2l10 10M12 2L2 12" />
        </svg>
      </button>
      {SCENES.map((s) =>
        s === scene || s === leaving ? (
          <div key={s} className="sg-words" data-words={s} data-out={s !== scene || undefined} inert={s !== scene} {...(s === 'review' && s === scene ? swipe : {})}>
            {words[s](s === scene)}
          </div>
        ) : null,
      )}
    </div>
  )
}
