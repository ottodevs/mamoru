// otto/mamoru#656: the painter for a browser that gives no graphics context (or takes it back): it draws the same ink on the
// processor, in a worker, so the page answers whatever the ink costs. Without workers that can draw, the page does it itself, a
// few milliseconds at a time between everything else.
import { inTurns, loadDraw, plainWorker } from './ink-parts.ts'
import type { ToWorker } from './sumi-plain-worker.ts'
import { FACE, sparks, type Frame, type Painter, type Place, type Scene } from './sumi-ink.ts'

const canvas = (w = 1, h = 1): HTMLCanvasElement => Object.assign(document.createElement('canvas'), { width: w, height: h })
/** How long the worker has to say it is there. */
const HERE_MS = 6000

/** The scene without what only the page knows of it. */
const frame = (s: Scene, dt: number, last: boolean): Frame => {
  const { W, H, R, T, B, N, M, t, fill, wet, join, glow, power, sweep, wash, dark, emit, puff, smokeUntil, pose } = s
  return { s: { W, H, R, T, B, N, M, t, fill, wet, join, glow, power, sweep, wash, dark, emit, puff, smokeUntil, pose, dots: [] }, sparks: sparks(s), dt, last }
}

/** How much ink each cell of the seal's face has. It is not needed at once, so it does not hold up what is. */
const faceOf = async (draw: (w: number) => HTMLCanvasElement, to: (ink: Float32Array) => void): Promise<void> => {
  const [w, h] = FACE
  const ink = new Float32Array(w * h)
  await inTurns(
    (function* () {
      const x = draw(w).getContext('2d')!
      yield
      const { data } = x.getImageData(0, 0, w, h)
      yield
      for (let i = 0; i < ink.length; i++) ink[i] = data[i * 4 + 3]! / 255
    })(),
  )
  to(ink)
}

function inWorker(): Promise<Worker> {
  return new Promise((yes, no) => {
    if (!('transferControlToOffscreen' in HTMLCanvasElement.prototype)) return no(new Error('no canvas for a worker'))
    const w = plainWorker()
    const fail = () => {
      w.terminate()
      no(new Error('no worker'))
    }
    const t = setTimeout(fail, HERE_MS)
    w.onerror = fail
    w.onmessage = () => {
      clearTimeout(t)
      yes(w)
    }
  })
}

/** `gone`: the worker stopped, and another painter is needed. */
export async function plainPainter(gone: () => void, alone = false): Promise<Painter> {
  const nodes = [canvas(), canvas()] as const
  const w = alone ? null : await inWorker().catch(() => null)
  let busy = false
  let drawn = () => {}
  const first = new Promise<void>((go) => (drawn = go))
  if (w) {
    const send = (m: ToWorker, give: Transferable[] = []) => w.postMessage(m, give)
    const [base, light] = nodes.map((c) => c.transferControlToOffscreen()) as [OffscreenCanvas, OffscreenCanvas]
    send({ base, light }, [base, light])
    w.onmessage = () => {
      busy = false
      drawn()
    }
    w.onerror = gone
    return {
      kind: 'plain',
      nodes,
      first,
      size: (_: Place) => {},
      face: (draw) => void faceOf(draw, (face) => send({ face })),
      forget: () => send('forget'),
      draw: (s, dt, last) => {
        if (busy) return false
        busy = true
        send(frame(s, dt, last))
        return true
      },
      destroy: () => w.terminate(),
    }
  }
  const { compute, PlainInk } = await loadDraw()
  const ink = new PlainInk(nodes[0], nodes[1], canvas, await compute())
  let over = false
  return {
    kind: 'plain',
    nodes,
    first,
    size: () => {},
    face: (draw) => void faceOf(draw, (face) => ink.face(face)),
    forget: () => ink.forget(),
    draw: (s, dt, last) => {
      if (busy) return false
      busy = true
      // A copy: the timeline goes on while this frame is worked out.
      void inTurns(ink.frame(structuredClone(frame(s, dt, last))), () => over).then((done) => {
        busy = false
        if (done) drawn()
      })
      return true
    },
    destroy: () => {
      over = true
    },
  }
}
