// The smoke test must not pass on the SPA fallback: a missing asset or API route answers 200 with HTML.
import { describe, expect, it } from 'bun:test'
import { smokeTest as smokeTestWithWaits } from './smoke.ts'

const smokeTest: typeof smokeTestWithWaits = (url, opts) => smokeTestWithWaits(url, { waitsMs: [0, 0], ...opts })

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
  it('fails when the asset is the HTML fallback', async () => {
    const r = await smokeTest('https://x', { get: site(res(html, 'text/html'), res('{}', 'application/json')) })
    expect(r.ok).toBe(false)
  })
  it('finds the BETA badge in a chunk the entry imports', async () => {
    const get = async (url: string) =>
      url.endsWith('/assets/index-abc.js') ? res('import("./root-xyz.js")', 'text/javascript')
      : url.endsWith('/assets/root-xyz.js') ? res('"BETA · real funds"', 'text/javascript')
      : url.endsWith('/api/config') ? res('{}', 'application/json') : res(html, 'text/html')
    const r = await smokeTest('https://x', { expectBetaBadge: true, get })
    expect(r.ok).toBe(true)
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
        : url.endsWith('/assets/root-xyz.js') ? res('"BETA"', 'text/javascript')
        : url.endsWith('/api/config') ? res('{}', 'application/json') : res(html, 'text/html')
    }
    const r = await smokeTest('https://x', { expectBetaBadge: true, get })
    expect(r.ok).toBe(true)
    expect(seen.filter((u) => u.includes('/assets/') && !u.endsWith('index-abc.js'))).toEqual(['https://x/assets/root-xyz.js'])
  })
  it('asks again when an edge still serves the shell of the version before, or a request does not get through', async () => {
    // Each round starts with the shell: the old one names an asset the new version does not have.
    let round = 0
    const get = async (url: string) => {
      if (url.endsWith('/') && ++round === 1) throw new Error('fetch failed')
      if (url.endsWith('/')) return res(round === 2 ? html.replace('abc', 'old') : html, 'text/html')
      return url.endsWith('/assets/index-abc.js') ? res('1', 'text/javascript') : url.endsWith('/api/config') ? res('{}', 'application/json') : res(html, 'text/html')
    }
    expect((await smokeTest('https://x', { get })).ok).toBe(true)
    expect(round).toBe(3)
  })
  it('gives up after its waits, with the last result or the last error', async () => {
    let asked = 0
    const down = async () => { asked++; throw new Error('fetch failed') }
    await expect(smokeTest('https://x', { get: down })).rejects.toThrow('fetch failed')
    expect(asked).toBe(3)
  })
  it('fails when the config route is the HTML fallback', async () => {
    const r = await smokeTest('https://x', { get: site(res('console.log(1)', 'text/javascript'), res(html, 'text/html')) })
    expect(r.ok).toBe(false)
  })
})
