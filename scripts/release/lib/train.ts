// The release train (otto/mamoru#515): what to do next with beta and production, decided from values the train script
// reads (refs, the release log, the GO log, the pull requests in each batch, the queue state, the clock). Pure, so every
// rule is tested without git, GitHub or wrangler.
//
// The weekly cycle (Otto, 3 Dec 2026, noema decision `2026-12-03-ciclo-de-release-semanal`):
//   Monday–Thursday  merges to main are cut to beta continuously; people and agents try beta and object to a piece
//                    (`train object <pr>`) when it fails or regresses.
//   Thursday         freeze (`train freeze <sha>`, the sha beta runs): objected pieces are reverted on main first, and
//                    the frozen sha is Friday's candidate. Beta holds it: nothing is cut until it ships or the freeze
//                    is cancelled, so what merges after the freeze waits for next week unless a new freeze takes it.
//   Friday           the train promotes the candidate inside PROD_WINDOW by the rules below, with no GO per version.
// Nothing else reaches production: no candidate, no release. A hotfix (a bug that hurts users) is a merged pull request
// shipped alone on its own branch from what production runs, by a coordinator (`train hotfix`, lib/hotfix.ts,
// otto/mamoru#533); a GO for one change never ships the whole beta. The train waits while a hotfix soaks on beta, and
// never promotes a candidate that lacks the hotfix production runs.
// The rules:
//
//   soak     T1 batch 2 h (the default since 22-oct-2026), T3 batch 6 h: without a person trying the change on beta
//            the soak is longer. A GO may ask a longer soak, never a shorter one.
//   objected a piece of the batch with an open objection stops it: revert it on main, cut beta, freeze again, withdraw.
//   health   decided by the script, not here: beta smoke test passing now, and Worker errors on beta during the soak no
//            worse than before it (lib/worker-errors.ts).
//   GO       contracts, Worker config (bindings, vars, routes), or a pull request labelled `needs-go` (its author knows
//            of a step a person does in production: a secret on prod, a manual check): a person says when. D1 is shared
//            by beta and production, so a migration is already live when its beta is cut.
//   cut      when no candidate is waiting and main has app changes, no D1 migration (D1 is shared: a person applies it),
//            and every commit belongs to a pull request. Deploy notes that ask for anything are steps to do before beta
//            (an operator redeploy, a migration): the coordinator cuts that beta.
//
// A sha that failed in production (smoke test or watch, then rolled back) is never promoted again by the train.
import { deployNotesNone } from './automerge.ts'
import { soakVerdict } from './gate.ts'
import { closedReason, type Closed } from './queue.ts'
import { promisedSoak, type ReleaseRecord } from './release-log.ts'
import { tierOfAll, type Tier } from './risk-tier.ts'

export const SOAK_HOURS: Record<Tier, number> = { 1: 2, 3: 6 }

/** When the train may start a production deploy: Friday, 10:00 to 17:00 in Madrid, so the watch and anything after it
 * happen while people are at work. `weekday` is 0 = Sunday … 6 = Saturday; hours are [from, to). */
export type Window = { tz: string; weekday: number; fromHour: number; toHour: number }
export const PROD_WINDOW: Window = { tz: 'Europe/Madrid', weekday: 5, fromHour: 10, toHour: 17 }
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function inWindow(now: Date, w: Window): boolean {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: w.tz, weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const day = DAYS.indexOf(parts.find((p) => p.type === 'weekday')!.value)
  const hour = Number(parts.find((p) => p.type === 'hour')!.value)
  return day === w.weekday && hour >= w.fromHour && hour < w.toHour
}
/** A production deploy may start only with 15 minutes of the window still ahead: the build and the deploy itself must
 * not run past its end. Checked by decide() and again right before deploy:prod (the reads take time). */
export const START_MARGIN_MS = 15 * 60_000
export const mayStartDeploy = (now: Date, w: Window) => inWindow(now, w) && inWindow(new Date(now.getTime() + START_MARGIN_MS), w)
export const windowText = (w: Window) => `${DAYS[w.weekday]} ${String(w.fromHour).padStart(2, '0')}:00–${String(w.toHour).padStart(2, '0')}:00 ${w.tz}`

/** Thursday's freeze: `sha` is the Friday candidate (what beta ran when it was recorded). A record with `cancel` drops the
 * pending candidate. The newest record wins. */
