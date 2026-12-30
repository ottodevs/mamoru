// otto/mamoru#661: the canvas under the words of the strategies stage. It draws the grains (lib/grains.ts) where the scene on
// screen left room for them, and says nothing by itself: every figure in the drawing is text of the scene.
import { useLayoutEffect, useRef } from 'react'
import { clearingFor, discIn, GRAINS, Grains, HALF, type Disc, type Inks, type Room } from '../lib/grains.ts'
import { STRATEGIES, type Mix, type StrategyId, type StrategyScene } from '../lib/strategies.ts'
import { HOLD_MS } from './hold-button.tsx'

type View = { scene: StrategyScene; pick: StrategyId | null; /** Where the capital is today. */ now: Mix; /** The approval was given, and is on its way. */ busy: boolean }

/** The app's own tones; with forced colours, the system's: the drawing must show on whatever ground it sets. */
const INKS: Record<keyof Inks, readonly [string, string]> = {
  vault: ['var(--color-emerald)', 'LinkText'],
  bitcoin: ['var(--color-ink)', 'CanvasText'],
  pools: ['#b5a274', 'GrayText'],
  idle: ['#d3cab7', 'GrayText'],
}
/** A drawing this calm needs no more than 60 frames a second, on any screen. */
const FRAME_S = 0.011
/** Pixels drawn for each one of the page, from sharp to coarse. */
const DETAIL = [2, 1.5, 1]
/** The scene on screen, not the one on its way out. */
const SCENE = '.sg-words:not([data-out]) > .sg-scene'

