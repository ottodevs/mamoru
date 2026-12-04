import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/** Markup without the elements marked `hidden` (an InfoTip's note, read on focus, shown only when opened). */
function withoutHidden(html: string): string {
  let out = html
  for (let at = out.search(/<span[^>]* hidden=""[^>]*>/); at >= 0; at = out.search(/<span[^>]* hidden=""[^>]*>/)) {
    // Skip to the matching </span>: the note can hold spans of its own.
    const re = /<span\b[^>]*>|<\/span>/g
    re.lastIndex = at
    let depth = 0
    let end = out.length
    for (let m = re.exec(out); m; m = re.exec(out)) {
      depth += m[0] === '</span>' ? -1 : 1
      if (depth === 0) {
        end = m.index + m[0].length
        break
      }
    }
    out = out.slice(0, at) + out.slice(end)
  }
  return out
}

/** Static markup and its visible text, for assertions on the painted payload. */
export function render(el: ReactElement): { html: string; text: string } {
  const html = renderToStaticMarkup(el)
  const text = withoutHidden(html)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
  return { html, text }
}

export function count(html: string, needle: string): number {
  return html.split(needle).length - 1
}
