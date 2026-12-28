// otto/mamoru#617 (spec 019; the stones, option A of 27 Dec 2026): an owner chooses the strategy of the account. One
// full-screen stage and four scenes: introduction, choice, review, close. The two stones of the mark never leave the stage:
// they part to become the two strategies, and the one chosen goes on to the review and the close. Its facts open only once
// it is picked. Only `data-scene` and `data-pick` change; every place and every movement is in strategies.css.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useScrollLock } from '../lib/scroll-lock.ts'
import { MIX_OF, mixLine, mixParts, reviewNote, STRATEGIES, strategiesCopy as copy, type Mix, type StrategyCheck, type StrategyCost, type StrategyId, type StrategyVault } from '../lib/strategies.ts'
import { HoldButton } from './hold-button.tsx'
import { reducedMotion } from './motion.tsx'
import '../strategies.css'

export type StrategyScene = 'intro' | 'choose' | 'review' | 'done'
const SCENES: readonly StrategyScene[] = ['intro', 'choose', 'review', 'done']

/** How long the words of a scene take to go, and the stage to close (strategies.css, `data-out` and `data-closing`). */
const OUT_MS = 180
const SEAL = '/seal-mamoru.png'

/** The mark's two stones (its vector, y up). Their sizes in strategies.css make the small one 30 % of the ink of the pair. */
export const STONES = {
  large: {
    box: '7 7 851 1021',
    path: 'M3780 10279 c-979 -30 -2030 -310 -2512 -672 -627 -469 -991 -1218 -1123 -2307 -219 -1819 80 -3923 749 -5258 318 -635 762 -1149 1279 -1478 620 -396 1424 -562 2186 -453 924 133 1683 746 2438 1969 1054 1707 1446 2548 1663 3570 136 643 155 1265 54 1816 -151 828 -556 1493 -1174 1931 -120 85 -388 237 -565 320 -849 399 -1889 594 -2995 562z',
  },
  small: {
    box: '706 446 346 574',
    path: 'M8780 5862 c0 -215 -126 -954 -244 -1427 -139 -561 -214 -784 -842 -2507 -640 -1756 -633 -1738 -610 -1743 264 -58 765 -23 1140 80 1229 337 2180 1514 2287 2830 87 1079 -692 2406 -1633 2779 -90 35 -98 34 -98 -12z',
  },
}

/** Shapes pressed into the paper, with no ink yet: the strategies to come. */
const RELIEF = [
  'M52 8C92 2 132 26 140 66C148 108 116 142 74 143C34 144 8 112 10 72C12 38 24 13 52 8Z',
  'M70 14C112 10 144 40 142 76C140 116 100 134 62 130C28 126 6 102 12 66C17 36 38 17 70 14Z',
  'M60 6C104 0 126 34 134 78C142 120 112 146 72 145C30 144 10 118 14 78C18 40 28 10 60 6Z',
]

function Stone({ role, shape }: { role: 'vault' | 'mix-large' | 'mix-small'; shape: keyof typeof STONES }) {
  return (
    <span className={`sg-stone is-${shape}`} data-stone={role}>
      <i className="sg-shade" />
      <span className="sg-lift">
        <svg viewBox={STONES[shape].box}>
          <path transform="translate(0,1036) scale(.1,-.1)" d={STONES[shape].path} />
        </svg>
      </span>
    </span>
  )
}

/** Interest, falling on the stone grain by grain: five on the vault, three on `70 / 30`. */
const Grains = ({ of, n }: { of: StrategyId; n: number }) => (
  <span className="sg-grains" data-grains={of}>
    {Array.from({ length: n }, (_, i) => (
      <i key={i} />
    ))}
  </span>
)

function MixBar({ mix }: { mix: Mix }) {
  return (
    <span className="sg-bar" aria-hidden="true">
      {mixParts(mix).map(({ part, pct }) => (
        <i key={part} data-part={part} style={{ flexGrow: pct }} />
      ))}
    </span>
  )
}

