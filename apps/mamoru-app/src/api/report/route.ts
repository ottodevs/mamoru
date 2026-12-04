// otto/mamoru#476: GET /api/accounts/:accountKey/report?from=YYYY-MM-DD&to=YYYY-MM-DD[&preset=last|start|custom]
// -> application/pdf, the one-page report of the signed-in owner's account. Same ownership rule as every account read
// (a key that is not the session's own is the same 404), and behind the /ops flag user_report (otto/mamoru#475). It is
// the heaviest read the app serves, so it has its own limit on top of the account read limit: REPORT_LIMIT
// (wrangler.jsonc), keyed by account, few per minute; the page throttles its button as well. Pure D1 reads (data.ts),
// never the operator; nothing is written.
import type { Context } from 'hono'
import type { AppEnv } from '../context.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { ACCOUNT_KEY } from '../onboarding/account.ts'
import { ownedSleeve } from '../sleeves.ts'
import { userReportFor } from '../ops-flags.ts'
import { daysBetween, loadReport } from './data.ts'
import { renderReport, type ReportImages, type ReportPreset } from './layout.ts'
import { pngToPdfImage } from './png.ts'

/** The longest range one report covers (the account's life so far fits in it for a long while). */
export const REPORT_MAX_DAYS = 400
const DAY = /^\d{4}-\d{2}-\d{2}$/
const validDay = (s: string | undefined): s is string => {
  if (!s || !DAY.test(s)) return false
  const t = Date.parse(`${s}T00:00:00.000Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s
}

/** The app's logo and seal, read once per isolate from the static assets; a miss draws the page without them. */
let images: Promise<ReportImages> | null = null
function loadImages(assets: AppEnv['Bindings']['ASSETS'], origin: string): Promise<ReportImages> {
  if (!assets) return Promise.resolve({})
  images ??= (async () => {
    const one = async (path: string) => {
      try {
        const res = await assets.fetch(new Request(new URL(path, origin).toString()))
        return res.ok ? ((await pngToPdfImage(new Uint8Array(await res.arrayBuffer()))) ?? undefined) : undefined
      } catch {
        return undefined
      }
    }
    const [logo, seal] = await Promise.all([one('/mark-two-stones.png'), one('/seal-mamoru.png')])
    const out: ReportImages = {}
    if (logo) out.logo = logo
    if (seal) out.seal = seal
    // A failed read is tried again by the next report, not remembered.
    if (!logo || !seal) images = null
    return out
  })()
  return images
}

export async function reportRoute(c: Context<AppEnv>) {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const accountKey = c.req.param('accountKey') ?? ''
  if (!ACCOUNT_KEY.test(accountKey)) return accountNotFound(c)
  const account = await ownedSleeve(c, session.userId, accountKey)
  if (!account) return accountNotFound(c)
  // otto/mamoru#475: behind the /ops flag user_report (default off); off, the route is not there for this account.
  if (!(await userReportFor(c.env.DB, { accountKey: account.account_key, address: account.address }))) return accountNotFound(c)
  c.set('accountKey', account.account_key)

  const today = c.var.now().toISOString().slice(0, 10)
  const presetQ = c.req.query('preset')
  let from = c.req.query('from')
  let to = c.req.query('to')
  // A preset range ends on the page's today: a clock a little ahead of the Worker's (past UTC midnight) asks for
  // tomorrow (one day ahead, `daysBetween` counts both ends); it is cut to today rather than refused. A custom range is taken as typed.
  if ((presetQ === 'last' || presetQ === 'start') && validDay(from) && validDay(to) && from <= to && to > today && daysBetween(today, to) === 2) {
    to = today
    if (from > to) from = to
  }
  if (!validDay(from) || !validDay(to) || from > to || to > today) return apiError(c, 400, 'Pick a period with a start and an end day, up to today.')
  if (daysBetween(from, to) > REPORT_MAX_DAYS) return apiError(c, 400, `A report covers at most ${REPORT_MAX_DAYS} days.`)
  const preset: ReportPreset = presetQ === 'last' || presetQ === 'start' ? presetQ : 'custom'

  const limiter = c.env.REPORT_LIMIT
  if (limiter) {
    let ok = true
    try {
      ok = (await limiter.limit({ key: `report:${account.account_key}` })).success
    } catch {
      console.error('report: rate limiter did not answer')
    }
    if (!ok) {
      c.header('retry-after', '60')
      return apiError(c, 429, 'A report was made a moment ago. Wait a minute and try again.', 'READ_RATE_LIMITED')
    }
  }

  const data = await loadReport(c.env.DB, session.userId, account, { from, to }, c.var.now())
  const pdf = await renderReport(data, { images: await loadImages(c.env.ASSETS, new URL(c.req.url).origin), preset })
  return new Response(pdf as Uint8Array<ArrayBuffer>, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="mamoru-report-${from}-${to}.pdf"`,
      'cache-control': 'private, no-store',
    },
  })
}
