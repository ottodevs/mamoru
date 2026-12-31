import { lazy, useState, type ComponentType, type JSX } from 'react'

// otto/mamoru#595: a component in a chunk of its own. Until its chunk is here it suspends (the nearest Suspense shows its
// fallback); once the chunk is here, whether it arrived on first use or from `preload`, it renders at once, with no
// fallback frame. Home and the cards are preloaded as the app starts on any page but /stats (routes/index.tsx).

const all = new Set<() => Promise<unknown>>()

export type Preloadable<P> = ((props: P) => JSX.Element) & { preload: () => Promise<unknown> }

export function lazyPreload<P extends object>(load: () => Promise<ComponentType<P>>): Preloadable<P> {
  let loaded: ComponentType<P> | undefined
  let pending: Promise<ComponentType<P>> | undefined
  const preload = () =>
    (pending ??= load().then(
      (c) => (loaded = c),
      (e: unknown) => {
        pending = undefined
        throw e
      },
    ))
  const Lazy = lazy(() => preload().then((c) => ({ default: c })))
  const C = (props: P) => {
    // Chosen once for as long as it is on screen. The two are not the same component to React: one that came as `Lazy` and turned into
    // `Loaded` with the next render was taken down and put up again, and what was open or half written in it was lost (otto/mamoru#634).
    const [Loaded] = useState(() => loaded)
    return Loaded ? <Loaded {...props} /> : <Lazy {...props} />
  }
  all.add(preload)
  return Object.assign(C, { preload })
}

/** Every chunk made with lazyPreload, loaded. For tests that paint markup in one pass (no Suspense there). */
export const preloadAllLazy = (): Promise<unknown> => Promise.all([...all].map((p) => p()))

/** Runs `run` when the browser is idle (at the latest after `timeoutMs`); a plain timeout where there is no idle callback. */
export function whenIdle(run: () => void, timeoutMs = 3000): () => void {
  const w = globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void }
  if (w.requestIdleCallback && w.cancelIdleCallback) {
    const id = w.requestIdleCallback(run, { timeout: timeoutMs })
    const cancel = w.cancelIdleCallback
    return () => cancel(id)
  }
  const t = setTimeout(run, 500)
  return () => clearTimeout(t)
}
