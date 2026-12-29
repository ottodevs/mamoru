// otto/mamoru#615: the team's Safes are the same MAMORU_TEAM_SAFE* in four places: the app's Worker, its build (the browser takes no
// other address for the team's) and the two operators. A deploy that leaves one of them without its value, or with one that cannot be
// read, is stopped before anything moves. No value is printed, except inside the reason a value of this machine cannot be read.
import { readFileSync } from 'node:fs'
import { $ } from 'bun'
import { teamSafesForBuild, teamSafesFromEnv } from '../../../packages/account/team-safe/index.ts'
import { unitEnvironment, unitTarget } from './operator.ts'
import { childEnv, type WranglerEnv } from './wrangler.ts'

export const TEAM_VARIABLES = ['MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA', 'MAMORU_TEAM_SAFE_FORMER'] as const
export const OPERATOR_UNITS = ['mamoru-operator', 'mamoru-operator-monad'] as const
export type TeamValues = Partial<Record<(typeof TEAM_VARIABLES)[number], string>>
/** What one operator would start with. `problem`: why that is not known. Null: there is no such unit on this machine. */
export type OperatorTeam = { unit: string; values: TeamValues } | { unit: string; problem: string }

/** Those with something in them: an empty or blank one is not set, as for the operators, the Worker and the build. */
const has = (v: TeamValues) => TEAM_VARIABLES.filter((name) => v[name]?.trim())
const unreadable = (v: TeamValues): string | null => {
  try {
    teamSafesFromEnv(v)
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

/** The three as the operator's process gets them: the unit's own environment, then the first line of each in its env file (apps/mamoru-operator/src/main.ts). */
export function teamValues(environment: string, envFile: string): TeamValues {
  const out: TeamValues = {}
  const unit = unitEnvironment(environment)
  for (const name of TEAM_VARIABLES) {
    const line = new RegExp(`^\\s*(?:export\\s+)?${name}=(.*)$`, 'm').exec(envFile)?.[1]
    const value = unit[name] ?? line?.replace(/^["']|["']$/g, '')
    if (value !== undefined) out[name] = value
  }
  return out
}

/**
 * Why no operator may be restarted now, or null. The operator does not start with a value it cannot read (without it, it would forget the
 * Safe that one key controls), so that is found out while the running one still runs: for both, since a value is set in both at once.
 */
export function operatorsRefused(operators: readonly OperatorTeam[]): string | null {
  for (const o of operators) {
    const why = 'problem' in o ? o.problem : unreadable(o.values)
    if (why) return `${o.unit} would not start with its team's Safes: ${why}`
  }
  return null
}

/** Why this build of the app cannot go out, or null. `worker`: the names of what the Worker has set, or null when they could not be read. */
export function appRefused(o: { build: TeamValues; worker: readonly string[] | null; operators: readonly OperatorTeam[] }): string | null {
  const bad = unreadable(o.build)
  if (bad) return `this build's team Safes cannot be read: ${bad}`
  if (!o.worker) return "the names of the Worker's secrets could not be read, so nobody knows whether it has a Safe of the team"
  const refused = operatorsRefused(o.operators)
  if (refused) return refused
  const missing = (who: string, name: string) => `${who} has ${name} and this build has no value for it: the browser would not know the team's Safe. Set it in the shell that deploys, as the operators have it`
  const built = has(o.build)
  for (const name of TEAM_VARIABLES) if (o.worker.includes(name) && !built.includes(name)) return missing('the Worker', name)
  for (const op of o.operators) {
    if ('problem' in op) continue
    for (const name of has(op.values)) if (!built.includes(name)) return missing(op.unit, name)
    if (has(op.values).length && teamSafesForBuild(op.values) !== teamSafesForBuild(o.build)) return `${op.unit} has other Safes of the team than this build`
  }
  return null
}

const show = (unit: string, p: string): string => {
  const r = Bun.spawnSync(['systemctl', '--user', 'show', unit, '-p', p, '--value'], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`systemctl show ${unit} -p ${p} failed: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().trim()
}
const textOf = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** Both operators as they would start now on this machine; one that is not installed here is left out. */
export function operatorsHere(read: { show: (unit: string, p: string) => string; text: (path: string) => string | null; home: string } = { show, text: textOf, home: process.env.HOME! }): OperatorTeam[] {
  return OPERATOR_UNITS.flatMap((unit): OperatorTeam[] => {
    try {
      const [workingDirectory, environment] = [read.show(unit, 'WorkingDirectory'), read.show(unit, 'Environment')]
      if (!workingDirectory) return []
      const t = unitTarget(unit, { workingDirectory, environment, envFileText: read.text, realpath: (p) => p }, {}, `${read.home}/.config/mamoru-operator/env`)
      return [typeof t === 'string' ? { unit, problem: t } : { unit, values: teamValues(environment, read.text(t.envFile) ?? '') }]
    } catch (e) {
      return [{ unit, problem: e instanceof Error ? e.message : String(e) }]
    }
  })
}

/** The names in the answer of `wrangler secret list`, and those among the vars of the config; null when it is not one. */
export function namesOf(answer: string, config: string): string[] | null {
  try {
    const list = JSON.parse(answer.slice(answer.indexOf('['))) as unknown
    if (!Array.isArray(list) || !list.every((x) => typeof (x as { name?: unknown } | null)?.name === 'string')) return null
    return [...list.map((x) => (x as { name: string }).name), ...TEAM_VARIABLES.filter((name) => new RegExp(`"${name}"\\s*:`).test(config))]
  } catch {
    return null
  }
}

/** Asked by both deploys of the app before they build. Reads the names of the Worker's secrets, never a value. */
export async function appTeamProblem(appDir: string, env: WranglerEnv): Promise<string | null> {
  const answer = await $`bunx wrangler secret list --format json --env ${env}`.cwd(appDir).env(childEnv()).quiet().nothrow()
  const worker = answer.exitCode === 0 ? namesOf(answer.stdout.toString(), textOf(`${appDir}/wrangler.jsonc`) ?? '') : null
  return appRefused({ build: Object.fromEntries(TEAM_VARIABLES.flatMap((n) => (process.env[n] === undefined ? [] : [[n, process.env[n]!]]))), worker, operators: operatorsHere() })
}
