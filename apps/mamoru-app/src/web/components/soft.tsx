import { useEffect, useRef, useState, type ReactNode } from 'react'

/** As long as it takes to close (tabs.css), and a little more. */
const GOES_MS = 320

/**
 * otto/mamoru#682: a line over the page that comes and goes by itself. Its height opens and closes, so what is under it goes down and up once, and
 * softly: with the sheet that was over the page, where one just closed. What is there as the page opens is there. `others`: how many more things are over
 * the page. Where one of them comes or goes in the same moment the line takes its place, or leaves it, at once: the page moves once and not twice.
 */
export function Soft({ on, others, children }: { on: boolean; others: number; children: ReactNode }) {
  const [s, set] = useState({ on, others, soft: false, goes: false })
  const last = useRef(children)
  if (on) last.current = children
  let now = s
  if (on !== s.on || others !== s.others) {
    const alone = others === s.others
    now = { on, others, soft: on === s.on ? s.soft : alone, goes: !on && alone }
    set(now)
  }
  useEffect(() => {
    if (!now.goes) return
    const t = setTimeout(() => set((was) => ({ ...was, goes: false })), GOES_MS)
    return () => clearTimeout(t)
  }, [now.goes])
  if (!on && !now.goes) return null
  return (
    <div className={`soft${now.soft ? ' is-soft' : ''}${now.goes ? ' goes' : ''}`} inert={now.goes}>
      <div>{last.current}</div>
    </div>
  )
}
