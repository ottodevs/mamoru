// otto/mamoru#615: no deploy leaves the browser, the Worker or an operator without the team's Safe that the others have.
import { describe, expect, test } from 'bun:test'
import { appRefused, builtRefused, configOf, namesOf, operatorsHere, operatorsRefused, teamValues, type OperatorTeam, type TeamValues } from './team-safe.ts'
import { teamSafesForBuild } from '../../../packages/account/team-safe/index.ts'

// anvil's public test accounts.
const [a, b, c] = ['0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'] as const
const EVERYBODY = `${a},${b},7`
const BETA = `${c},9`
const both: TeamValues = { MAMORU_TEAM_SAFE: EVERYBODY, MAMORU_TEAM_SAFE_BETA: BETA }
const operators = (v: TeamValues, w = v): OperatorTeam[] => [{ unit: 'mamoru-operator', values: v }, { unit: 'mamoru-operator-monad', values: w }]

/** No reason holds what a value holds: a signer's address, or a piece of one. */
const quotesNothing = (why: string | null, ...values: string[]) => {
  for (const v of values) for (const piece of v.split(/[,;/\s]+/)) if (piece.length > 3) expect((why ?? '').toLowerCase()).not.toContain(piece.toLowerCase())
  return why
}

describe('the app: a build goes out with what the Worker and the operators have, and with nothing else', () => {
  test('nobody has one: it goes out, whatever the units of this machine say; everybody has the same: it goes out', () => {
    for (const ops of [operators({}), [], [{ unit: 'mamoru-operator', problem: 'no bus' }], operators({ MAMORU_TEAM_SAFE: '' }, { MAMORU_TEAM_SAFE_FORMER: ' ' })]) expect(appRefused({ build: { MAMORU_TEAM_SAFE_BETA: ' ' }, worker: ['SESSION_SECRET'], operators: ops })).toBeNull()
    expect(appRefused({ build: both, worker: Object.keys(both), operators: operators(both) })).toBeNull()
    // Blank anywhere is not set, and the same two owners in the other order are the same Safe.
    expect(appRefused({ build: { ...both, MAMORU_TEAM_SAFE_FORMER: '' }, worker: Object.keys(both), operators: operators({ ...both, MAMORU_TEAM_SAFE: `${b}, ${a}, 7` }, { ...both, MAMORU_TEAM_SAFE_FORMER: ' ' }) })).toBeNull()
  })
  test('one of the others has one that the build has not, or the build one that they have not: stopped, and said who and which', () => {
    // Blank in the build is none, as it is for the ones that read it.
    for (const build of [{ MAMORU_TEAM_SAFE: EVERYBODY }, { MAMORU_TEAM_SAFE: EVERYBODY, MAMORU_TEAM_SAFE_BETA: ' ' }] as TeamValues[]) {
      expect(appRefused({ build, worker: Object.keys(both), operators: operators(build) })).toContain('the Worker has MAMORU_TEAM_SAFE_BETA and this build has no value for it')
      expect(appRefused({ build, worker: ['MAMORU_TEAM_SAFE'], operators: operators(both) })).toBe('mamoru-operator has other Safes of the team than this build')
    }
    expect(appRefused({ build: {}, worker: ['MAMORU_TEAM_SAFE_FORMER'], operators: operators({}) })).toContain('MAMORU_TEAM_SAFE_FORMER')
    expect(appRefused({ build: {}, worker: [], operators: operators(both) })).toBe('mamoru-operator has other Safes of the team than this build')
    expect(appRefused({ build: both, worker: ['MAMORU_TEAM_SAFE'], operators: operators(both) })).toBe('this build has MAMORU_TEAM_SAFE_BETA and the Worker does not: set the secret first')
    expect(appRefused({ build: both, worker: Object.keys(both), operators: operators({}) })).toBe('mamoru-operator has other Safes of the team than this build')
    expect(appRefused({ build: both, worker: Object.keys(both), operators: operators(both, {}) })).toBe('mamoru-operator and mamoru-operator-monad have different Safes of the team')
  })
  test('another Safe than an operator has, a value that cannot be read, or one of them that does not answer: stopped', () => {
    const asks = (build: TeamValues, ops: OperatorTeam[], worker: string[] | null = Object.keys(build)) => quotesNothing(appRefused({ build, worker, operators: ops }), ...[build, ...ops.map((o) => ('values' in o ? o.values : {}))].flatMap((v) => Object.values(v)))
    expect(asks({ ...both, MAMORU_TEAM_SAFE_BETA: `${c},10` }, operators(both))).toBe('mamoru-operator has other Safes of the team than this build')
    // The same address made by one signer, and what it must be now is another thing: grown to two in one place only.
    expect(asks({ ...both, MAMORU_TEAM_SAFE_BETA: `${c},9/${c},${a},2,1` }, operators(both))).toContain('has other Safes')
    expect(asks({ ...both, MAMORU_TEAM_SAFE_FORMER: `${c},11` }, operators(both))).toContain('has other Safes')
    expect(asks({ MAMORU_TEAM_SAFE: a }, [])).toBe("this build's team Safes: MAMORU_TEAM_SAFE cannot be read")
    expect(asks({ MAMORU_TEAM_SAFE: `${a},${a.slice(0, 30)},1`, MAMORU_TEAM_SAFE_BETA: 'nothing' }, [])).toBe("this build's team Safes: MAMORU_TEAM_SAFE and MAMORU_TEAM_SAFE_BETA cannot be read")
    expect(asks({ ...both, MAMORU_TEAM_SAFE_FORMER: BETA }, [])).toBe("this build's team Safes: two of MAMORU_TEAM_SAFE, MAMORU_TEAM_SAFE_BETA, MAMORU_TEAM_SAFE_FORMER name one Safe")
    expect(asks(both, operators(both), null)).toContain('could not be read')
    expect(asks(both, [operators(both)[0]!, { unit: 'mamoru-operator-monad', problem: 'env file not readable' }]) ?? 'it goes out').toContain('env file not readable')
    // Not known is not the same as none.
    expect(asks({}, [operators({})[0]!, { unit: 'mamoru-operator-monad', problem: 'env file not readable' }], ['MAMORU_TEAM_SAFE'])).toContain('env file not readable')
    expect(asks(both, operators(both).slice(0, 1))).toBe('mamoru-operator-monad is not on this machine, so nobody knows which Safes of the team it has')
  })
  test('what was built carries exactly those Safes, whatever the shell had when it was asked', () => {
    const code = (v: TeamValues) => ['const a=1', `x("${teamSafesForBuild(v)}"),y("0x${'5a'.repeat(20)}")`]
    for (const v of [{}, both, { MAMORU_TEAM_SAFE_BETA: BETA }]) expect(builtRefused(code(v), v)).toBeNull()
    expect(builtRefused(code({}), both)).toBe('the build carries no Safe of the team, and there are some in the shell that deploys')
    for (const [built, shell] of [[both, {}], [{ MAMORU_TEAM_SAFE_BETA: BETA }, both], [both, { MAMORU_TEAM_SAFE_BETA: BETA }]] as TeamValues[][]) expect(builtRefused(code(built!), shell!)).toBe('the build carries other Safes of the team than the shell that deploys')
    expect(builtRefused([...code(both), ...code({ MAMORU_TEAM_SAFE_BETA: BETA })], both)).toContain('other Safes')
    // Any other text with an address and a number after it is not one, and hides none.
    const at = teamSafesForBuild({ MAMORU_TEAM_SAFE_BETA: BETA }).split(':')[0]!
    const noise = [`"${at}:1000000"`, `"${at}:12"`, `"8453:${at}:1"`, `"${at}:1,143"`, `x=${at}:1`, `"0x${at.slice(2)}00:1"`]
    for (const v of [{}, both]) expect(builtRefused([...code(v), ...noise], v)).toBeNull()
    for (const q of ['"', "'", '`']) expect(builtRefused([`a=${q}${teamSafesForBuild(both)}${q}`, ...noise], {})).toContain('other Safes')
  })
})