/** What opens under the strategy that is picked: where the capital goes, at what rate, on what terms. */
function Sheet({ of, vault }: { of: StrategyId; vault: StrategyVault }) {
  const t = copy.sheet
  if (of === 'mix')
    return (
      <>
        <MixBar mix={MIX_OF.mix} />
        <span className="sg-chips">
          <span className="sg-chip is-lent">{t.lent(vault)}</span> <span className="sg-chip">{t.held}</span>
        </span>
        <span className="sg-trades">{t.trades}</span>
      </>
    )
  const facts = [...(vault.ratePct === null ? [] : [[t.rate, t.rateOf(vault.ratePct)]]), t.lock]
  return (
    <>
      <span className="sg-chips">
        <span className="sg-chip is-lent">{vault.label}</span> <span className="sg-chip">{t.chain}</span>
      </span>
      <span className="sg-facts">
        {facts.map(([label, value]) => (
          <span key={label}>
            <small>{label}</small> <b>{value}</b>
          </span>
        ))}
      </span>
    </>
  )
}

/** A sheet opens to the height of its own words, whatever the vault is called and however they wrap (`--fit-*`). */
function useSheetFit(ref: { readonly current: HTMLElement | null }, scene: StrategyScene): void {
  useLayoutEffect(() => {
    const el = ref.current
    const sheets = el && scene === 'choose' ? [...el.querySelectorAll<HTMLElement>('[data-sheet]')] : []
    if (!el || !sheets.length) return
    const fit = () => {
      for (const s of sheets) el.style.setProperty(`--fit-${s.dataset.sheet}`, `${s.offsetHeight}px`)
    }
    fit()
    const seen = new ResizeObserver(fit)
    for (const s of sheets) seen.observe(s)
    return () => seen.disconnect()
  }, [ref, scene])
}