export type FreezeRecord = { sha: string; at: string; note: string; cancel?: boolean }
/** A piece of beta someone saw fail or regress. The newest record per pull request wins; `withdrawn` clears it (after its
 * revert, or when it was a false alarm, said in the note). */
export type Objection = { pr: number; at: string; note: string; withdrawn?: boolean; inBeta?: boolean }
// `inBeta` is set by the train when it reads the log: the pull request's merge commit is in what beta runs. An objection
// stops the candidate when its pull request is in the batch or in beta at all, so a piece production already runs and
// that regressed on beta is not shipped again unseen.

/** Arguments of the train's subcommands, strictly: `--name value` for the names in `values`, `--name` alone for `flags`,
 * anything else starting with `--` refused, and a value never taken for a flag (`--note --withdraw` is a note). */
export function parseArgs(args: readonly string[], spec: { values: string[]; flags: string[] }) {
  const positional: string[] = []
  const values: Record<string, string> = {}
  const flags = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith('--')) {
      positional.push(a)
      continue
    }
    const name = a.slice(2)
    if (spec.flags.includes(name)) {
      if (flags.has(name)) throw new Error(`--${name} given twice`)
      flags.add(name)
    } else if (spec.values.includes(name)) {
      const v = args[++i]
      if (v === undefined) throw new Error(`--${name} needs a value`)
      if (name in values) throw new Error(`--${name} given twice`)
      values[name] = v
    } else throw new Error(`unknown option ${a}`)
  }
  return { positional, values, flags }
}

export function openObjections(objections: readonly Objection[]): Map<number, Objection> {
  const last = new Map<number, Objection>()
  for (const o of [...objections].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) last.set(o.pr, o)
  for (const [pr, o] of last) if (o.withdrawn) last.delete(pr)
  return last
}

export type BatchPr = { number: number; labels: string[]; body: string }
/** The commits of a range, with the pull requests merged into main that each one belongs to. `unmapped` lists the
 * commits that belong to none: nothing about them (deploy notes, labels) can be read, so a person looks. */
export type Batch = { files: string[]; prs: BatchPr[]; unmapped: string[] }
export type GoRecord = { sha: string; at: string; note: string; soakHours?: number }

export type TrainInput = {
  now: Date
  main: string
  beta: string
  records: readonly ReleaseRecord[]
  closed?: Closed
  /** What production would get: the commits between the production sha and beta. */
  ship: Batch
  /** What the next beta would get: the commits between beta and main. */
  next: Batch
  /** The version ids Cloudflare says are live now. The train acts only when they are the ones the release log says. */
  live: { prod: string | null; beta: string | null }
  /** A production deploy the train started and did not see through its watch (a marker left by an interrupted run). */
  pendingWatch?: { sha: string; at: string }
  gos: readonly GoRecord[]
  freezes: readonly FreezeRecord[]
  objections: readonly Objection[]
  /** PROD_WINDOW unless a test says otherwise. */
  window?: Window
  /** CI finished green on main's sha (GitHub refuses the push to beta otherwise). */
  mainCiGreen: boolean
  /** For each hotfix production carries (prodHotfixes): whether that pull request is in what beta runs. */
  prodHotfixesInBeta?: Record<number, boolean>
}

/** The candidate waiting for Friday: the newest freeze, unless it was cancelled or production already ran it. */
export function candidate(freezes: readonly FreezeRecord[], records: readonly ReleaseRecord[]): FreezeRecord | undefined {
  const f = [...freezes].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1)
  if (!f || f.cancel) return undefined
  // Consumed by its deploy: once production got that sha after the freeze (good or rolled back), the freeze is spent, so
  // a later release or rollback never brings it back. A sha production already runs is nothing to ship either.
  const deployed = records.some((r) => r.env === 'prod' && r.sha === f.sha && Date.parse(r.at) >= Date.parse(f.at))
  return deployed || f.sha === prodSha(records) ? undefined : f
}

export type Action =
  | { kind: 'wait'; reason: string }
  | { kind: 'coordinator'; reason: string }
  | { kind: 'promote'; sha: string; minSoakHours: number; soakedHours: number; reason: string }
  | { kind: 'cut'; sha: string; reason: string }

const short = (s: string) => s.slice(0, 7)

/** The sha production runs: newest first, the first prod record with a passing smoke test whose sha was not rolled back
 * by a later record. A rollback record cancels every earlier deploy of its sha, so production falls back to the release
 * before it, which is what the rollback put back. */
