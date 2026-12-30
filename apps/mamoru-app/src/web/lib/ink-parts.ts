// otto/mamoru#656: where the ink's code is loaded from. In a build each part is a file of its own under /ink/, whole and always
// under the same name (vite.config.ts): a tab opened before a deploy asks for a hashed chunk that is gone, and for these it gets
// the ones deployed now.
const url = (name: string, again = 0) => `/ink/${name}.js?v=${import.meta.env.VITE_APP_COMMIT ?? ''}${again ? `&again=${again}` : ''}`
export const wait = (ms: number): Promise<void> => new Promise((go) => setTimeout(go, ms))
let tries = 0

/** One part, asked for twice before it fails: the second time under another address, since a browser may keep a failure. */
async function part<T>(load: (again?: number) => Promise<T>): Promise<T> {
  try {
    return await load()
  } catch {
    await wait(400)
    return load(++tries)
  }
}
type Stage = typeof import('./sumi-stage.ts')
type Plain = typeof import('./sumi-plain.ts')
type Draw = typeof import('./sumi-plain-draw.ts')
type FieldsJs = typeof import('./sumi-fields-js.ts')
// Each with its own test for DEV, so that a build drops the import by path and with it a second copy among the app's chunks.
export const loadStage = () => part<Stage>((n) => (import.meta.env.DEV ? import('./sumi-stage.ts') : import(/* @vite-ignore */ url('sumi-stage', n))))
export const loadPlain = () => part<Plain>((n) => (import.meta.env.DEV ? import('./sumi-plain.ts') : import(/* @vite-ignore */ url('sumi-plain', n))))
export const loadDraw = () => part<Draw>((n) => (import.meta.env.DEV ? import('./sumi-plain-draw.ts') : import(/* @vite-ignore */ url('sumi-plain-draw', n))))
export const loadFieldsJs = () => part<FieldsJs>((n) => (import.meta.env.DEV ? import('./sumi-fields-js.ts') : import(/* @vite-ignore */ url('sumi-fields-js', n))))
// Its address is made out of sight of the bundler, which would build the worker into the app as well.
const WORKER = './sumi-plain-worker.ts'
export const plainWorker = (): Worker => new Worker(import.meta.env.DEV ? new URL(/* @vite-ignore */ WORKER, import.meta.url) : url('sumi-plain-worker'), { type: 'module' })

/** Asks for a part until it comes or `over` says it is not wanted any more: sooner first, then every 15 seconds. `failed` hears of each time it did not. */
export async function insist<T>(get: () => Promise<T>, over: () => boolean, failed: () => void): Promise<T | null> {
  for (let ms = 1000; !over(); ms = Math.min(ms * 2, 15_000)) {
    try {
      return await get()
    } catch {
      failed()
      await wait(ms)
    }
  }
  return null
}

/** How long the page works on the ink before it lets a tap or a frame through. */
const TURN_MS = 4
/** Does `job` a few milliseconds at a time, from one `yield` to the next, with everything else the page has to do in between. False: it was `over` before the end. */
export function inTurns(job: Generator<void>, over: () => boolean = () => false): Promise<boolean> {
  return new Promise((end) => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      const from = performance.now()
      let done: boolean | undefined
      while (!over() && !(done = job.next().done) && performance.now() - from < TURN_MS);
      if (!done && !over()) return port2.postMessage(0)
      port1.close()
      end(!!done)
    }
    port2.postMessage(0)
  })
}
