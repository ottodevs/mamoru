import { expect, test } from 'bun:test'

// otto/mamoru#682: a screen is ahead of Mamoru's answer only where it asks for it. One that somebody adds waits for the answer.
const src = new URL('../../src/web/', import.meta.url).pathname

/** What each call of the hook is given, over as many lines as it takes. */
function calls(text: string): string[] {
  return [...text.matchAll(/(?<!function )\buseOwnerAction(?:<[^()]*>)?\(/g)].map((m) => {
    const from = m.index + m[0].length
    let open = 1
    let to = from
    for (; open && to < text.length; to++) open += text[to] === '(' ? 1 : text[to] === ')' ? -1 : 0
    return text.slice(from, to - 1)
  })
}
/** The lines that name it and do not call it, but for its type: by another name, or handed on, it would not be seen. */
const named = (text: string): string[] => (text.match(/^(?!\s*(?:\/\/|\/?\*|import )).*(?<!typeof )\buseOwnerAction\b(?![(<]).*/gm) ?? []).map((l) => l.trim())

test('a call is seen however it is written', () => {
  const text = `import { useOwnerAction } from './owner-flow.ts'
export function useOwnerAction(accountKey: string) {}
const a = useOwnerAction(key(), 'stop', { atOnce: true })
const b = useOwnerAction(
  accountKey,
  'renew',
  { lead: why(1), atOnce: true },
)
return useOwnerAction<X>(k, 'activate') ?? null`
  expect(calls(text).map((c) => c.replace(/\s+/g, ' ').trim())).toEqual(["key(), 'stop', { atOnce: true }", "accountKey, 'renew', { lead: why(1), atOnce: true },", "k, 'activate'"])
  expect([named(text), named('const act = useOwnerAction\nact(key)')]).toEqual([[], ['const act = useOwnerAction']])
})

test('only the sheets and the bands of Home are ahead of the answer', async () => {
  const ahead: string[] = []
  const waits: string[] = []
  for await (const f of new Bun.Glob('**/*.{ts,tsx}').scan(src)) {
    const text = await Bun.file(src + f).text()
    for (const c of calls(text)) (/\batOnce: true\b/.test(c) ? ahead : waits).push(`${f} ${c.match(/'(\w+)'/)?.[1]}`)
    expect([f, named(text)]).toEqual([f, []])
  }
  expect(ahead.sort()).toEqual(['routes/home.tsx activate', 'routes/home.tsx activate', 'routes/home.tsx renew', 'routes/home.tsx renew', 'routes/home.tsx stop', 'routes/home.tsx transfer'])
  // What comes next there is another approval, which needs the answer to this one.
  expect(waits).toEqual(['routes/onboarding.tsx activate'])
})

test('one that does not ask for it has no result before the answer', async () => {
  const flow = await Bun.file(`${src}lib/owner-flow.ts`).text()
  expect(flow.match(/onSend: \(\) => \{\n\s+(.*)/)?.[1]).toBe('if (!opts.atOnce || !shown()) return')
})