function grainField(stage: HTMLElement, canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')
  const grains = new Grains()
  const off = new AbortController()
  const on = { signal: off.signal }
  const less = matchMedia('(prefers-reduced-motion: reduce)')
  const forced = matchMedia('(forced-colors: active)')
  const pointer = { x: 0, y: 0, on: false }
  let view: View | null = null
  let hover: StrategyId | null = null
  let size = { w: 0, h: 0 }
  let density = 1
  let t = 0
  let hold = 0
  /** How far the drawing's room has moved since it was measured, scrolled or stuck. */
  let scroll = 0
  let top = 0
  let raf = 0
  let last: number | null = null

  const find = (q: string) => stage.querySelector<HTMLElement>(`${SCENE} ${q}`)
  const roomOf = (el: HTMLElement | null): Room | null => {
    if (!el) return null
    const [r, s] = [el.getBoundingClientRect(), stage.getBoundingClientRect()]
    return r.width ? { x: r.left - s.left, y: r.top - s.top + scroll, w: r.width, h: r.height } : null
  }
  const topNow = () => roomOf(find('.sg-art') ?? find('.sg-title'))?.y
  const sizeOf = (el: HTMLElement) => ({ w: el.offsetWidth, h: el.offsetHeight })

  /** The disc of a figure. `beside`: whose ring counts for its size, so that two next to each other are the same. */
  const disc = (fig: HTMLElement | null, beside: HTMLElement | null, n: number): Disc | null => {
    const room = roomOf(fig)
    const core = fig?.querySelector<HTMLElement>('.is-core')
    if (!fig || !room || !core) return null
    const ring = beside?.querySelector<HTMLElement>('.is-ring')
    const d = discIn(room, sizeOf(core), ring ? sizeOf(ring) : null, n)
    // Where the figure of the ring goes (strategies.css).
    fig.style.setProperty('--R', `${d.R}px`)
    return d
  }
  const place = () => {
    if (!view) return
    const p = grains.places
    if (view.scene === 'intro') {
      const [title, headline] = [roomOf(find('.sg-title')), find('h2')]
      if (title && headline) p.words = clearingFor(title, sizeOf(headline), size)
    } else {
      // Both, also the one that is not drawn: the figure beside its ring keeps to the room.
      for (const s of STRATEGIES) {
        const fig = find(`[data-fig="${s}"]`)
        const d = disc(fig, fig, GRAINS)
        if (d && s === (view.pick ?? 'mix')) p.one = d
      }
      const mix = find('[data-choose="mix"]')
      p.vault = disc(find('[data-choose="vault"]'), mix, HALF) ?? p.vault
      p.mix = disc(mix, mix, HALF) ?? p.mix
    }
    top = topNow() ?? 0
  }

  const paint = (dt: number) => {
    if (!ctx || !view || !size.w) return
    ctx.setTransform(density, 0, 0, density, 0, 0)
    ctx.clearRect(0, 0, size.w, size.h)
    ctx.translate(0, -scroll)
    grains.draw(ctx, { scene: view.scene, pick: view.pick, hover, still: less.matches, hold, t, dt, stage: size, scroll, pointer })
  }
  /** The approval gathers the grains as it is held, by the clock: a slow machine takes the same time. */
  const gather = (gap: number, dt: number) => {
    if (view?.scene !== 'review') return
    const was = hold
    const held = find('.sg-hold')?.dataset.hold
    if (less.matches) hold = view.busy ? 1 : 0
    else if (held === 'full') hold = 1
    else hold = view.busy || held === 'holding' ? Math.min(1, hold + (gap * 1000) / HOLD_MS) : Math.max(0, hold - dt * 3.2)
    if (hold !== was) find('.sg-art')?.style.setProperty('--hold', hold.toFixed(3))
  }

  const wake = () => {
    if (raf || off.signal.aborted) return
    last = null
    raf = requestAnimationFrame(tick)
  }
  const tick = (now: number) => {
    raf = 0
    if (!size.w || off.signal.aborted) return
    const gap = last === null ? 0 : (now - last) / 1000
    if (last !== null && gap < FRAME_S) {
      raf = requestAnimationFrame(tick)
      return
    }
    last = now
    const dt = Math.min(0.05, Math.max(0, gap))
    if (!less.matches) {
      t += dt
      pace(gap)
    }
    gather(gap, dt)
    paint(dt)
    // One loop, whatever asked for a frame meanwhile.
    if (!less.matches && !raf) raf = requestAnimationFrame(tick)
  }

  /** As many pixels as the detail asks for. It leaves the canvas empty: a frame has to follow. */
  const sharpen = () => {
    density = Math.min(DETAIL[detail]!, devicePixelRatio || 1)
    canvas.width = Math.round(size.w * density)
    canvas.height = Math.round(size.h * density)
  }
  const resize = () => {
    size = { w: stage.clientWidth, h: stage.clientHeight }
    if (!size.w || !size.h) return
    sharpen()
    // A new size is not a movement: everything is in its place already, in this same frame.
    grains.fresh = true
    place()
    paint(0)
    wake()
  }

  // A slow drawing gets coarser before it gets slower. When that does not help (a phone saving battery holds every page at
  // 30 frames), the detail comes back. It runs inside a frame, before it is painted.
  let detail = 0
  let seen = 0
  let mean = 0
  let before: { mean: number; detail: number } | null = null
  let settled = false
  const pace = (gap: number) => {
    if (settled || gap <= 0 || gap > 0.25) return
    mean = seen ? mean + (gap - mean) * 0.05 : gap
    if (++seen < 45) return
    seen = 0
    if (before && mean > before.mean * 0.86) {
      settled = true
      detail = before.detail
      sharpen()
    } else if (mean > 0.0235 && detail < DETAIL.length - 1 && (devicePixelRatio || 1) > 1) {
      before = { mean, detail: before?.detail ?? detail }
      detail++
      sharpen()
    } else before = null
  }

  /** Something in the scene changed size, a reader's text for one: the drawing goes where there is room now. */
  const sizes = new ResizeObserver((all) => {
    if (all.some((e) => e.target === stage)) return resize()
    place()
    if (less.matches) paint(0)
    else wake()
  })
  const dress = () => {
    const probe = stage.appendChild(document.createElement('i'))
    probe.style.transition = 'none'
    probe.style.setProperty('forced-color-adjust', 'none')
    for (const k of Object.keys(INKS) as (keyof Inks)[]) {
      probe.style.color = INKS[k][forced.matches ? 1 : 0]
      const [r = 0, g = 0, b = 0] = getComputedStyle(probe).color.match(/[\d.]+/g)?.map(Number) ?? []
      grains.inks[k] = [r, g, b]
    }
    probe.remove()
    resize()
  }
  /** A window moved to a screen with another density keeps its size. */
  const watchDensity = () => {
    if (!off.signal.aborted) matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener('change', () => (resize(), watchDensity()), { once: true, ...on })
  }

  const at = (e: PointerEvent, touching: boolean) => {
    const r = stage.getBoundingClientRect()
    Object.assign(pointer, { x: e.clientX - r.left, y: e.clientY - r.top + scroll, on: touching })
  }
  stage.addEventListener('pointerdown', (e) => (e.pointerType === 'mouse' ? undefined : at(e, true)), on)
  for (const end of ['pointerup', 'pointercancel'] as const) stage.addEventListener(end, (e) => (e.pointerType === 'mouse' ? undefined : at(e, false)), on)
  stage.addEventListener(
    'pointermove',
    (e) => {
      at(e, e.pointerType === 'mouse' || pointer.on)
      const over = e.pointerType === 'mouse' && e.target instanceof Element ? e.target.closest<HTMLElement>('[data-card], [data-choose]')?.dataset : undefined
      const next = (over?.card ?? over?.choose ?? null) as StrategyId | null
      if (next === hover) return
      hover = next
      wake()
    },
    on,
  )
  stage.addEventListener(
    'pointerleave',
    () => {
      pointer.on = false
      hover = null
      wake()
    },
    on,
  )
  // `scroll` does not bubble: it is caught on its way down.
  stage.addEventListener(
    'scroll',
    (e) => {
      if (!(e.target instanceof Element) || !e.target.matches(SCENE)) return
      scroll += top - (topNow() ?? top)
      if (less.matches) paint(0)
      else wake()
    },
    { capture: true, passive: true, ...on },
  )
  less.addEventListener('change', resize, on)
  forced.addEventListener('change', dress, on)
  watchDensity()
  sizes.observe(stage)
  // The figures are measured: once more when the real typeface arrives.
  void document.fonts?.ready.then(() => (off.signal.aborted ? undefined : resize()))

  let watched: Element[] = []
  return {
    show(next: View) {
      const scene = view?.scene
      const first = view === null
      view = next
      grains.from(next.now)
      if (scene !== next.scene) {
        grains.lift(scroll)
        scroll = 0
        hover = null
        hold = 0
        if (next.scene === 'done') grains.done(t)
        for (const el of watched) sizes.unobserve(el)
        watched = [...(stage.querySelector(SCENE)?.children ?? [])]
        for (const el of watched) sizes.observe(el)
      }
      if (first) return dress()
      if (!size.w) return
      place()
      if (less.matches) {
        gather(0, 0)
        paint(0)
      } else wake()
    },
    end() {
      off.abort()
      sizes.disconnect()
      cancelAnimationFrame(raf)
    },
  }
}

/** Goes first in the stage, under the words. */
export function StrategyGrains({ scene, pick, now, busy }: View) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const field = useRef<ReturnType<typeof grainField> | null>(null)
  useLayoutEffect(() => {
    const el = canvas.current!
    const mine = grainField(el.parentElement!, el)
    field.current = mine
    return () => {
      field.current = null
      mine.end()
    }
  }, [])
  // After each change of the words, which are in the page by now.
  useLayoutEffect(() => field.current?.show({ scene, pick, now, busy }), [scene, pick, now, busy])
  return <canvas ref={canvas} className="sg-grains" aria-hidden="true" />
}
