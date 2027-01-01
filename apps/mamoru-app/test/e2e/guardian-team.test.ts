import { afterEach, describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { guardianChangeTx, RECOVERY_MODULE } from '@mamoru/account/guardian'
import { alongWith, approveGuardianSetup, checkPrepared, guardianStatus, prepareTeamGuardian, type GuardianToSign } from '../../src/web/lib/guardian.ts'
import { httpClient } from '../../src/web/api/client.ts'
import { notOurs, ownCall } from '../own-call.ts'

// otto/mamoru#615: the team's Safe as a guardian, in the browser: only the address the owner was shown, while it is offered, and an
// approval that adds that one (and the file, when both were asked for) and nobody else.
const SAFE = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const FILE = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
const TEAM = getAddress(`0x${'7e'.repeat(20)}`)
const OTHER = getAddress(`0x5a7e${'0e'.repeat(18)}`)
const NO = 'could not confirm'
/** The build knows this one. */
const BUILT = [{ address: TEAM.toLowerCase(), keys: 2 as const }]

const setup = (add: Address[]): GuardianToSign => {
  const tx = guardianChangeTx(SAFE, { module: RECOVERY_MODULE, enable: true, add }, 2n)
  return { prepareId: 'p', action: 'setup', safe: SAFE, chainId: 8453, safeTxHash: safeTxHashOf(SAFE, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: '2' }, guardian: add[0]!, guardians: add, enables: true, module: RECOVERY_MODULE, waitSeconds: 604_800, expiresAt: 'x' }
}
const offers = (address: string | null = TEAM.toLowerCase(), offered = true) => ({ state: 'deployed', chainId: 8453, safe: SAFE.toLowerCase(), guardians: [], team: { offered, address, on: false } })

const real = globalThis.fetch
afterEach(() => void (globalThis.fetch = real))
/** The Worker: the account's status, and what it prepares. */
function answering(status: unknown, prepared: GuardianToSign | null = null) {
  const asked: [string, unknown][] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!ownCall(url)) return notOurs(url)
    asked.push([`${init?.method} ${String(url).split('/guardian')[1]}`, init?.body ? JSON.parse(String(init.body)) : null])
    return Response.json((init?.method ?? 'GET') === 'GET' ? status : prepared)
  }) as typeof fetch
  return asked
}

describe("the team's Safe in the browser (#615)", () => {
  test('asked for by name, with the address the owner was shown', async () => {
    const asked = answering(offers(), setup([TEAM]))
    const ready = await prepareTeamGuardian('k', SAFE, TEAM.toLowerCase(), BUILT)
    expect(ready).toMatchObject({ guardian: TEAM, asked: [TEAM], adds: [{ address: TEAM, asked: true }], module: RECOVERY_MODULE, waitSeconds: 604_800 })
    expect(asked).toEqual([['GET ', null], ['POST /prepare', { team: true }]])
  })

  test('not offered now, another one than was shown, or the account not read: nothing is prepared', async () => {
    for (const status of [offers(undefined, false), offers(OTHER.toLowerCase()), offers(null), { ...offers(), safe: OTHER.toLowerCase() }, { ...offers(), chainId: 143 }, { ...offers(), moduleEnabled: true, guardians: [OTHER.toLowerCase()], foundGuardians: [OTHER.toLowerCase()] }, { state: 'deployed', chainId: 8453, safe: SAFE.toLowerCase(), guardians: [] }, { state: 'not-read' }, { state: 'not-deployed' }]) {
      const asked = answering(status, setup([TEAM]))
      await expect(prepareTeamGuardian('k', SAFE, TEAM, BUILT)).rejects.toThrow('cannot be added')
      expect(asked).toEqual([['GET ', null]])
    }
  })

  test('what a set-up takes along is what the account has on screen, all of it and nobody else', () => {
    const adds = [{ address: FILE, asked: false }, { address: TEAM, asked: true }]
    const move = { adds, module: RECOVERY_MODULE, waitSeconds: 604_800, from: OTHER }
    expect(alongWith(move, [FILE.toLowerCase()])).toBe(move)
    for (const on of [[], [OTHER], [FILE, OTHER]]) expect(() => alongWith(move, on)).toThrow(NO)
    // One that moves nothing leaves the others where they are.
    const beside = { adds: [adds[1]!], module: RECOVERY_MODULE, waitSeconds: 604_800 }
    expect(alongWith(beside, [FILE])).toBe(beside)
    expect(() => alongWith({ ...beside, adds }, [])).toThrow(NO)
  })

  test('one that this build does not know is not the team, whatever the Worker says: not asked for, and not said to be on', async () => {
    // As the app is now: no Safe of the team is in the build.
    for (const built of [undefined, [], [{ address: OTHER.toLowerCase(), keys: 2 as const }]]) {
      const asked = answering(offers(), setup([TEAM]))
      await expect(prepareTeamGuardian('k', SAFE, TEAM, built)).rejects.toThrow('cannot be added')
      expect(asked).toEqual([['GET ', null]])
    }
    const team = { offered: false, address: null, on: false, keys: null }
    // On, and unknown here: a guardian nobody knows, as any other that Mamoru did not add.
    for (const [status, more] of [[offers(), {}], [{ ...offers(), team: { offered: false, address: TEAM.toLowerCase(), on: true } }, { foundGuardians: [TEAM.toLowerCase()] }]] as const) {
      answering(status)
      expect([await guardianStatus('k'), await httpClient.guardianStatus('k')]).toEqual([{ ...status, team, ...more }, { ...status, team, ...more }] as never)
    }
  })

  test('an approval that adds another address, one more, or leaves one out is refused, before it is shown and again before the passkey', async () => {
    for (const add of [[OTHER], [TEAM, OTHER], [FILE, TEAM]]) {
      answering(offers(), setup(add))
      await expect(prepareTeamGuardian('k', SAFE, TEAM, BUILT)).rejects.toThrow(NO)
    }
    const both = [FILE, TEAM]
    expect(checkPrepared(setup(both), SAFE, both).adds).toEqual([{ address: FILE, asked: true }, { address: TEAM, asked: true }])
    for (const add of [[FILE], [TEAM], [FILE, TEAM, OTHER]]) expect(() => checkPrepared(setup(add), SAFE, both)).toThrow(NO)
    expect(() => checkPrepared(setup([FILE]), SAFE, [])).toThrow(NO)
    const asked = answering(offers())
    // The last tap checks everything that was asked for, and not the first of them alone.
    await expect(approveGuardianSetup('k', SAFE, { guardian: FILE, asked: both, prepared: setup([FILE]) }, undefined)).rejects.toThrow(NO)
    await expect(approveGuardianSetup('k', SAFE, { guardian: FILE, prepared: setup(both) }, undefined)).rejects.toThrow(NO)
    expect(asked).toEqual([])
  })
})
