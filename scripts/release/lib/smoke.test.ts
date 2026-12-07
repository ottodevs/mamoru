// The smoke test must not pass on the SPA fallback: a missing asset or API route answers 200 with HTML.
import { describe, expect, it } from 'bun:test'
import { smokeTest } from './smoke.ts'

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
  it('fails when the config route is the HTML fallback', async () => {
    const r = await smokeTest('https://x', { get: site(res('console.log(1)', 'text/javascript'), res(html, 'text/html')) })
    expect(r.ok).toBe(false)
  })
})
