// otto/mamoru#656: the painter for a browser that gives no graphics context (or takes it back): it draws the same ink on the
// processor, in a worker, so the page answers whatever the ink costs. Without workers that can draw, the page does it itself, a
// few milliseconds at a time between everything else.
import { compute, FACE, PlainInk, type Frame } from './sumi-plain-draw.ts'
import type { ToWorker } from './sumi-plain-worker.ts'
import { sparks, type Painter, type Place, type Scene } from './sumi-ink.ts'

const canvas = (w = 1, h = 1): HTMLCanvasElement => Object.assign(document.createElement('canvas'), { width: w, height: h })
/** How long the page works on the ink before it lets a tap or a frame through. */
const TURN_MS = 6
/** How long the worker has to say it is there. */
const HERE_MS = 6000

/** The scene without what only the page knows of it. */
const frame = (s: Scene, dt: number, last: boolean): Frame => {
  const { W, H, R, T, B, N, M, t, fill, wet, join, glow, power, sweep, wash, dark, emit, puff, smokeUntil, pose } = s
  return { s: { W, H, R, T, B, N, M, t, fill, wet, join, glow, power, sweep, wash, dark, emit, puff, smokeUntil, pose, dots: [] }, sparks: sparks(s), dt, last }
}

/** How much ink each cell of the seal's face has. */
const faceOf = (draw: (w: number) => HTMLCanvasElement): Float32Array => {
  const [w, h] = FACE
  const c = draw(w)
  const a = c.getContext('2d')!.getImageData(0, 0, w, h).data
  return Float32Array.from({ length: w * h }, (_, i) => a[i * 4 + 3]! / 255)
}

function inWorker(): Promise<Worker> {
  return new Promise((yes, no) => {
    if (!('transferControlToOffscreen' in HTMLCanvasElement.prototype)) return no(new Error('no canvas for a worker'))
    const w = new Worker(new URL('./sumi-plain-worker.ts', import.meta.url), { type: 'module' })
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
      face: (draw) => send({ face: faceOf(draw) }),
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
  const ink = new PlainInk(nodes[0], nodes[1], canvas, await compute())
  let over = false
  const turn = new MessageChannel()
  let now: Generator<void> | null = null
  turn.port1.onmessage = () => {
    const t0 = performance.now()
    while (now && !over) {
      if (now.next().done) {
        now = null
        busy = false
        drawn()
      } else if (performance.now() - t0 > TURN_MS) return turn.port2.postMessage(0)
    }
  }
  return {
    kind: 'plain',
    nodes,
    first,
    size: () => {},
    face: (draw) => ink.face(faceOf(draw)),
    forget: () => ink.forget(),
    draw: (s, dt, last) => {
      if (busy) return false
      busy = true
      // A copy: the timeline goes on while this frame is worked out.
      now = ink.frame(structuredClone(frame(s, dt, last)))
      turn.port2.postMessage(0)
      return true
    },
    destroy: () => {
      over = true
      turn.port1.close()
    },
  }
}
