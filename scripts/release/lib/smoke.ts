// Post-deploy smoke test: the deployed Worker serves its SPA shell, the asset it references actually
// resolves (catches a stale Worker-vs-assets mismatch), and the API responds.
export type SmokeCheck = { name: string; ok: boolean; detail: string }
export type SmokeResult = { ok: boolean; checks: SmokeCheck[] }

/** Only what the checks read, so a test can serve its own responses. */
type Page = { status: number; headers: { get(name: string): string | null }; text(): Promise<string>; json(): Promise<unknown> }
type Get = (url: string) => Promise<Page>
// A request with no answer ends as a failed round: without a limit it would hold the deploy, and the rollback with it.
const httpGet: Get = (url) => fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000) })

/** The class of the corner mark in routes/root.tsx: only a build with VITE_BETA=1 has it in its JavaScript. */
const BETA_MARK = 'beta-mark'

/** Providers of different domains that a network needs (docs/process/rpc-providers.md): Base one to spare, because a sign-in reads it. */
const DOMAINS_NEEDED: Record<string, number> = { 8453: 3, 143: 2 }

/** `expectAsset`: the script the shell just built names (`shellAsset`), so the version before it never counts as a pass. */
type SmokeOptions = { expectBetaBadge?: boolean; expectAsset?: string | null; get?: Get; waitsMs?: number[] }

/** The first built script an index.html names. */
export const shellAsset = (html: string): string | null => html.match(/\/assets\/[^"']+?\.js/)?.[0] ?? null

/** For some seconds after a deploy an edge can still serve the version before it: the shell of one version and the assets
 * of the other, which reads as a broken deploy (beta, 28 Dec) and in production rolls a good one back. On 29 Dec the first
 * clean round came 45 s after the first one, with no wait left to confirm it. */
const WAITS_MS = [5_000, 10_000, 15_000, 15_000, 15_000, 15_000]

/**
 * The smoke checks. When one fails, or a request does not get through, all of them run again after a wait, and then two
 * clean rounds in a row are needed: a fault that shows on some requests only is not a pass for one good answer. When the
 * waits are over and the last round was the first clean one, one more round confirms it or not. A deploy that is really
 * broken fails about 75 s later than its first round.
 */
export async function smokeTest(baseUrl: string, opts: SmokeOptions = {}): Promise<SmokeResult> {
  const waits = opts.waitsMs ?? WAITS_MS
  let clean = 0
  for (let i = 0; ; i++) {
    const last = i >= waits.length
    let seen: string
    try {
      const r = await smokeOnce(baseUrl, opts)
      clean = r.ok ? clean + 1 : 0
      if (r.ok && (i === 0 || clean >= 2)) return r
      // The round after the last wait can be the first clean one: it is confirmed or not by the next one, which ends the test.
      if (last && !r.ok) return r
      seen = r.ok ? 'clean, one more round to confirm it' : r.checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`).join('; ')
    } catch (e) {
      if (last) throw e
      clean = 0
      seen = e instanceof Error ? e.message : String(e)
    }
    const wait = waits[Math.min(i, waits.length - 1)] ?? 0
    console.log(`  smoke round ${i + 1}: ${seen}. Again in ${wait / 1000} s`)
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}

async function smokeOnce(baseUrl: string, opts: SmokeOptions): Promise<SmokeResult> {
  const get = opts.get ?? httpGet
  const checks: SmokeCheck[] = []
  const base = baseUrl.replace(/\/$/, '')

  const home = await get(`${base}/`)
  const html = await home.text()
  checks.push({ name: 'GET / is 200', ok: home.status === 200, detail: String(home.status) })

  const assetPath = shellAsset(html)
  checks.push({ name: 'index.html references a built JS asset', ok: !!assetPath, detail: assetPath ?? 'none found in HTML' })
  if (opts.expectAsset) checks.push({ name: 'index.html is the one just built', ok: assetPath === opts.expectAsset, detail: `expected ${opts.expectAsset}` })
  if (assetPath) {
    const asset = await get(`${base}${assetPath}`)
    // The SPA fallback answers a missing asset with 200 and the HTML shell: the content type tells them apart.
    const type = asset.headers.get('content-type') ?? ''
    checks.push({ name: 'referenced asset resolves as JavaScript (hash matches deployed assets)', ok: asset.status === 200 && /javascript/i.test(type), detail: `${assetPath} -> ${asset.status} ${type}` })
    if (opts.expectBetaBadge) {
      // The badge sits in the root route, which the bundler may split out of the entry chunk (it did once /kitchen
      // became a beta-only route, otto/mamoru#544): look in the entry and in the chunks it imports, one level deep.
      const js = await asset.text()
      let where = js.includes(BETA_MARK) ? assetPath : ''
      if (!where) {
        const chunks = [...new Set([...js.matchAll(/["'`](?:\.\/|\/?assets\/)([\w.-]+\.js)["'`]/g)].map((m) => `/assets/${m[1]}`))]
          .filter((p) => p !== assetPath).slice(0, 60)
        for (const p of chunks) {
          const c = await get(`${base}${p}`)
          if (c.status === 200 && /javascript/i.test(c.headers.get('content-type') ?? '') && (await c.text()).includes(BETA_MARK)) { where = p; break }
        }
      }
      checks.push({ name: 'bundle contains the BETA badge', ok: !!where, detail: where ? `present in ${where}` : 'missing' })
    }
  }

  const api = await get(`${base}/api/config`)
  const config = /json/i.test(api.headers.get('content-type') ?? '') ? await api.json().catch(() => null) : null
  // otto/mamoru#613, #670: said and not judged: what needs two providers refuses by itself without them. Too few is a warning in words.
  const reads = Object.entries((config as { chainReads?: Record<string, { addresses?: unknown; domains?: unknown }> } | null)?.chainReads ?? {}).map(([id, n]) => `chain ${id}: ${n?.addresses} of ${n?.domains} domains${Number(n?.domains) < (DOMAINS_NEEDED[id] ?? 0) ? ` (WARNING: it needs ${DOMAINS_NEEDED[id]})` : ''}`)
  checks.push({ name: 'GET /api/config is 200 JSON (health route)', ok: api.status === 200 && !!config && typeof config === 'object', detail: [`${api.status} ${api.headers.get('content-type') ?? ''}`, ...(reads.length ? [`RPC addresses ${reads.join(', ')}`] : [])].join('; ') })

  return { ok: checks.every((c) => c.ok), checks }
}

export function printSmoke(result: SmokeResult): void {
  for (const c of result.checks) console.log(`  ${c.ok ? 'OK  ' : 'FAIL'} ${c.name} (${c.detail})`)
}