describe('the operators: both values are read before the running one is stopped', () => {
  test('one that cannot be read stops it, in whichever of the two it is, and so do two that differ; with none set nothing does, but for one that cannot be asked', () => {
    expect(operatorsRefused(operators(both))).toBeNull()
    for (const none of [operators({}), operators({ MAMORU_TEAM_SAFE: '' }, { MAMORU_TEAM_SAFE_BETA: ' ' }), []]) expect(operatorsRefused(none)).toBeNull()
    // Not known is not none, whatever the other one has: both, one alone, and one beside another that has none.
    const mute = (unit: string) => ({ unit, problem: 'env file not readable' })
    for (const ops of [[mute('mamoru-operator'), mute('mamoru-operator-monad')], [mute('mamoru-operator-monad')], [operators({})[0]!, mute('mamoru-operator-monad')], [operators(both)[0]!, mute('mamoru-operator-monad')]]) expect(operatorsRefused(ops)).toMatch(/^nobody knows which Safes of the team mamoru-operator(-monad)? would start with: env file not readable$/)
    for (const bad of [a, `${a},${b}`, `${EVERYBODY};${BETA}`, `${BETA}`, `${EVERYBODY}/${a},1,1`]) {
      expect(quotesNothing(operatorsRefused(operators({ MAMORU_TEAM_SAFE: bad }, {})), bad)).toBe("mamoru-operator would not start with its team's Safes: MAMORU_TEAM_SAFE cannot be read")
      expect(quotesNothing(operatorsRefused(operators({}, { MAMORU_TEAM_SAFE: bad })), bad)).toMatch(/^mamoru-operator-monad would not start/)
    }
    expect(operatorsRefused(operators(both, { MAMORU_TEAM_SAFE: EVERYBODY }))).toBe('mamoru-operator and mamoru-operator-monad have different Safes of the team')
    expect(operatorsRefused([{ unit: 'mamoru-operator', problem: 'no answer' }, { unit: 'mamoru-operator-monad', values: both }])).toContain('no answer')
  })

  test('they are read as the operator reads them: its unit first, then the first line of its env file, unquoted', () => {
    expect(teamValues('', `X=1\n export MAMORU_TEAM_SAFE="${EVERYBODY}"\nMAMORU_TEAM_SAFE=later\nMAMORU_TEAM_SAFE_FORMER=\n`)).toEqual({ MAMORU_TEAM_SAFE: EVERYBODY, MAMORU_TEAM_SAFE_FORMER: '' })
    expect(teamValues(`MAMORU_TEAM_SAFE=${BETA}`, `MAMORU_TEAM_SAFE=${EVERYBODY}`)).toEqual({ MAMORU_TEAM_SAFE: BETA })
    expect(teamValues('', '#MAMORU_TEAM_SAFE=x\nOTHER_MAMORU_TEAM_SAFE=x')).toEqual({})
  })

  test('each from its own unit; one that is not on this machine is left out, one that cannot be asked is a problem', () => {
    const files: Record<string, string> = { '/h/.config/mamoru-operator/env': `MAMORU_TEAM_SAFE=${EVERYBODY}`, '/m/env': `MAMORU_TEAM_SAFE_BETA=${BETA}` }
    const units: Record<string, Record<string, string>> = { 'mamoru-operator': { WorkingDirectory: '/op', Environment: '' }, 'mamoru-operator-monad': { WorkingDirectory: '/mon', Environment: 'MAMORU_OPERATOR_ENV=/m/env' } }
    const here = (u = units) => operatorsHere({ show: (unit, p) => u[unit]?.[p] ?? '', text: (p) => files[p] ?? null, home: '/h' })
    expect(here()).toEqual([{ unit: 'mamoru-operator', values: { MAMORU_TEAM_SAFE: EVERYBODY } }, { unit: 'mamoru-operator-monad', values: { MAMORU_TEAM_SAFE_BETA: BETA } }])
    expect(here({ 'mamoru-operator': units['mamoru-operator']! })).toHaveLength(1)
    expect(here({ ...units, 'mamoru-operator-monad': { WorkingDirectory: '/mon', Environment: 'MAMORU_OPERATOR_ENV=/gone' } })[1]).toEqual({ unit: 'mamoru-operator-monad', problem: expect.stringContaining('/gone not readable') })
    const down = operatorsHere({ show: () => { throw new Error('no bus') }, text: () => null, home: '/h' })
    expect(down).toEqual([{ unit: 'mamoru-operator', problem: 'no bus' }, { unit: 'mamoru-operator-monad', problem: 'no bus' }])
  })
})

