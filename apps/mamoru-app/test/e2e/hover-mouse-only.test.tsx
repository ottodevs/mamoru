import { expect, test } from 'bun:test'
import { Glob } from 'bun'

// otto/mamoru#634: a phone keeps `:hover` on what was tapped last until something else is tapped, so a style for the mouse stays
// behind the media query of the mouse. A rule that only takes such a style away again may be outside.
const WEB = new URL('../../src/web/', import.meta.url).pathname
const MOUSE = '@media (hover: hover) and (pointer: fine)'
const TAKES_AWAY = /^(?:background: none;\s*)?transform: none;$/

/** The selectors with `:hover` that a phone would also apply. */
function onAPhone(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const open: string[] = []
  const found: string[] = []
  let last = 0
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '{') {
      const head = text.slice(last, i).trim()
      const body = text.slice(i + 1, text.indexOf('}', i)).trim()
      if (head.includes(':hover') && !open.includes(MOUSE) && !TAKES_AWAY.test(body)) found.push(head)
      open.push(head)
    } else if (c === '}') open.pop()
    if (c === '{' || c === '}' || c === ';') last = i + 1
  }
  return found
}

test('the check sees a hover outside the media query, and not one inside', () => {
  expect(onAPhone('.a:hover { color: red; }')).toEqual(['.a:hover'])
  expect(onAPhone('@layer x { .a:hover { color: red; } }')).toEqual(['.a:hover'])
  expect(onAPhone('@media (hover: hover) and (pointer: fine) { .a:hover { color: red; } }')).toEqual([])
  // A finger can match these.
  expect(onAPhone('@media (hover: hover) { .a:hover { color: red; } }')).toEqual(['.a:hover'])
  expect(onAPhone('@media not (hover: hover) and (pointer: fine) { .a:hover { color: red; } }')).toEqual(['.a:hover'])
})

test('no style for the mouse reaches a phone', async () => {
  const found: string[] = []
  for (const file of new Glob('**/*.css').scanSync(WEB)) found.push(...onAPhone(await Bun.file(WEB + file).text()).map((s) => `${file}: ${s}`))
  expect(found).toEqual([])
})
