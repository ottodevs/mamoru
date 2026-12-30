// otto/mamoru#615: the team's Safes are the same MAMORU_TEAM_SAFE* in four places: the app's Worker, its build (the browser takes no
// other address for the team's) and the two operators. While any of them has one, a deploy that would leave another without it, with
// another one, or with a value that cannot be read, is stopped before anything moves. While none has, what an operator's unit
// says stops no deploy of the app; an operator is not restarted while one of the two cannot be asked, for that is not the same as none. No
// value is ever printed: each names a signer, and a reason ends in a ticket.
import { readFileSync } from 'node:fs'
import { $ } from 'bun'
import { teamSafeIds, teamSafesForBuild, teamSafesFromEnv } from '../../../packages/account/team-safe/index.ts'
import { unitEnvironment, unitTarget } from './operator.ts'
import { childEnv, type WranglerEnv } from './wrangler.ts'

export const TEAM_VARIABLES = ['MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA', 'MAMORU_TEAM_SAFE_FORMER'] as const
export const OPERATOR_UNITS = ['mamoru-operator', 'mamoru-operator-monad'] as const
export type TeamValues = Partial<Record<(typeof TEAM_VARIABLES)[number], string>>
/** What one operator would start with. `problem`: why that is not known. Null: there is no such unit on this machine. */
export type OperatorTeam = { unit: string; values: TeamValues } | { unit: string; problem: string }

/** Those with something in them: an empty or blank one is not set, as for the operators, the Worker and the build. */
const has = (v: TeamValues) => TEAM_VARIABLES.filter((name) => v[name]?.trim())
const reads = (v: TeamValues): boolean => {
  try {
    teamSafesFromEnv(v)
    return true
  } catch {
    return false
  }
}
/** Which of them cannot be read, by name alone: what is wrong with one says what is in it. `bun packages/account/team-safe/for-build.ts` with the same values says it on the screen. */
const unreadable = (v: TeamValues): string | null => {
  if (reads(v)) return null
  const bad = has(v).filter((name) => !reads({ [name]: v[name] }))
  return bad.length ? `${bad.join(' and ')} cannot be read` : `two of ${has(v).join(', ')} name one Safe`
}
/** Which Safes they are, how each was created and what it must be now. */
const idsOf = (v: TeamValues): string => JSON.stringify(teamSafeIds(teamSafesFromEnv(v)))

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

const named = (operators: readonly OperatorTeam[]): boolean => operators.some((o) => 'values' in o && has(o.values).length > 0)

/**
 * Why no operator may be restarted now, or null. The operator does not start with a value it cannot read (without it, it would forget the
 * Safe that one key controls), so that is found out while the running one still runs: for both, since a value is set in both at once.
 */
export function operatorsRefused(operators: readonly OperatorTeam[], asked = named(operators)): string | null {
  for (const o of operators) if ('problem' in o) return `nobody knows which Safes of the team ${o.unit} would start with: ${o.problem}`
  if (!asked) return null
  for (const unit of OPERATOR_UNITS) if (!operators.some((o) => o.unit === unit)) return `${unit} is not on this machine, so nobody knows which Safes of the team it has`
  for (const o of operators) {
    const why = 'values' in o && unreadable(o.values)
    if (why) return `${o.unit} would not start with its team's Safes: ${why}`
  }
  const [one, ...others] = operators.flatMap((o) => ('values' in o ? [{ unit: o.unit, ids: idsOf(o.values) }] : []))
  const other = others.find((o) => o.ids !== one!.ids)
  return other ? `${one!.unit} and ${other.unit} have different Safes of the team` : null
}

/**
 * Why this build of the app cannot go out, or null. `worker`: the names of what the Worker has set, or null when they could not be read.
 * Its values nobody can read back: each operator compares them with its own at every pull of the settings.
 */
