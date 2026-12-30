// otto/mamoru#656: where the ink's code is loaded from. Each part is a file of its own under /ink/, whole and always under the same
// name (vite.config.ts builds them, and in dev gives their source): a tab opened before a deploy asks for a hashed chunk that is
// gone, and for these it gets the ones deployed now, as long as they speak the same format. If not they are not there. The server
// answers that with the app's page and a 200: no module and no worker, so it fails as any part that does not come.
import { FORMAT } from './ink-format.ts'

export const url = (name: string, again = 0) => `/ink/${FORMAT}/${name}.js?v=${import.meta.env.VITE_APP_COMMIT ?? ''}${again ? `&again=${again}` : ''}`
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
/** A part that came is kept, and asked for again it is the same one, not a second copy. One that did not is asked for anew. */
export function kept<T>(load: (again?: number) => Promise<T>): () => Promise<T> {
  let got: Promise<T> | null = null
  return () =>
    (got ??= part(load).catch((e: unknown) => {
      got = null
      throw e
    }))
}
const ink = <T>(name: string) => kept<T>((again) => import(/* @vite-ignore */ url(name, again)))
export const loadStage = ink<typeof import('./sumi-stage.ts')>('sumi-stage')
export const loadPlain = ink<typeof import('./sumi-plain.ts')>('sumi-plain')
export const loadDraw = ink<typeof import('./sumi-plain-draw.ts')>('sumi-plain-draw')
export const loadFieldsJs = ink<typeof import('./sumi-fields-js.ts')>('sumi-fields-js')
export const plainWorker = (): Worker => new Worker(url('sumi-plain-worker'), { type: 'module' })

/** How many times a part is asked for, less and less often: three quarters of a minute in all. A sheet opened again starts anew. */
const TRIES = 6
/** Asks for a part until it comes, `over` says it is not wanted any more, or it has been asked for enough: null. `failed` hears of each time it did not come. */
export async function insist<T>(get: () => Promise<T>, over: () => boolean, failed: () => void): Promise<T | null> {
  for (let i = 0; i < TRIES && !over(); i++) {
    try {
      return await get()
    } catch {
      if (over()) return null
      failed()
      await wait(Math.min(1000 * 2 ** i, 15_000))
    }
  }
  return null
}

/** How long the page works on the ink before it lets a tap or a frame through. */
const TURN_MS = 4
/** Does `job` a few milliseconds at a time, from one `yield` to the next, with everything else the page has to do in between. False: it did not get to its end, because it was `over` or it failed. */
export function inTurns(job: Generator<void>, over: () => boolean = () => false): Promise<boolean> {
  return new Promise((end) => {
    const { port1, port2 } = new MessageChannel()
    const settle = (done: boolean) => {
      port1.close()
      port2.close()
      end(done)
    }
    port1.onmessage = () => {
      const from = performance.now()
      try {
        while (!over()) {
          if (job.next().done) return settle(true)
          if (performance.now() - from >= TURN_MS) return port2.postMessage(0)
        }
      } catch {}
      settle(false)
    }
    port2.postMessage(0)
  })
}