/** The light follows the mouse: the stones lean a little and their shadows fall away from it. Not on touch. */
function useLight(ref: { readonly current: HTMLElement | null }): void {
  useEffect(() => {
    const el = ref.current
    if (!el || reducedMotion()) return
    let frame = 0
    const move = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        el.style.setProperty('--lx', String(1 - (2 * e.clientX) / window.innerWidth))
        el.style.setProperty('--ly', String(1 - (2 * e.clientY) / window.innerHeight))
      })
    }
    el.addEventListener('pointermove', move, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('pointermove', move)
    }
  }, [ref])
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
  const title = useRef<HTMLHeadingElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const costLine = useRef<HTMLElement>(null)
  const alert = useRef<HTMLParagraphElement>(null)
  /** The approval in flight. A ref, not state: a second tap reads it before the first has rendered. */
  const request = useRef<AbortController | null>(null)
  // The caller's newest onClose, so its renders never start the fade out again.
  const close = useRef(onClose)
  close.current = onClose
  const titleId = useId()
  const sheetId = useId()
  useLight(dialog)
  useSheetFit(stage, scene)

  const go = (to: StrategyScene) => {
    setLeaving(reducedMotion() ? null : scene)
    setScene(to)
    setError(null)
  }
  useEffect(() => {
    if (!leaving) return
    const t = setTimeout(() => setLeaving(null), OUT_MS)
    return () => clearTimeout(t)
  }, [leaving, scene])

  // Each scene starts at its title: a screen reader reads it, and Enter approves nothing by accident.
  useEffect(() => {
    dialog.current?.scrollTo(0, 0)
    title.current?.focus({ preventScroll: true })
  }, [scene, dialog])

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

  // The seal is stamped the moment the close shows: its image is fetched during the review.
  useEffect(() => {
    if (scene === 'review') new Image().src = SEAL
  }, [scene])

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

  const heading = (text: string, current: boolean) => (
    <h2 className="sg-in d1" ref={current ? title : undefined} tabIndex={-1} id={current ? titleId : undefined}>
      {text}
    </h2>
  )
  const words: Record<StrategyScene, (current: boolean) => ReactNode> = {
    intro: (current) => (
      <div className="sg-title">
        {heading(copy.intro.title, current)}
        <p className="sg-in d2">{copy.intro.line}</p>
        <div className="sg-go sg-in d3">
          <button type="button" className="sign-btn" onClick={() => go('choose')} data-testid="strategies-start">
            {copy.intro.go}
          </button>
          <button type="button" className="sg-link" onClick={leave}>
            {copy.intro.later}
          </button>
        </div>
      </div>
    ),
    choose: (current) => (
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (pick && !same) go('review')
        }}
      >
        <div className="sg-title">{heading(copy.choose.title, current)}</div>
        <div role="radiogroup" aria-labelledby={current ? titleId : undefined}>
          {STRATEGIES.map((s) => (
            <div key={s} className="sg-card" data-card={s} data-on={pick === s || undefined}>
              <label>
                <input type="radio" name="strategy" value={s} className="sr-only" checked={pick === s} onChange={() => setPick(s)} aria-describedby={pick === s && current ? sheetId : undefined} />
                <span className="sg-name">{copy.of[s].name}</span> <span className="sg-line">{copy.of[s].line}</span>
              </label>
              <div className="sg-sheet" id={pick === s && current ? sheetId : undefined} aria-hidden={pick !== s}>
                <div data-sheet={s}>
                  <Sheet of={s} vault={vault} />
                </div>
              </div>
            </div>
          ))}
        </div>
        <p className="sg-soon">{copy.choose.soon}</p>
        <div className="sg-foot sg-in d2">
          <button type="submit" className="sign-btn" disabled={!pick || same} data-testid="strategies-continue">
            {!same ? copy.choose.go : pick === inForce ? copy.current : copy.confirming}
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
        </div>
      </form>
    ),
    review: (current) =>
      pick ? (
        <div className="sg-review">
          {heading(copy.review.title, current)}
          <dl className="sg-rows">
            {([['now', now], ['after', after[pick]]] as const).map(([when, mix]) => (
              <div key={when} className="sg-in d2">
                <dt>{copy.review[when]}</dt>
                <dd>
                  <MixBar mix={mix} />
                  <span className="sg-mix">{mixLine(mix)}</span>
                </dd>
              </div>
            ))}
            <div className="sg-in d3">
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
            <div className="sg-in d3">
              <dt>{copy.review.later[0]}</dt>
              <dd>{copy.review.later[1]}</dd>
            </div>
          </dl>
          <p className="sg-note sg-in d3">{reviewNote(pick, now, after[pick])}</p>
          {check.state === 'ready' && check.warning ? (
            <p className="sg-note sg-warn" role="status" data-testid="strategies-warning">
              {check.warning}.
            </p>
          ) : null}
          {(check.state === 'ready' || check.state === 'loading') && check.terms ? (
            <details className="sg-terms sg-in d3" data-testid="strategies-terms">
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
          <div className="sg-acts sg-in d3">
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
      <div className="sg-title">
        {heading(copy.done.title, current)}
        <p className="sg-in d2">{copy.done.line}</p>
        <div className="sg-go sg-in d3">
          <button type="button" className="sign-btn" onClick={leave} data-testid="strategies-finish">
            {copy.done.go[from]}
          </button>
        </div>
      </div>
    ),
  }

  return (
    <div ref={stage} className="sg-stage" data-scene={scene} data-pick={pick ?? 'none'} data-closing={closing || undefined} inert={closing}>
      <button type="button" className="sg-close" onClick={leave} aria-label={copy.close}>
        <svg width="16" height="16" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
          <path d="M2 2l10 10M12 2L2 12" />
        </svg>
      </button>
      <div className="sg-box">
        <div aria-hidden="true">
          <div className="sg-relief">
            {RELIEF.map((d, i) => (
              <svg key={i} viewBox="0 0 150 150">
                <path d={d} />
              </svg>
            ))}
          </div>
          {scene === 'done' ? (
            <div className="sg-water">
              <svg className="sg-ripples" viewBox="-1 -1 2 2">
                <circle r="1" />
                <circle r="1" />
              </svg>
            </div>
          ) : null}
          {STRATEGIES.map((s) => (
            <i key={s} className="sg-ring" data-ring={s} />
          ))}
          <Stone role="vault" shape="large" />
          <Stone role="mix-large" shape="large" />
          <Stone role="mix-small" shape="small" />
          <Grains of="vault" n={5} />
          <Grains of="mix" n={3} />
          {scene === 'done' ? <img className="sg-seal" src={SEAL} width={64} height={64} alt="" /> : null}
        </div>
        {SCENES.map((s) =>
          s === scene || s === leaving ? (
            <div key={s} className="sg-words" data-words={s} data-out={s !== scene || undefined} inert={s !== scene}>
              {words[s](s === scene)}
            </div>
          ) : null,
        )}
      </div>
    </div>
  )
}