export function appRefused(o: { build: TeamValues; worker: readonly string[] | null; operators: readonly OperatorTeam[] }): string | null {
  const bad = unreadable(o.build)
  if (bad) return `this build's team Safes: ${bad}`
  if (!o.worker) return "the names of the Worker's secrets and vars could not be read, so nobody knows whether it has a Safe of the team"
  const [built, worker] = [has(o.build), TEAM_VARIABLES.filter((name) => o.worker!.includes(name))]
  if (!built.length && !worker.length && !named(o.operators)) return null
  const refused = operatorsRefused(o.operators, true)
  if (refused) return refused
  for (const name of TEAM_VARIABLES) {
    if (worker.includes(name) && !built.includes(name)) return `the Worker has ${name} and this build has no value for it: the browser would not know the team's Safe. Set it in the shell that deploys, as the operators have it`
    if (built.includes(name) && !worker.includes(name)) return `this build has ${name} and the Worker does not: set the secret first`
  }
  for (const op of o.operators) if ('values' in op && idsOf(op.values) !== idsOf(o.build)) return `${op.unit} has other Safes of the team than this build`
  return null
}

/**
 * Why what was built is not what these values say, or null: every list of the team's Safes that is written in its code, whole and in its
 * quotes, as vite puts it in. An address with something else after it is not one. `scripts`: its files.
 */
export function builtRefused(scripts: readonly string[], values: TeamValues): string | null {
  const want = teamSafesForBuild(values)
  const found = new Set(scripts.flatMap((text) => text.match(/(?<=["'`])0x[0-9a-f]{40}:[12](?: 0x[0-9a-f]{40}:[12])*(?=["'`])/g) ?? []))
  return found.size === (want ? 1 : 0) && (!want || found.has(want)) ? null : `the build carries ${found.size ? 'other Safes of the team than' : 'no Safe of the team, and there are some in'} the shell that deploys`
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

/**
 * The names in the answer of `wrangler secret list`, and those among the vars that this commit's config gives the environment that is
 * deployed (wrangler does not hand the top ones down to it); null when one of the two cannot be read.
 */
export function namesOf(answer: string, config: string, env: WranglerEnv): string[] | null {
  try {
    const list = JSON.parse(answer.slice(answer.indexOf('['))) as unknown
    if (!Array.isArray(list) || !list.every((x) => typeof (x as { name?: unknown } | null)?.name === 'string')) return null
    const all = Bun.JSONC.parse(config) as { vars?: object; env?: Record<string, { vars?: object } | undefined> }
    const one = env ? all.env?.[env] : all
    return one ? [...list.map((x) => (x as { name: string }).name), ...Object.keys(one.vars ?? {})] : null
  } catch {
    return null
  }
}

export const teamOf = (env: Record<string, string | undefined>): TeamValues => Object.fromEntries(TEAM_VARIABLES.flatMap((n) => (env[n] === undefined ? [] : [[n, env[n]!]])))

/** The Worker's config in that commit, or why git does not give it. */
export async function configOf(root: string, sha: string): Promise<{ config: string } | { problem: string }> {
  const r = await $`git show ${`${sha}:apps/mamoru-app/wrangler.jsonc`}`.cwd(root).quiet().nothrow()
  return r.exitCode === 0 ? { config: r.stdout.toString() } : { problem: `git does not give the Worker's config of ${sha.slice(0, 7)}: ${r.stderr.toString().trim().split('\n')[0]}` }
}

/** Asked by both deploys of the app before they build. Reads the names of the Worker's secrets, never a value. `sha`: the commit that goes out. */
export async function appTeamProblem(root: string, env: WranglerEnv, sha: string): Promise<string | null> {
  const of = await configOf(root, sha)
  if ('problem' in of) return of.problem
  const answer = await $`bunx wrangler secret list --format json --env ${env}`.cwd(`${root}/apps/mamoru-app`).env(childEnv()).quiet().nothrow()
  const worker = answer.exitCode === 0 ? namesOf(answer.stdout.toString(), of.config, env) : null
  return appRefused({ build: teamOf(process.env), worker, operators: operatorsHere() })
}
