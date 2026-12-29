// otto/mamoru#616: the head of an ink sheet: a word in the serif, one line under it, and the stroke that fills a segment per
// step (lib/sumi-stage.ts, its own chunk). Without WebGL2 the same segments are painted in CSS; with reduced motion the
// stroke changes with no movement. It draws what `steps` says and decides nothing.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react'
import type { SumiStage } from '../lib/sumi-stage.ts'
import '../ink-sheet.css'

/** One step of the stroke. `done`: whether its segment is full, or how much of it (a wait that runs). */
export type InkStep = { id: string; name: string; label: string; done: boolean | number }

const EASE = 'cubic-bezier(.23,1,.32,1)'
const engine = () => import('../lib/sumi-stage.ts')
/** The engine's chunk, ahead of the tap that opens a sheet. */
export const preloadInk = (): void => void engine().catch(() => undefined)

const lessMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
const full = (steps: readonly InkStep[]) => steps.every((s) => s.done === true)
/** The steps that are done now and were not. */
const gains = (was: readonly InkStep[], steps: readonly InkStep[]) => steps.flatMap((s, i) => (s.done === true && was[i]?.done !== true ? [i] : []))

export const CloseMark = () => (
  <svg width="16" height="16" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
    <path d="M3 3l8 8M11 3l-8 8" />
  </svg>
)

/**
 * `at`: the step the detail under the head shows; `onPick`: it can be changed (absent: the steps are only shown).
 * `wash`: a recovery waits, so the ink is thinned. `seal`: the last step ends with the seal (Mamoru certified), a mark that can
 * be pressed again. `heading` and `why` change with the ink, not before it.
 */
