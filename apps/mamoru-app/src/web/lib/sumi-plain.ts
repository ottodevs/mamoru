// otto/mamoru#656: the painter for a browser that gives no graphics context (or takes it back): it draws the same ink on the
// processor, in a worker, so the page answers whatever the ink costs. Without workers that can draw, the page does it itself, a
// few milliseconds at a time between everything else.
import { inTurns, loadDraw, plainWorker } from './ink-parts.ts'
import type { FromWorker, ToWorker } from './sumi-plain-worker.ts'
import { FACE, sparks, type Frame, type Painter, type Scene } from './sumi-ink.ts'

const canvas = (w = 1, h = 1): HTMLCanvasElement => Object.assign(document.createElement('canvas'), { width: w, height: h })
/** How long the worker has to say it is there, and then for each frame. */
const HERE_MS = 6000
const ANSWER_MS = 5000

/** What the painter tells the stage. `gone`: it draws no more, and `alone` says it was the one that needs no worker. `free`: it can take the next frame. */
export type PlainCalls = { gone(alone: boolean): void; free(): void }

/** The scene without what only the page knows of it. */
const frame = (s: Scene, dt: number, last: boolean): Frame => {
  const { W, H, R, T, B, N, M, t, fill, wet, join, glow, power, sweep, wash, dark, emit, puff, smokeUntil, pose } = s
  return { s: { W, H, R, T, B, N, M, t, fill, wet, join, glow, power, sweep, wash, dark, emit, puff, smokeUntil, pose, dots: [] }, sparks: sparks(s), dt, last }
}

/** How much ink each cell of the seal's face has. It is not needed at once, so it does not hold up what is. */
const faceOf = async (draw: (w: number) => HTMLCanvasElement, over: () => boolean, to: (ink: Float32Array) => void): Promise<void> => {
  const [w, h] = FACE
  const ink = new Float32Array(w * h)
  const done = await inTurns(
    (function* () {
      const x = draw(w).getContext('2d')!
      yield
      const { data } = x.getImageData(0, 0, w, h)
      yield
      for (let i = 0; i < ink.length; i++) ink[i] = data[i * 4 + 3]! / 255
    })(),
    over,
  )
  if (done) to(ink)
}

/** The worker, once it says it is there. It stops at once when the ink is not wanted any more (`end`). */
function inWorker(end: AbortSignal): Promise<Worker> {
  return new Promise((yes, no) => {
    if (!('transferControlToOffscreen' in HTMLCanvasElement.prototype)) return no(new Error('no canvas for a worker'))
    const w = plainWorker()
    const settle = (ok: boolean) => {
      clearTimeout(t)
      end.removeEventListener('abort', fail)
      w.onerror = w.onmessage = null
      if (ok) return yes(w)
      w.terminate()
      no(new Error('no worker'))
    }
    const fail = () => settle(false)
    const t = setTimeout(fail, HERE_MS)
    end.addEventListener('abort', fail)
    w.onerror = fail
    w.onmessage = () => settle(true)
  })
}

/** `alone`: without a worker, one has failed already. `end`: the ink is not wanted any more. */
export async function plainPainter(on: PlainCalls, alone: boolean, end: AbortSignal): Promise<Painter> {
  end.throwIfAborted()
  const w = alone ? null : await inWorker(end).catch(() => null)
  if (end.aborted) w?.terminate()
  end.throwIfAborted()
  const nodes = [canvas(), canvas()] as const
  let busy = false
  let over = false
  let ready = () => {}
  const first = new Promise<void>((go) => (ready = go))
  const drawn = () => {
    busy = false
    ready()
    on.free()
  }
  if (w) {
    const send = (m: ToWorker, give: Transferable[] = []) => w.postMessage(m, give)
    let late: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      over = true
      clearTimeout(late)
      w.terminate()
    }
    const fail = () => {
      if (over) return
      stop()
      on.gone(false)
    }
    const [base, light] = nodes.map((c) => c.transferControlToOffscreen()) as [OffscreenCanvas, OffscreenCanvas]
    send({ base, light }, [base, light])
    w.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (over || data !== 'drawn') return
      clearTimeout(late)
      drawn()
    }
    w.onerror = fail
    return {
      kind: 'plain',
      nodes,
      first,
      size: () => {},
      face: (draw) => void faceOf(draw, () => over, (face) => send({ face })),
      forget: () => send('forget'),
      draw: (s, dt, last) => {
        if (busy || over) return false
        busy = true
        late = setTimeout(fail, ANSWER_MS)
        send(frame(s, dt, last))
        return true
      },
      destroy: stop,
    }
  }
  const { compute, PlainInk } = await loadDraw()
  end.throwIfAborted()
  const c = await compute()
  end.throwIfAborted()
  const ink = new PlainInk(nodes[0], nodes[1], canvas, c)
  return {
    kind: 'plain',
    nodes,
    first,
    size: () => {},
    face: (draw) => void faceOf(draw, () => over, (face) => ink.face(face)),
    forget: () => ink.forget(),
    draw: (s, dt, last) => {
      if (busy || over) return false
      busy = true
      // A copy: the timeline goes on while this frame is worked out.
      void inTurns(ink.frame(structuredClone(frame(s, dt, last))), () => over).then((done) => {
        if (done) return drawn()
        busy = false
        // Not stopped from outside: it failed, and there is no other way after this one.
        if (!over) on.gone(true)
        over = true
      })
      return true
    },
    destroy: () => {
      over = true
    },
  }
}
