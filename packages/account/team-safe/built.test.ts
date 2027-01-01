import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import { BUILT_TEAM_SAFES, builtTeamSafes, withBuiltTeam } from './built.ts'
import { grownTeamSafe, teamSafe, teamSafeConfig, teamSafesForBuild } from './index.ts'

// otto/mamoru#615: what the browser takes for the team's Safe is fixed in the build.

const [A, B] = [getAddress(`0x5a7e${'01'.repeat(18)}`), getAddress(`0x5a7e${'02'.repeat(18)}`)]

describe("the team's Safes of the build", () => {
  test('the same configuration as the servers, with the address of each one and how many created it, and no signer', () => {
    const [two, one, old] = [teamSafe([A, B]), teamSafe([A]), teamSafe([B], 3n)]
    const env = { MAMORU_TEAM_SAFE: teamSafeConfig(two), MAMORU_TEAM_SAFE_BETA: teamSafeConfig(one), MAMORU_TEAM_SAFE_FORMER: teamSafeConfig(old) }
    const of = (t: typeof two, keys: number) => ({ address: t.address.toLowerCase(), keys })
    expect(builtTeamSafes(teamSafesForBuild(env))).toEqual([of(two, 2), of(one, 1), of(old, 1)] as never)
    for (const who of [A, B]) expect(teamSafesForBuild(env)).not.toContain(who.slice(2).toLowerCase())
    // Grown, it is still the one that one signer created.
    expect(teamSafesForBuild({ MAMORU_TEAM_SAFE_BETA: teamSafeConfig(grownTeamSafe(one, B).safe) })).toBe(teamSafesForBuild({ MAMORU_TEAM_SAFE_BETA: teamSafeConfig(one) }))
    // A value that cannot be read stops the build.
    expect(() => teamSafesForBuild({ MAMORU_TEAM_SAFE: two.address })).toThrow('MAMORU_TEAM_SAFE is not')
  })

  test('none without the configuration, and nothing from a text that is not one', () => {
    expect([BUILT_TEAM_SAFES, teamSafesForBuild({}), builtTeamSafes('')]).toEqual([[], '', []])
    const at = `0x${'aa'.repeat(20)}`
    for (const text of [at, `${at}:0`, `${at}:3`, `${at}:2x`, `0x${'AA'.repeat(20)}:2`, `${at.slice(0, -2)}:2`, 'undefined']) expect([text, builtTeamSafes(text)]).toEqual([text, []])
  })

  test('a status names the team only with one of them, with the keys of the build, and is untouched without a team', () => {
    const [known, other] = [`0x${'Aa'.repeat(20)}`, `0x${'bb'.repeat(20)}`]
    const built = [{ address: known.toLowerCase(), keys: 1 as const }]
    const none = { offered: false, address: null, on: false, keys: null }
    const s = (address: string | null, on = false, keys: number | null = 1) => ({ state: 'deployed', guardians: [other], team: { offered: !on, address, on, keys } })
    for (const at of [known, known.toLowerCase()]) expect(withBuiltTeam(s(at, true, 2), built)).toEqual(s(at, true, 1))
    // Made by two, and one alone has it now: the servers say so, and one it is.
    const two = [{ address: known.toLowerCase(), keys: 2 as const }]
    for (const [said, keys] of [[1, 1], [2, 2], [null, 2], [3, 2]]) expect(withBuiltTeam(s(known, true, said), two)).toEqual(s(known, true, keys))
    expect(withBuiltTeam(s(other), built)).toEqual({ ...s(null), team: none })
    // None in the build: nobody is the team.
    expect(withBuiltTeam(s(known), [])).toEqual({ ...s(null), team: none })
    for (const x of [{ state: 'none' }, { state: 'deployed', team: none }]) expect(withBuiltTeam(x, [])).toBe(x)
  })

  test('one that is on and that the build does not know is a guardian nobody knows, said once', () => {
    const [found, other] = [`0x${'cc'.repeat(20)}`, `0x${'Bb'.repeat(20)}`]
    const s = { state: 'deployed', guardians: [found, other], team: { offered: false, address: other, on: true, keys: 2 } }
    for (const [had, then] of [[undefined, [other.toLowerCase()]], [[found], [found, other.toLowerCase()]], [[other, found], [found, other.toLowerCase()]]] as const) {
      expect(withBuiltTeam({ ...s, ...(had ? { foundGuardians: had } : {}) }, [])).toEqual({ ...s, foundGuardians: then, team: { offered: false, address: null, on: false, keys: null } } as never)
    }
  })
})