export function prodSha(records: readonly ReleaseRecord[]): string | undefined {
  const prod = records.filter((r) => r.env === 'prod').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const rolledBack = new Set<string>()
  for (const r of prod) {
    if (r.rolledBack) rolledBack.add(r.sha)
    else if (r.smokeOk && !rolledBack.has(r.sha)) return r.sha
  }
  return undefined
}

/**
 * The hotfixes production carries (otto/mamoru#533): a hotfix is built on what production ran, so a second one stacks on
 * the first. Newest first, the good production records back to the last release that was not a hotfix (rolled-back and
 * failed ones skipped, as prodSha does); every `hotfixPr` among them is in production now.
 */
export function prodHotfixes(records: readonly ReleaseRecord[]): number[] {
  const prod = records.filter((r) => r.env === 'prod').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const rolledBack = new Set<string>()
  const out: number[] = []
  for (const r of prod) {
    if (r.rolledBack) rolledBack.add(r.sha)
    else if (r.smokeOk && !rolledBack.has(r.sha)) {
      if (r.hotfixPr === undefined) break
      if (!out.includes(r.hotfixPr)) out.push(r.hotfixPr)
    }
  }
  return out
}

/** A hotfix build left on beta this long is stalled (abandoned, or a step failed): a person looks. */
export const HOTFIX_STALE_HOURS = 6

/** Files a release reaches users through: the app, the packages it bundles, D1, the lockfile (the root package.json
 * holds scripts; a dependency change shows in bun.lock). */
export const APP_PATHS = /^(apps\/mamoru-app\/|packages\/|migrations\/|bun\.lock$)/
const TEST_ONLY = /(\.test\.tsx?$|\/test\/|\/__fixtures__\/|\/fixtures\/)/

export function appChanges(files: readonly string[]): string[] {
  return files.filter((f) => APP_PATHS.test(f) && !TEST_ONLY.test(f))
}

