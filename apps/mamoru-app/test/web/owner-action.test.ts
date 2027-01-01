import { expect, test } from 'bun:test'

// otto/mamoru#682: a screen is ahead of Mamoru's answer only where it asks for it. One that somebody adds waits for the answer.
const src = new URL('../../src/web/', import.meta.url).pathname

test('only the sheets and the bands of Home are ahead of the answer', async () => {
  const ahead: string[] = []
  const waits: string[] = []
  for await (const f of new Bun.Glob('**/*.{ts,tsx}').scan(src)) {
    const text = await Bun.file(src + f).text()
    for (const m of text.matchAll(/= useOwnerAction\((.*)\)$/gm)) (m[1]!.includes('atOnce: true') ? ahead : waits).push(`${f} ${m[1]!.match(/'(\w+)'/)?.[1]}`)
  }
  expect(ahead.sort()).toEqual(['routes/home.tsx activate', 'routes/home.tsx activate', 'routes/home.tsx renew', 'routes/home.tsx renew', 'routes/home.tsx stop', 'routes/home.tsx transfer'])
  // What comes next there is another approval, which needs the answer to this one.
  expect(waits).toEqual(['routes/onboarding.tsx activate'])
})

test('one that does not ask for it has no result before the answer', async () => {
  const flow = await Bun.file(`${src}lib/owner-flow.ts`).text()
  expect(flow.match(/onSend: \(\) => \{\n\s+(.*)/)?.[1]).toBe('if (!opts.atOnce || !shown()) return')
})
