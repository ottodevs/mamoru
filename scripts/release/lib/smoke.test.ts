// The smoke test must not pass on the SPA fallback: a missing asset or API route answers 200 with HTML.
import { describe, expect, it } from 'bun:test'
import { smokeTest as smokeTestWithWaits } from './smoke.ts'

const smokeTest: typeof smokeTestWithWaits = (url, opts) => smokeTestWithWaits(url, { ...opts, waitsMs: opts?.waitsMs ?? [0, 0, 0] })

const html = '<html><script src="/assets/index-abc.js"></script></html>'
const res = (body: string, type: string) => new Response(body, { status: 200, headers: { 'content-type': type } })

function site(asset: Response, config: Response) {
  return async (url: string) => (url.endsWith('.js') ? asset.clone() : url.endsWith('/api/config') ? config.clone() : res(html, 'text/html'))
}

describe('smokeTest', () => {
  it('passes when the asset is JavaScript and the config is JSON', async () => {
    const r = await smokeTest('https://x', { get: site(res('console.log(1)', 'text/javascript'), res('{"chainId":8453}', 'application/json')) })
    expect(r.ok).toBe(true)
  })
  it('says how many RPC addresses the Worker has, and does not judge it', async () => {
    const said = async (config: string) => {
      const r = await smokeTest('https://x', { get: site(res('console.log(1)', 'text/javascript'), res(config, 'application/json')) })
      return [r.ok, r.checks.at(-1)!.detail]
    }
    expect(await said('{"chainReads":{"1":{"addresses":2,"domains":2},"8453":{"addresses":1,"domains":1}}}')).toEqual([true, '200 application/json; RPC addresses chain 1: 2 of 2 domains, chain 8453: 1 of 1 domains (WARNING: it needs 3)'])
    // Base signs people in, and needs one to spare; Monad needs two.
    const warned = async (base: number, monad: number) => (await said(`{"chainReads":{"1":{"addresses":1,"domains":1},"143":{"addresses":3,"domains":${monad}},"8453":{"addresses":3,"domains":${base}}}}`))[1]!.toString().match(/chain \d+: \d of \d domains \(WARNING: it needs \d\)/g)
    expect(await warned(3, 2)).toBeNull()
    expect(await warned(2, 2)).toEqual(['chain 8453: 3 of 2 domains (WARNING: it needs 3)'])
    expect(await warned(3, 1)).toEqual(['chain 143: 3 of 1 domains (WARNING: it needs 2)'])
    expect(await said('{}')).toEqual([true, '200 application/json'])
  })
  it('fails when the asset is the HTML fallback', async () => {
    const r = await smokeTest('https://x', { get: site(res(html, 'text/html'), res('{}', 'application/json')) })
    expect(r.ok).toBe(false)
  })
  it('finds the BETA badge in a chunk the entry imports', async () => {
    const get = async (url: string) =>
      url.endsWith('/assets/index-abc.js') ? res('import("./root-xyz.js")', 'text/javascript')
      : url.endsWith('/assets/root-xyz.js') ? res('className:"beta-mark"', 'text/javascript')
      : url.endsWith('/api/config') ? res('{}', 'application/json') : res(html, 'text/html')
    const r = await smokeTest('https://x', { expectBetaBadge: true, get })
    expect(r.ok).toBe(true)
  })
  it('looks for what the beta build really paints', async () => {
    const root = await Bun.file(new URL('../../../apps/mamoru-app/src/web/routes/root.tsx', import.meta.url)).text()
    const smoke = await Bun.file(new URL('./smoke.ts', import.meta.url)).text()
    const mark = /BETA_MARK = '([^']+)'/.exec(smoke)![1]!
    expect(root).toMatch(new RegExp(`VITE_BETA === '1' \\? \\(\\s*<p className="${mark}"`))
    // Nowhere else in the app's code: a second use outside that branch would reach production's bundle.
    const uses: string[] = []
    for await (const f of new Bun.Glob('**/*.{ts,tsx}').scan(new URL('../../../apps/mamoru-app/src', import.meta.url).pathname)) {
      const text = await Bun.file(new URL(`../../../apps/mamoru-app/src/${f}`, import.meta.url)).text()
      // The test id beside the class counts once with it.
      for (const _ of text.replaceAll(` data-testid="${mark}"`, '').matchAll(new RegExp(`\\b${mark}\\b`, 'g'))) uses.push(f)
    }
    expect(uses).toEqual(['web/routes/root.tsx'])
  })
  it('the word BETA alone is not the mark', async () => {
    const r = await smokeTest('https://x', { expectBetaBadge: true, get: site(res('"BETA"', 'text/javascript'), res('{}', 'application/json')) })
    expect(r.ok).toBe(false)
  })
  it('fails when no chunk carries the BETA badge', async () => {
    const get = async (url: string) =>
      url.endsWith('/assets/index-abc.js') ? res('import("./root-xyz.js")', 'text/javascript')
      : url.endsWith('.js') ? res('console.log(1)', 'text/javascript')
      : url.endsWith('/api/config') ? res('{}', 'application/json') : res(html, 'text/html')
    const r = await smokeTest('https://x', { expectBetaBadge: true, get })
    expect(r.ok).toBe(false)
  })
  it('only follows quoted chunk paths, not code like res.json() or e.jsx()', async () => {
    const seen: string[] = []
    const get = async (url: string) => {
      seen.push(url)
      return url.endsWith('/assets/index-abc.js') ? res('r.json();e.jsx(a);"manifest.json";import("./root-xyz.js")', 'text/javascript')
        : url.endsWith('/assets/root-xyz.js') ? res('className:"beta-mark"', 'text/javascript')
        : url.endsWith('/api/config') ? res('{}', 'application/json') : res(html, 'text/html')
    }
    const r = await smokeTest('https://x', { expectBetaBadge: true, get })
    expect(r.ok).toBe(true)
    expect(seen.filter((u) => u.includes('/assets/') && !u.endsWith('index-abc.js'))).toEqual(['https://x/assets/root-xyz.js'])
  })
  // One entry per round: what the site answers in it, the last one for good.
  type Round = 'new' | 'old' | 'mixed' | 'down'
  function rounds(...list: Round[]) {
    let n = 0
    const page = (name: string) => html.replace('abc', name)
    const get = async (url: string) => {
      if (url.endsWith('/')) n++
      const r = list[Math.min(n, list.length) - 1]!
      if (r === 'down') throw new Error('fetch failed')
      if (url.endsWith('/')) return res(page(r === 'new' ? 'abc' : 'old'), 'text/html')
      if (url.endsWith('/api/config')) return res('{}', 'application/json')
      const served = r === 'old' ? '/assets/index-old.js' : '/assets/index-abc.js'
      return url.endsWith(served) ? res('1', 'text/javascript') : res(html, 'text/html')
    }
    return { get, asked: () => n }
  }
  const expectAsset = '/assets/index-abc.js'
  it('a deploy still reaching the edges is asked again until two rounds in a row are clean', async () => {
    const s = rounds('down', 'mixed', 'new', 'new')
    expect((await smokeTest('https://x', { get: s.get, expectAsset })).ok).toBe(true)
    expect(s.asked()).toBe(4)
    const once = rounds('new')
    expect((await smokeTest('https://x', { get: once.get, expectAsset })).ok).toBe(true)
    expect(once.asked()).toBe(1)
  })
  it('the version before, served whole, never counts as a pass', async () => {
    const r = await smokeTest('https://x', { get: rounds('old').get, expectAsset })
    expect(r.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(['index.html is the one just built'])
  })
  it('a fault on some requests is not a pass for one clean round', async () => {
    expect((await smokeTest('https://x', { get: rounds('mixed', 'new', 'mixed', 'new', 'mixed').get, expectAsset })).ok).toBe(false)
  })
  it('the first clean round after the last wait gets one more, which decides', async () => {
    const good = rounds('mixed', 'mixed', 'mixed', 'new')
    expect((await smokeTest('https://x', { get: good.get, expectAsset })).ok).toBe(true)
    expect(good.asked()).toBe(5)
    const bad = rounds('mixed', 'mixed', 'mixed', 'new', 'mixed')
    expect((await smokeTest('https://x', { get: bad.get, expectAsset })).ok).toBe(false)
    expect(bad.asked()).toBe(5)
    const gone = rounds('mixed', 'mixed', 'mixed', 'new', 'down')
    await expect(smokeTest('https://x', { get: gone.get, expectAsset })).rejects.toThrow('fetch failed')
    expect(gone.asked()).toBe(5)
  })
  it('gives up after its waits, with the last error', async () => {
    const s = rounds('down')
    await expect(smokeTest('https://x', { get: s.get })).rejects.toThrow('fetch failed')
    expect(s.asked()).toBe(4)
  })
  it('with no waits, a faulty first round is the only one', async () => {
    const s = rounds('mixed', 'new')
    expect((await smokeTest('https://x', { get: s.get, expectAsset, waitsMs: [] })).ok).toBe(false)
    expect(s.asked()).toBe(1)
  })
  it('fails when the config route is the HTML fallback', async () => {
    const r = await smokeTest('https://x', { get: site(res('console.log(1)', 'text/javascript'), res(html, 'text/html')) })
    expect(r.ok).toBe(false)
  })
})