const MANUAL_FILES: [RegExp, string][] = [
  [/^contracts\//, 'contract'],
  [/^apps\/mamoru-app\/wrangler\.[a-z]+$/, 'Worker config (bindings, vars, routes)'],
]
export const NEEDS_GO_LABEL = 'needs-go'
const notesOf = (body: string) => /^##\s+Deploy notes\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(body)?.[1]?.replace(/<!--[\s\S]*?-->/g, '').trim()

/** Clauses the deploy notes may have after "None" and still ask for nothing: the template's own words. */
const NOTHING_CLAUSES: RegExp[] = [
  /^no (new )?(d1 )?migrations?$/,
  /^no (new )?secrets?( or variables?)?$/,
  /^no (new )?(env|variables?)$/,
  /^no operator (restart|redeploy)$/,
  /^app only$/,
]

/**
 * The deploy notes ask for nothing: exactly "None", or "None" followed only by the template's clauses ("no migration,
 * no secret, no operator restart. App only.") and at the end "Soak on beta: yes" or "no". An allowlist: anything else
 * (what to try on beta included) is read by a person, who cuts that beta.
 */
export function notesAskNothing(body: string): boolean {
  if (deployNotesNone(body)) return true
  const notes = notesOf(body)
  if (!notes) return false
  const m = /^none\b\s*[:.,;-]?\s*([^]*)$/i.exec(notes)
  if (!m) return false
  const [before, ...soak] = m[1]!.split(/\bsoak on beta\b/i)
  if (soak.length > 1) return false
  const clauses = before!.toLowerCase().split(/[.,;:\n]+/).map((c) => c.replace(/^(and|but)\s+/, '').trim()).filter(Boolean)
  if (!clauses.every((c) => NOTHING_CLAUSES.some((re) => re.test(c)))) return false
  // The soak sentence in its fixed form only: free text after it (what to try, or a step dressed as one) goes to a person.
  return soak.length === 0 || /^\s*:?\s*(yes|no)\.?\s*$/i.test(soak[0]!)
}

/** Why a batch needs Otto's GO before production; empty when the policy decides. */
export function needsGo(batch: Batch): string[] {
  const out: string[] = []
  for (const [re, what] of MANUAL_FILES) {
    const hit = batch.files.find((f) => re.test(f))
    if (hit) out.push(`${what}: ${hit}`)
  }
  for (const pr of batch.prs) if (pr.labels.some((l) => l.toLowerCase() === NEEDS_GO_LABEL)) out.push(`#${pr.number} is labelled ${NEEDS_GO_LABEL}`)
  if (batch.unmapped.length > 0) out.push(`commits with no pull request merged into main: ${batch.unmapped.map(short).join(' ')}`)
  return out
}

export function decide(input: TrainInput): Action {
  const { beta, main, records } = input
  if (input.pendingWatch)
    return { kind: 'coordinator', reason: `the production deploy of ${short(input.pendingWatch.sha)} at ${input.pendingWatch.at.slice(0, 16)} was not watched to the end (the run stopped): check production, roll back if needed, then remove the marker.` }
  const prod = prodSha(records)
  if (!prod) return { kind: 'coordinator', reason: 'the release log of this machine has no good production release: run the next one by hand (docs/process/releasing.md).' }
  // The log is one machine's memory: a release or rollback by hand elsewhere is not in it. Cloudflare says what runs.
  const newest = (env: 'prod' | 'beta', sha: string) => records.filter((r) => r.env === env && r.sha === sha && r.smokeOk && !r.rolledBack).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  const prodRec = newest('prod', prod)
  if (!prodRec || input.live.prod !== prodRec.versionId)
    return { kind: 'coordinator', reason: `production runs version ${input.live.prod ?? 'none'}, the release log says ${prodRec?.versionId ?? '?'} (${short(prod)}): a release or rollback happened outside this log.` }
  const betaRec = records.filter((r) => r.env === 'beta').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  // A hotfix build on beta (otto/mamoru#533): beta runs it on purpose, not origin/beta. While it soaks the train waits; once
  // production has it, beta goes back to its branch.
  if (betaRec?.hotfixPr !== undefined && input.live.beta === betaRec.versionId) {
    const put = `put beta back with \`bun run deploy:beta\``
    if (!betaRec.smokeOk) return { kind: 'coordinator', reason: `hotfix #${betaRec.hotfixPr} (${short(betaRec.sha)}) failed its smoke test on beta: ${put}.` }
    if (records.some((r) => r.env === 'prod' && r.sha === betaRec.sha && (!r.smokeOk || r.rolledBack)))
      return { kind: 'coordinator', reason: `hotfix #${betaRec.hotfixPr} (${short(betaRec.sha)}) failed in production and beta still runs it: ${put}.` }
    // Stalled: well past the soak it promised (at least HOTFIX_STALE_HOURS), and still not shipped.
    const staleHours = Math.max(HOTFIX_STALE_HOURS, promisedSoak(records, betaRec.sha, betaRec.hotfixPr) + 2)
    if (input.now.getTime() - Date.parse(betaRec.at) > staleHours * 3_600_000 && !newest('prod', betaRec.sha))
      return { kind: 'coordinator', reason: `hotfix #${betaRec.hotfixPr} (${short(betaRec.sha)}) has been on beta for over ${staleHours} h without shipping: ship it or ${put}.` }
    if (newest('prod', betaRec.sha))
      return { kind: 'coordinator', reason: `hotfix #${betaRec.hotfixPr} (${short(betaRec.sha)}) is in production and beta still runs it: put beta back with \`bun run train hotfix ${betaRec.hotfixPr} --note "…" --apply\` or \`bun run deploy:beta\`.` }
    return { kind: 'wait', reason: `hotfix #${betaRec.hotfixPr} (${short(betaRec.sha)}) soaks on beta; \`bun run train hotfix ${betaRec.hotfixPr}\` ships it and puts beta back.` }
  }
  if (!betaRec || betaRec.sha !== beta || input.live.beta !== betaRec.versionId)
    return { kind: 'coordinator', reason: `beta runs version ${input.live.beta ?? 'none'}, the release log's last beta deploy is ${betaRec ? `${betaRec.versionId} (${short(betaRec.sha)})` : 'none'}, origin/beta is ${short(beta)}: deploy beta again with \`bun run deploy:beta\`.` }

  const failedInProd = (sha: string) => records.some((r) => r.env === 'prod' && r.sha === sha && (!r.smokeOk || r.rolledBack))
  const window = input.window ?? PROD_WINDOW
  const frozen = candidate(input.freezes, records)

  // 1. A frozen candidate: beta holds it, and the train promotes it inside the window when nothing stops it. Every check
  // but the window runs before Friday, so a problem reaches a coordinator on Thursday, not at the window.
  if (frozen) {
    const shut = closedReason(input.closed)
    if (shut) return { kind: 'wait', reason: shut }
    if (beta !== frozen.sha)
      return { kind: 'coordinator', reason: `the candidate frozen at ${frozen.at.slice(0, 16)} is ${short(frozen.sha)} but beta runs ${short(beta)}: freeze what beta runs (\`bun run train freeze ${beta} --note "…"\`) or cancel the freeze.` }
    if (failedInProd(beta)) return { kind: 'coordinator', reason: `${short(beta)} failed in production and was rolled back: fix forward, then freeze again.` }
    // Production runs a hotfix: a candidate without its pull request would take the fix back out.
    const missing = prodHotfixes(records).filter((pr) => input.prodHotfixesInBeta?.[pr] !== true)
    if (missing.length > 0)
      return { kind: 'coordinator', reason: `production runs hotfix ${missing.map((n) => `#${n}`).join(' ')} and the candidate ${short(beta)} does not have it: promoting would undo it. Cut beta at a main that has it and freeze again.` }
    const open = openObjections(input.objections)
    const inShip = new Set(input.ship.prs.map((p) => p.number))
    const objected = [...open.values()].filter((o) => inShip.has(o.pr) || o.inBeta).map((o) => `#${o.pr} (${o.note})`)
    if (objected.length > 0)
      return { kind: 'coordinator', reason: `objected in the candidate ${short(beta)}: ${objected.join('; ')}. Revert each on main, cut beta, freeze again, then \`bun run train object <pr> --withdraw --note "reverted in #…"\`.` }
    const go = [...input.gos].reverse().find((g) => g.sha === beta)
    const manual = needsGo(input.ship)
    if (manual.length > 0 && !go) return { kind: 'coordinator', reason: `GO needed for ${short(beta)} (\`bun run train go ${beta} --note "…"\`): ${manual.join('; ')}` }
    const tier = tierOfAll(input.ship.files)
    const minSoakHours = Math.max(SOAK_HOURS[tier], go?.soakHours ?? 0)
    const soak = soakVerdict(records, beta, input.now, { minHours: minSoakHours })
    // No hours means no soak at all (no record of beta running it, or its smoke test failed): a person looks.
    if (!soak.ok) return { kind: soak.hours === undefined ? 'coordinator' : 'wait', reason: soak.reason }
    if (!mayStartDeploy(input.now, window)) return { kind: 'wait', reason: `candidate ${short(beta)} (frozen ${frozen.at.slice(0, 16)}) is ready; it ships in the window, ${windowText(window)}.` }
    return { kind: 'promote', sha: beta, minSoakHours, soakedHours: soak.hours!, reason: `weekly release: T${tier}, frozen ${frozen.at.slice(0, 16)} (${frozen.note})${go ? `, GO ${go.at.slice(0, 16)}: ${go.note}` : ''}` }
  }

  // 2. No candidate waiting: beta follows main.
  if (main === beta) return { kind: 'wait', reason: 'nothing on main after beta.' }
  const app = appChanges(input.next.files)
  if (app.length === 0) return { kind: 'wait', reason: `main is ahead of beta with no app change (${input.next.files.length} files): nothing to release.` }
  const shut = closedReason(input.closed)
  if (shut) return { kind: 'wait', reason: shut }
  if (input.next.unmapped.length > 0) return { kind: 'coordinator', reason: `commits with no pull request merged into main between beta and ${short(main)}: ${input.next.unmapped.map(short).join(' ')}. Cut this beta by hand.` }
  // D1 is shared: cutting beta migrates production's data. A person does that, whatever the notes say.
  const migration = input.next.files.find((f) => f.startsWith('migrations/'))
  if (migration) return { kind: 'coordinator', reason: `${migration} is in the next beta: D1 is shared with production, so a coordinator applies it and cuts beta at ${short(main)} by hand.` }
  const notes = input.next.prs.filter((p) => !notesAskNothing(p.body)).map((p) => `#${p.number}`)
  if (notes.length > 0) return { kind: 'coordinator', reason: `deploy notes to do before beta, in their order: ${notes.join(' ')}. Then cut beta at ${short(main)} by hand.` }
  if (!input.mainCiGreen) return { kind: 'wait', reason: `CI has not finished green on ${short(main)}.` }
  return { kind: 'cut', sha: main, reason: `${app.length} app files after ${short(beta)}` }
}