test('what the Worker has: the names of its secrets, and of the vars of the environment that is deployed and of no other; an answer or a config that cannot be read is none', () => {
  const secrets = '[{"name":"SESSION_SECRET","type":"secret_text"},{"name":"MAMORU_TEAM_SAFE","type":"secret_text"}]'
  const config = `{
    // "MAMORU_TEAM_SAFE_FORMER": "in a comment",
    "vars": { "MODE": "production", "MAMORU_TEAM_SAFE_FORMER": "x", },
    "env": { "beta": { "vars": { "MAMORU_TEAM_SAFE_BETA": "y" } } },
  }`
  expect(namesOf(secrets, config, '')).toEqual(['SESSION_SECRET', 'MAMORU_TEAM_SAFE', 'MODE', 'MAMORU_TEAM_SAFE_FORMER'])
  expect(namesOf(secrets, config, 'beta')).toEqual(['SESSION_SECRET', 'MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA'])
  expect(namesOf('[]', '{ "env": { "beta": {} } }', 'beta')).toEqual([])
  for (const answer of ['', 'error', '{}', '[1]', '[null]', '[{"name":1}]']) expect(namesOf(answer, '{}', '')).toBeNull()
  // No such environment in it, or not a config.
  for (const bad of ['', '{', 'null', '{ "env": {} }', '{}']) expect(namesOf('[]', bad, 'beta')).toBeNull()
})

test('both deploys ask from the root of the repository, each for its own environment and for the commit that goes out', async () => {
  for (const [script, env] of [['deploy-beta', 'beta'], ['deploy-prod', '']]) {
    const text = await Bun.file(new URL(`../${script}.ts`, import.meta.url)).text()
    expect(text).toContain("const root = new URL('../../', import.meta.url).pathname\n")
    expect([script, text.match(/appTeamProblem\(.*?\)/g)]).toEqual([script, [`appTeamProblem(root, '${env}', sha)`]])
  }
})

test('the config is that of the commit that goes out, from the root of the repository; one that git does not give is said as that, not as the Worker\'s names', async () => {
  const root = new URL('../../../', import.meta.url).pathname
  const of = await configOf(root, 'HEAD')
  expect('config' in of ? of.config : of.problem).toContain('"env"')
  const none = await configOf(root, '0'.repeat(40))
  expect('problem' in none ? none.problem : 'no problem').toMatch(/^git does not give the Worker's config of 0000000: fatal/)
})