export function InkHead({ title, onClose, heading, why, risk = false, steps, at, onPick, wash = false, seal = false, headingTestid }: { title: string; onClose?: (() => void) | undefined; heading: string; why: ReactNode; risk?: boolean; steps: readonly InkStep[]; at?: string | undefined; onPick?: (id: string) => void; wash?: boolean; seal?: boolean; headingTestid?: string }) {
  const root = useRef<HTMLElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const mark = useRef<HTMLButtonElement>(null)
  const print = useRef<HTMLCanvasElement>(null)
  const dusk = useRef<HTMLDivElement>(null)
  const word = useRef<HTMLParagraphElement>(null)
  const line = useRef<HTMLParagraphElement>(null)
  const stage = useRef<SumiStage | null>(null)
  const sealed = seal && !wash && full(steps)
  const [paint, setPaint] = useState<'none' | 'ink' | 'flat'>('none')
  // While the last step plays, the head keeps the words of before until the ink lights, and the seal its place until it lands.
  const [held, setHeld] = useState<{ heading: string; why: ReactNode } | null>(null)
  const [unlit, setUnlit] = useState(false)
  const [unstamped, setUnstamped] = useState(false)
  const now = { heading, why, steps, wash, sealed }
  const latest = useRef(now)
  const drawn = useRef(now)
  latest.current = now
  const key = `${steps.map((s) => Number(s.done)).join()}|${wash}`
  const [prev, setPrev] = useState({ key, ...now })
  if (prev.key !== key || prev.heading !== heading) {
    setPrev({ key, ...now })
    if (prev.key !== key) {
      const plays = paint === 'ink' && sealed && !prev.wash && gains(prev.steps, steps).length === 1 && !lessMotion()
      setHeld(plays ? { heading: prev.heading, why: prev.why } : null)
      setUnlit(plays)
      setUnstamped(plays)
    }
  }

  const sheet = () => root.current?.closest<HTMLElement>('[data-ink-sheet]') ?? null
  const stamp = async () => {
    const { printSeal } = await engine()
    if (mark.current && print.current) printSeal(print.current, mark.current.offsetWidth, 11)
  }

  useEffect(() => {
    let live = true
    // A canvas for each stage, made here and not by React: its graphics context goes back with it when the sheet closes.
    const canvas = document.createElement('canvas')
    canvas.className = 'ink-canvas'
    canvas.setAttribute('aria-hidden', 'true')
    engine().then(
      ({ SumiStage: Stage }) => {
        if (!live || !root.current || !bar.current || !mark.current) return
        root.current.append(canvas)
        try {
          stage.current = new Stage({
            canvas,
            bar: bar.current,
            mark: mark.current,
            markCanvas: print.current,
            on: {
              dusk: () => dusk.current?.animate([{ opacity: 0 }, { opacity: 0.66, offset: 0.3, easing: 'linear' }, { opacity: 0.66, offset: 0.6, easing: 'cubic-bezier(.45,0,.55,1)' }, { opacity: 0 }], { duration: 2700, easing: 'cubic-bezier(.45,0,.55,1)' }),
              ignite: () => {
                setUnlit(false)
                sheet()?.animate([{ transform: 'none' }, { transform: 'translateY(-3px) scale(1.006)', offset: 0.14 }, { transform: 'none' }], { duration: 620, easing: EASE })
              },
              reveal: () => setHeld(null),
              stamp: () => {
                setUnstamped(false)
                sheet()?.animate([{ transform: 'none', easing: 'cubic-bezier(.2,.9,.3,1)' }, { transform: 'translateY(5px) scale(.986)', offset: 0.14 }, { transform: 'translateY(5px) scale(.987)', offset: 0.46, easing: 'cubic-bezier(.5,0,.2,1)' }, { transform: 'translateY(-1px) scale(1.0015)', offset: 0.76 }, { transform: 'none' }], { duration: 640 })
              },
            },
          })
        } catch {
          canvas.remove()
          setPaint('flat')
          return
        }
        const { steps: s, wash: w, sealed: done } = latest.current
        const to = s.map((x) => x.done)
        drawn.current = latest.current
        setPaint('ink')
        if (done || w || lessMotion()) stage.current.settle(to, { glow: done, wash: w })
        else stage.current.pour(to, { ms: 520, stagger: 110 })
      },
      () => live && setPaint('flat'),
    )
    // The words on the seal are drawn in the serif: again once it is here.
    const serif = () => {
      if (!live) return
      stage.current?.face()
      if (latest.current.sealed) void stamp()
    }
    void document.fonts?.load('15px "Noto Serif"', 'Mamoru certified').then(serif, serif)
    return () => {
      live = false
      stage.current?.destroy()
      stage.current = null
      canvas.remove()
    }
  }, [])

  useLayoutEffect(() => {
    const was = drawn.current
    drawn.current = latest.current
    const st = stage.current
    const to = steps.map((s) => s.done)
    const still = lessMotion()
    if (!st) return void (sealed && stamp())
    if (was === latest.current) return
    const gained = gains(was.steps, steps)
    const lost = steps.some((s, i) => Number(s.done) < Number(was.steps[i]?.done ?? 0))
    const partial = steps.some((s) => typeof s.done === 'number')
    if (!gained.length && !lost && was.wash === wash && !partial) return
    if (still || wash || was.wash || (sealed && gained.length !== 1)) st.settle(to, { glow: sealed, wash })
    else if (lost) st.undo(to)
    else if (partial || gained.length !== 1) st.pour(to)
    else if (sealed) return st.full(gained[0]!)
    else st.charge(gained[0]!, steps.filter((s) => s.done === true).length, to)
    if (sealed) void stamp()
  }, [key])

  // The ink stopped halfway (a hidden tab, a graphics context lost): the words and the seal do not wait for it.
  const playing = held !== null || unstamped
  useEffect(() => {
    if (!playing) return
    const t = setTimeout(() => {
      setHeld(null)
      setUnlit(false)
      setUnstamped(false)
      void stamp()
    }, 8000)
    return () => clearTimeout(t)
  }, [playing])

  // The word that changes: it comes up from the paper, larger when the ink lights.
  const shown = held ?? { heading, why }
  const before = useRef(shown.heading)
  useLayoutEffect(() => {
    if (before.current === shown.heading) return
    before.current = shown.heading
    if (lessMotion()) return
    const big = sealed
    word.current?.animate([{ opacity: 0, transform: big ? 'translateY(16px) scale(.94)' : 'translateY(9px)' }, { opacity: 1, transform: 'none' }], { duration: big ? 760 : 280, easing: EASE })
    line.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: big ? 900 : 280, delay: big ? 180 : 40, easing: 'ease', fill: 'backwards' })
  }, [shown.heading, sealed])

  const lean = (e: PointerEvent<HTMLButtonElement>): [number, number] => {
    const b = e.currentTarget.getBoundingClientRect()
    return [(e.clientX - b.left - b.width / 2) / b.width, (e.clientY - b.top - b.height / 2) / b.height]
  }
  const stamped = sealed && !unstamped
  const n = steps.length
  return (
    <header className="ink-head" ref={root} data-flat={paint === 'flat' || undefined}>
      <h2 className="ink-title" tabIndex={-1} data-title="">
        {title}
      </h2>
      {onClose ? (
        <button type="button" className="ink-x" onClick={onClose} aria-label="Close">
          <CloseMark />
        </button>
      ) : null}
      <div className="ink-glow" data-on={(sealed && !unlit) || undefined} aria-hidden="true">
        <b />
      </div>
      <p className="ink-word" data-risk={risk || undefined} data-testid={headingTestid} ref={word}>
        {shown.heading}
      </p>
      <p className="ink-why" ref={line}>
        {shown.why}
      </p>
      <div className="ink-bar" ref={bar} aria-hidden="true">
        {steps.map((s, i) => (
          <i key={s.id} data-on={s.done === true || undefined} style={{ '--at': i / n, '--part': Number(s.done) } as CSSProperties} />
        ))}
      </div>
      <ol className="ink-steps" aria-label="Steps" style={{ '--n': n } as CSSProperties}>
        {steps.map((s, i) => (
          <li key={s.id} style={{ '--at': i / n } as CSSProperties} data-done={s.done === true} data-testid={`ink-step-${s.id}`}>
            {onPick ? (
              <button type="button" aria-current={at === s.id ? 'step' : undefined} aria-label={s.label} onClick={() => onPick(s.id)}>
                <span>{s.name}</span>
              </button>
            ) : (
              <div aria-current={at === s.id ? 'step' : undefined}>
                <span aria-hidden="true">{s.name}</span>
                <span className="sr-only">{s.label}</span>
              </div>
            )}
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="ink-seal"
        ref={mark}
        data-on={stamped || undefined}
        aria-label="Mamoru certified. Press the seal again."
        aria-hidden={stamped ? undefined : true}
        tabIndex={stamped ? 0 : -1}
        data-testid="ink-seal"
        onPointerDown={(e) => {
          if (e.button || !stamped || lessMotion() || !stage.current) return
          e.currentTarget.setPointerCapture(e.pointerId)
          stage.current.hold()
          stage.current.lean(...lean(e))
        }}
        onPointerMove={(e) => stage.current?.lean(...lean(e))}
        onPointerUp={() => stage.current?.release()}
        onPointerCancel={() => stage.current?.release()}
        onClick={(e) => {
          // From the keyboard only: a pointer already pressed it.
          if (e.detail === 0 && stamped && !lessMotion()) stage.current?.seal(false)
        }}
      >
        <canvas ref={print} aria-hidden="true" />
      </button>
      <div className="ink-dusk" ref={dusk} aria-hidden="true" />
    </header>
  )
}
