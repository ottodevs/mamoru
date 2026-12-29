import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, getAddress, keccak256 } from 'viem'
import { address, baseRegistry, entry, ethereumRegistry, monadRegistry, safeAbi, safeProxyFactoryAbi } from '@mamoru/registry'
import { COMPAT_HANDLER_141, COMPAT_HANDLER_141_CODEHASH, readTeamSafe, SAFE_PROXY_141_CODEHASH, SAFE_PROXY_141_CREATION_CODE, teamSafe, teamSafeAt, teamSafeConfig, teamSafesFromEnv } from './index.ts'
import { COMPAT_HANDLER_141_CODE, SAFE_L2_141_CODE, SAFE_PROXY_141_CODE } from '../../scenarios/team-safe/code.ts'

// otto/mamoru#615: the address of the team's Safe and what may be offered as it. The checks against a chain, one by one, are in
// apps/mamoru-operator/test/guardian-team.test.ts; against a real Safe, in guardian-team-fork.test.ts.

const A = '0x5A7E000000000000000000000000000000000001'
const B = '0x5a7E000000000000000000000000000000000002'

describe("the team's Safe", () => {
  test('its address is the one the canonical factory answers on the three networks, whoever is named first', () => {
    // Asked with eth_call to `createProxyWithNonce` on Base, Ethereum and Monad on 29 Dec 2026 (bun run team:safe).
    const at = '0x4B57567E2Ab331eCa3D98739918BA1d2de033114'
    for (const registry of [baseRegistry, ethereumRegistry, monadRegistry]) expect([teamSafe([A, B], 0n, registry).address, teamSafe([B, A], 0n, registry).address]).toEqual([at, at])
    expect(teamSafe([A, B], 1n).address).not.toBe(at)
    expect(keccak256(SAFE_PROXY_141_CREATION_CODE)).toBe('0x1856e0ee08399d74e0ea0b03adca210aeade6f748969ac023cdcb4dd62dcaf5f')
  })

  test('its one transaction asks the factory for a Safe of the two, both needed, with nothing else in it', () => {
    const s = teamSafe([B, A], 7n)
    expect(s.create.to).toBe(address('SafeProxyFactory_141', baseRegistry))
    const create = decodeFunctionData({ abi: safeProxyFactoryAbi, data: s.create.data })
    const [singleton, initializer, salt] = create.args as readonly [string, `0x${string}`, bigint]
    expect([create.functionName, singleton, salt]).toEqual(['createProxyWithNonce', address('SafeL2_141', baseRegistry), 7n])
    const zero = '0x0000000000000000000000000000000000000000'
    expect(decodeFunctionData({ abi: safeAbi, data: initializer })).toEqual({ functionName: 'setup', args: [s.owners, 2n, zero, '0x', COMPAT_HANDLER_141, zero, 0n, zero] })
  })

  test('refused: one signer, three, the same one twice, a reserved or malformed address', () => {
    for (const signers of [[A], [A, B, A], [A, A.toLowerCase()], [A, '0x0000000000000000000000000000000000000001'], [A, '0x12']]) expect(() => teamSafe(signers)).toThrow()
  })

  test('each signer with its EIP-55 checksum: one written without it, or with one letter wrong, makes no Safe', () => {
    for (const bad of [A.toLowerCase(), A.replace('A', 'a'), A.replace('E', 'e')]) expect(() => teamSafe([bad, B])).toThrow('EIP-55')
  })

  test('configured by its two people and its salt: none is none, and a value that cannot be read is an error, not "none"', () => {
    for (const env of [{}, { MAMORU_TEAM_SAFE: ' ' }, { MAMORU_TEAM_SAFE: '', MAMORU_TEAM_SAFE_FORMER: '' }]) expect(teamSafesFromEnv(env)).toBeNull()
    const [now, old] = [teamSafe([A, B], 3n), teamSafe([A, B])]
    const read = teamSafesFromEnv({ MAMORU_TEAM_SAFE: `${B}, ${A}, 3`, MAMORU_TEAM_SAFE_FORMER: `${teamSafeConfig(old)};` })
    expect(read).toEqual({ current: now, former: [old] })
    expect(teamSafesFromEnv({ MAMORU_TEAM_SAFE: teamSafeConfig(now) })).toEqual({ current: now, former: [] })
    expect(teamSafesFromEnv({ MAMORU_TEAM_SAFE_FORMER: teamSafeConfig(old) })).toEqual({ current: null, former: [old] })
    for (const bad of [now.address, `${A},${B}`, `${A},${B},`, `${A},${B},0x1`, `${A},${B},1,2`, `${A},${A},0`, `${A.toLowerCase()},${B},0`, `${A},${B},0;${A},${B},1`, 'none']) expect(() => teamSafesFromEnv({ MAMORU_TEAM_SAFE: bad })).toThrow('MAMORU_TEAM_SAFE')
    expect(() => teamSafesFromEnv({ MAMORU_TEAM_SAFE: teamSafeConfig(now), MAMORU_TEAM_SAFE_FORMER: teamSafeConfig(now) })).toThrow('offered now')
    // Whichever of them an address is, in any case; and nobody else's.
    expect([teamSafeAt(read, now.address.toLowerCase()), teamSafeAt(read, old.address), teamSafeAt(read, A), teamSafeAt(null, now.address)]).toEqual([now, old, undefined, undefined])
  })

  test('the codes it accepts are the ones on the three networks', () => {
    expect([keccak256(SAFE_PROXY_141_CODE), keccak256(COMPAT_HANDLER_141_CODE)]).toEqual([SAFE_PROXY_141_CODEHASH, COMPAT_HANDLER_141_CODEHASH])
    for (const registry of [baseRegistry, ethereumRegistry, monadRegistry]) expect(entry('SafeL2_141', registry).codeHash).toBe(keccak256(SAFE_L2_141_CODE))
  })

  test('a chain that does not answer is unread, and an address with no code is nothing', async () => {
    const node = (getCode: () => Promise<`0x${string}` | undefined>) => ({ getCode, getStorageAt: async () => '0x' as const, readContract: async () => null })
    const s = teamSafe([A, B])
    expect(await readTeamSafe(node(() => Promise.reject(new Error('HTTP 503\nurl'))), s)).toEqual({ kind: 'unread', error: 'HTTP 503' })
    expect(await readTeamSafe(node(async () => undefined), s)).toEqual({ kind: 'none' })
  })
})
