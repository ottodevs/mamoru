/**
 * otto/mamoru#634: a menu or a card that opens from its button comes out of it, by a transition (press.css, `--pop-from`), and goes
 * back. A ref for the element that opens: closed, React takes it off the page at once and nothing in it answers any more; what
 * leaves is its picture, which nobody can touch, read or focus.
 */
export function pop(el: HTMLElement | null): (() => void) | undefined {
  if (!el) return undefined
  return () => {
    const place = el.offsetParent
    if (!place || typeof el.animate !== 'function') return
    // From where it is, if it was still coming.
    const css = getComputedStyle(el)
    const from = { opacity: css.opacity, translate: css.translate, scale: css.scale }
    const to = { opacity: '0', translate: css.getPropertyValue('--pop-from').trim() || 'none', scale: css.getPropertyValue('--pop-scale').trim() || 'none' }
    const picture = el.cloneNode(true) as HTMLElement
    const above: Element[] = []
    for (let p = el.parentElement; p; p = p === place ? null : p.parentElement) above.push(p)
    // Once React is done: it may only have changed the ref, or have taken the whole page off.
    queueMicrotask(() => {
      const host = above.find((p) => p.isConnected)
      if (el.isConnected || !place.isConnected || !host) return
      for (const e of [picture, ...picture.querySelectorAll('[id], [data-testid]')]) for (const a of ['id', 'data-testid']) e.removeAttribute(a)
      picture.setAttribute('aria-hidden', 'true')
      picture.inert = true
      picture.style.transition = 'none'
      picture.style.pointerEvents = 'none'
      host.append(picture)
      const gone = () => picture.remove()
      picture.animate([from, to], { duration: 110, easing: 'ease', fill: 'both' }).finished.then(gone, gone)
    })
  }
}
