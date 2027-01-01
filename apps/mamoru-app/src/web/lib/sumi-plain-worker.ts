// otto/mamoru#656: the ink on the processor, off the page's own thread.
import type { Frame } from './sumi-ink.ts'
import { compute, PlainInk } from './sumi-plain-draw.ts'

export type ToWorker = { base: OffscreenCanvas; light: OffscreenCanvas } | 'forget' | { face: Float32Array } | Frame
/** It is there and can draw; and a frame is done. */
export type FromWorker = 'here' | 'drawn'
const page = self as unknown as { postMessage(m: FromWorker): void; onmessage: ((e: MessageEvent<ToWorker>) => void) | null }
const make = (w: number, h: number) => new OffscreenCanvas(w, h)
let ink: PlainInk | null = null

// Only once it is known to work here are the canvases asked for: a page cannot take one back.
if (!make(1, 1).getContext('2d')) throw new Error('no canvas in a worker')
const c = await compute()
page.onmessage = ({ data }) => {
  if (data === 'forget') ink?.forget()
  else if ('face' in data) ink?.face(data.face)
  else if ('base' in data) ink = new PlainInk(data.base, data.light, make, c)
  else {
    for (const _ of ink!.frame(data));
    page.postMessage('drawn')
  }
}
page.postMessage('here')
