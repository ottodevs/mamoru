// otto/mamoru#615: no deploy leaves the browser, the Worker or an operator without the team's Safe that the others have.
import { describe, expect, test } from 'bun:test'
import { appRefused, namesOf, operatorsHere, operatorsRefused, teamValues, type OperatorTeam, type TeamValues } from './team-safe.ts'

// anvil's public test accounts.
const [a, b, c] = ['0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC'] as const
const EVERYBODY = `${a},${b},7`
const BETA = `${c},9`
const both: TeamValues = { MAMORU_TEAM_SAFE: EVERYBODY, MAMORU_TEAM_SAFE_BETA: BETA }
const operators = (v: TeamValues, w = v): OperatorTeam[] => [{ unit: 'mamoru-operator', values: v }, { unit: 'mamoru-operator-monad', values: w }]

describe('the app: a build without a value that somebody has does not go out', () => {
  test('nobody has one, or everybody has the same: it goes out', () => {
    expect(appRefused({ build: {}, worker: ['SESSION_SECRET'], operators: operators({}) })).toBeNull()
    expect(appRefused({ build: both, worker: Object.keys(both), operators: operators(both) })).toBeNull()
    // Set in the build before the others: nothing is offered yet.
    expect(appRefused({ build: both, worker: [], operators: operators({}) })).toBeNull()
    expect(appRefused({ build: both, worker: [], operators: [] })).toBeNull()
    // Blank anywhere is not set.
    expect(appRefused({ build: { ...both, MAMORU_TEAM_SAFE_FORMER: '' }, worker: [], operators: operators({ MAMORU_TEAM_SAFE: '' }, { ...both, MAMORU_TEAM_SAFE_FORMER: ' ' }) })).toBeNull()
  })
  test('the Worker or one of the operators has it: stopped, and said who and which', () => {
    // Blank in the build is none, as it is for the ones that read it.
    for (const build of [{}, { MAMORU_TEAM_SAFE: EVERYBODY }, { MAMORU_TEAM_SAFE: EVERYBODY, MAMORU_TEAM_SAFE_BETA: ' ' }]) {
      expect(appRefused({ build, worker: ['MAMORU_TEAM_SAFE_BETA'], operators: operators({}) })).toContain('the Worker has MAMORU_TEAM_SAFE_BETA and this build has no value for it')
      expect(appRefused({ build, worker: [], operators: operators({}, both) })).toMatch(/^mamoru-operator-monad has MAMORU_TEAM_SAFE(_BETA)? and this build/)
    }
    expect(appRefused({ build: {}, worker: ['MAMORU_TEAM_SAFE_FORMER'], operators: [] })).toContain('MAMORU_TEAM_SAFE_FORMER')
  })
  test('another Safe than an operator has, a value that cannot be read, or a Worker that did not answer: stopped', () => {
    const other = { ...both, MAMORU_TEAM_SAFE_BETA: `${c},10` }
    expect(appRefused({ build: other, worker: [], operators: operators({}, both) })).toBe('mamoru-operator-monad has other Safes of the team than this build')
    // One that moved to the former ones in one place only.
    expect(appRefused({ build: { ...both, MAMORU_TEAM_SAFE_FORMER: `${c},11` }, worker: [], operators: operators(both) })).toContain('has other Safes')
    expect(appRefused({ build: { MAMORU_TEAM_SAFE: a }, worker: [], operators: [] })).toContain("this build's team Safes cannot be read: MAMORU_TEAM_SAFE")
    expect(appRefused({ build: both, worker: null, operators: operators(both) })).toContain('could not be read')
    expect(appRefused({ build: {}, worker: [], operators: [{ unit: 'mamoru-operator', problem: 'env file not readable' }] })).toContain('env file not readable')
  })
})

describe('the operators: both values are read before the running one is stopped', () => {
  test('one that cannot be read stops it, in whichever of the two it is', () => {
    expect(operatorsRefused(operators(both))).toBeNull()
    expect(operatorsRefused(operators({}))).toBeNull()
    expect(operatorsRefused(operators({ MAMORU_TEAM_SAFE: '' }, { MAMORU_TEAM_SAFE_BETA: ' ' }))).toBeNull()
    for (const bad of [a, `${a},${b}`, `${EVERYBODY};${BETA}`, `${BETA}`, `${EVERYBODY}/${a},1,1`]) {
      expect(operatorsRefused(operators({ MAMORU_TEAM_SAFE: bad }, {}))).toMatch(/^mamoru-operator would not start with its team's Safes: MAMORU_TEAM_SAFE/)
      expect(operatorsRefused(operators({}, { MAMORU_TEAM_SAFE: bad }))).toMatch(/^mamoru-operator-monad would not start/)
    }
    expect(operatorsRefused([{ unit: 'mamoru-operator', problem: 'no answer' }])).toContain('no answer')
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

test('what the Worker has: the names of its secrets and of the vars of its config; an answer that is not a list is none', () => {
  expect(namesOf('[{"name":"SESSION_SECRET","type":"secret_text"},{"name":"MAMORU_TEAM_SAFE","type":"secret_text"}]', '{ "vars": { "MAMORU_TEAM_SAFE_BETA": "x" } }')).toEqual(['SESSION_SECRET', 'MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA'])
  expect(namesOf('[]', '// MAMORU_TEAM_SAFE is a secret')).toEqual([])
  for (const answer of ['', 'error', '{}', '[1]', '[null]', '[{"name":1}]']) expect(namesOf(answer, '')).toBeNull()
})
