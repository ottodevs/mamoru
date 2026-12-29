import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, keccak256, zeroAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, entry, ethereumRegistry, monadRegistry, safeAbi, safeProxyFactoryAbi } from '@mamoru/registry'
import { COMPAT_HANDLER_141, COMPAT_HANDLER_141_CODEHASH, grownTeamSafe, readTeamSafe, SAFE_PROXY_141_CODEHASH, SAFE_PROXY_141_CREATION_CODE, teamSafe, teamCounts, teamOf, teamPeople, teamSafeAt, teamSafeConfig, teamSafeFor, teamKeys, teamSafesFromEnv } from './index.ts'
import { COMPAT_HANDLER_141_CODE, SAFE_L2_141_CODE, SAFE_PROXY_141_CODE } from '../../scenarios/team-safe/code.ts'

// otto/mamoru#615: the address of the team's Safe and what may be offered as it. The checks against a chain, one by one, are in
// apps/mamoru-operator/test/guardian-team.test.ts; against a real Safe, in guardian-team-fork.test.ts.

const A: Address = '0x5A7E000000000000000000000000000000000001'
const B: Address = '0x5a7E000000000000000000000000000000000002'
const C = '0x5A7e000000000000000000000000000000000003'

describe("the team's Safe", () => {
  test('its address is the one the canonical factory answers on the three networks, for one owner and for two; it is kept as it grows', () => {
    // Asked with eth_call to `createProxyWithNonce` on Base, Ethereum and Monad on 29 Dec 2026 (bun run team:safe).
    const [one, two]: [Address, Address] = ['0xD08e3141c12d50027776335aE50df965449790bc', '0x4B57567E2Ab331eCa3D98739918BA1d2de033114']
    for (const registry of [baseRegistry, ethereumRegistry, monadRegistry]) {
      const alone = teamSafe([A], 0n, undefined, registry)
      const grown = grownTeamSafe(alone, B, registry).safe
      expect([alone.address, grown.address, ...[[A, B], [B, A]].map((x) => teamSafe(x, 0n, undefined, registry).address)]).toEqual([one, one, two, two])
      expect(teamSafe([A], 0n, { owners: [B, A], nonce: 1n }, registry)).toEqual(grown)
      expect([alone.owners, alone.threshold, alone.nonce, grown.owners, grown.threshold, grown.nonce, grown.created.owners]).toEqual([[A], 1n, 0n, [A, B], 2n, 1n, [A]])
    }
    // The second signer alone makes another one, and so does another salt.
    for (const other of [teamSafe([B]), teamSafe([A], 1n)]) expect(other.address).not.toBe(one)
    expect(keccak256(SAFE_PROXY_141_CREATION_CODE)).toBe('0x1856e0ee08399d74e0ea0b03adca210aeade6f748969ac023cdcb4dd62dcaf5f')
  })

  test('the transaction that creates it asks the factory for a Safe of its owners, all needed, with nothing else in it', () => {
    for (const who of [[A], [B, A]]) {
      const s = teamSafe(who, 7n)
      expect(s.create.to).toBe(address('SafeProxyFactory_141', baseRegistry))
      const create = decodeFunctionData({ abi: safeProxyFactoryAbi, data: s.create.data })
      const [singleton, initializer, salt] = create.args as readonly [string, `0x${string}`, bigint]
      expect([create.functionName, singleton, salt]).toEqual(['createProxyWithNonce', address('SafeL2_141', baseRegistry), 7n])
      expect(decodeFunctionData({ abi: safeAbi, data: initializer })).toEqual({ functionName: 'setup', args: [who.length === 1 ? [A] : [A, B], BigInt(who.length), zeroAddress, '0x', COMPAT_HANDLER_141, zeroAddress, 0n, zeroAddress] })
    }
    // Grown, it is still the one that was created so.
    expect(grownTeamSafe(teamSafe([A], 7n), B).safe.create).toEqual(teamSafe([A], 7n).create)
  })

  test('the one that adds the second signer is a plain call of the Safe to itself, approved by the first one as its sender, and nothing else', () => {
    const g = grownTeamSafe(teamSafe([A]), B)
    expect(decodeFunctionData({ abi: safeAbi, data: g.call.data })).toEqual({ functionName: 'addOwnerWithThreshold', args: [B, 2n] })
    expect([g.call.to, g.send.to, g.send.from]).toEqual([g.safe.address, g.safe.address, A])
    const by = `0x${A.slice(2).toLowerCase().padStart(64, '0')}${'0'.repeat(64)}01` as const
    expect(decodeFunctionData({ abi: safeAbi, data: g.send.data })).toEqual({ functionName: 'execTransaction', args: [g.safe.address, 0n, g.call.data, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, by] })
    for (const full of [g.safe, teamSafe([A, B])]) expect(() => grownTeamSafe(full, C)).toThrow('two signers already')
    expect(() => grownTeamSafe(teamSafe([A]), A)).toThrow('the same address')
  })

  test('refused: no signer, three, the same one twice, a reserved, malformed or unchecked address, others with nothing sent', () => {
    for (const who of [[], [A, B, C], [A, A]]) {
      expect(() => teamSafe(who)).toThrow()
      expect(() => teamSafe([A], 0n, { owners: who, nonce: 1n })).toThrow()
    }
    for (const bad of [zeroAddress, '0x0000000000000000000000000000000000000001', '0x12', A.toLowerCase(), A.replace('A', 'a'), A.replace('E', 'e')]) {
      expect(() => teamSafe([bad])).toThrow('a signer is')
      expect(() => teamSafe([A], 0n, { owners: [A, bad], nonce: 1n })).toThrow('a signer is')
    }
    for (const owners of [[A, B], [B]]) expect(() => teamSafe([A], 0n, { owners, nonce: 0n })).toThrow('has sent no transaction')
    // A signer can be changed for another by a transaction, or taken off.
    expect(teamSafe([A, B], 0n, { owners: [C, B], nonce: 1n })).toMatchObject({ address: teamSafe([A, B]).address, owners: [B, C], threshold: 2n })
    expect(teamSafe([A, B], 0n, { owners: [A], nonce: 1n })).toMatchObject({ address: teamSafe([A, B]).address, owners: [A], threshold: 1n })
  })

  test('configured by how each was created and, once it changed, what it must be now: none is none, and a value that cannot be read is an error, not "none"', () => {
    for (const env of [{}, { MAMORU_TEAM_SAFE: undefined, MAMORU_TEAM_SAFE_BETA: undefined, MAMORU_TEAM_SAFE_FORMER: undefined }]) expect(teamSafesFromEnv(env)).toBeNull()
    // Set to nothing, or to something that is no text, beside a good one or alone: a mistake, said with its name.
    for (const name of ['MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA', 'MAMORU_TEAM_SAFE_FORMER']) for (const empty of ['', ' ', '\n', null, 0, {}]) for (const beside of [{}, { MAMORU_TEAM_SAFE_BETA: `${A},0` }]) expect(() => teamSafesFromEnv({ ...beside, [name]: empty })).toThrow(`${name} is set to nothing`)
    const [now, old] = [teamSafe([A, B], 3n), teamSafe([A, B])]
    const beta = teamSafe([A], 3n)
    const grown = grownTeamSafe(beta, B).safe
    expect([now, beta, grown].map(teamSafeConfig)).toEqual([`${A},${B},3`, `${A},3`, `${A},3/${A},${B},2,1`])
    const read = teamSafesFromEnv({ MAMORU_TEAM_SAFE: ` ${B}, ${A}, 3 `, MAMORU_TEAM_SAFE_BETA: `${A},3 / ${B}, ${A}, 2, 1`, MAMORU_TEAM_SAFE_FORMER: `${teamSafeConfig(old)}; ${B},0 ` })
    expect(read).toEqual({ current: now, beta: grown, former: [old, teamSafe([B])] })
    expect(teamSafesFromEnv({ MAMORU_TEAM_SAFE_BETA: teamSafeConfig(beta) })).toEqual({ current: null, beta, former: [] })
    // As it was created, said in full.
    expect(teamSafesFromEnv({ MAMORU_TEAM_SAFE_BETA: `${A},3/${A},1,0` })?.beta).toEqual(beta)
    expect(teamSafesFromEnv({ MAMORU_TEAM_SAFE_FORMER: teamSafeConfig(grown) })).toEqual({ current: null, beta: null, former: [grown] })
    const wrong = [now.address, 'none', A, `${A},${B}`, `${A},${B},`, `${A},${B},0x1`, `${A},${B},1,2`, `${A},${B},03`, `${A},${B},0/`, `${A},${B},0/2,1`, `${A},${B},0/${A},${B},2`, `${A},${B},0/${A},${B},2,1,`, `${A},${B},0/${A},${B},2,1/${A},${B},2,1`]
    // Read, and not a Safe there can be: fewer needed than there are, more, a second one with nothing sent, two that become one.
    const impossible = [`${A},${A},0`, `${A.toLowerCase()},${B},0`, `${A},${B},${C},0`, `${A},0/${A},${B},1,1`, `${A},0/${A},2,1`, `${A},0/${A},0,0`, `${A},0/${A},${B},2,0`, `${A},0/${B},1,0`, `${A},0/${A},${B},${C},3,2`, `${A},${B},0/${A},1,0`]
    for (const name of ['MAMORU_TEAM_SAFE', 'MAMORU_TEAM_SAFE_BETA', 'MAMORU_TEAM_SAFE_FORMER']) for (const bad of [...wrong, ...impossible]) expect(() => teamSafesFromEnv({ [name]: bad })).toThrow(name)
    for (const [name, one] of [['MAMORU_TEAM_SAFE', `${A},${B},0`], ['MAMORU_TEAM_SAFE_BETA', `${A},0`]] as const) for (const many of [`${one};${one}`, `${one};`, `;${one}`]) expect(() => teamSafesFromEnv({ [name]: many })).toThrow(`${name} takes one Safe`)
    for (const hole of [`${A},0;`, `;${A},0`, `${A},0;;${B},0`, `${A},0; ;${B},0`]) expect(() => teamSafesFromEnv({ MAMORU_TEAM_SAFE_FORMER: hole })).toThrow('MAMORU_TEAM_SAFE_FORMER is not')
    // Never for everybody, before or after it grows; and the one of beta is not one created by two.
    for (const one of [beta, grown]) expect(() => teamSafesFromEnv({ MAMORU_TEAM_SAFE: teamSafeConfig(one) })).toThrow('only a Safe created with two owners')
    expect(() => teamSafesFromEnv({ MAMORU_TEAM_SAFE_BETA: teamSafeConfig(now) })).toThrow('MAMORU_TEAM_SAFE_BETA: it is the one created by one signer')
    // The one for everybody has sent nothing: any other state is one of before, also with two owners, and also with one.
    for (const later of [`${A},${B},3/${A},${B},2,0`, `${A},${B},3/${A},${B},2,1`, `${A},${B},3/${A},1,1`]) {
      expect(() => teamSafesFromEnv({ MAMORU_TEAM_SAFE: later })).toThrow('MAMORU_TEAM_SAFE: it is as it was created')
      expect(teamSafesFromEnv({ MAMORU_TEAM_SAFE_FORMER: later })?.former[0]!.address).toBe(now.address)
    }
    // The same one twice, also when it grew in between.
    for (const twice of [{ MAMORU_TEAM_SAFE: `${A},${B},0`, MAMORU_TEAM_SAFE_FORMER: `${B},${A},0` }, { MAMORU_TEAM_SAFE_BETA: teamSafeConfig(grown), MAMORU_TEAM_SAFE_FORMER: teamSafeConfig(beta) }]) expect(() => teamSafesFromEnv(twice)).toThrow('the same Safe twice')
    // Whichever of them an address is, in any case; and nobody else's.
    expect([teamSafeAt(read, now.address.toLowerCase()), teamSafeAt(read, beta.address), teamSafeAt(read, old.address), teamSafeAt(read, A), teamSafeAt(null, now.address)]).toEqual([now, grown, old, undefined, undefined])
  })

  test('which one an account is offered goes by how many keys it needs for certain: one that grew is only for the accounts of beta named for it', () => {
    const [now, one] = [teamSafe([A, B]), teamSafe([A])]
    const grown = grownTeamSafe(one, B).safe
    const offered = (teams: Parameters<typeof teamSafeFor>[0]) => {
      const rest = [{ beta: true, named: false }, { beta: false, named: true }, { beta: false, named: false }].map((a) => teamSafeFor(teams, a))
      // Of beta and not named, named by mistake in production, or neither: the same answer.
      expect(new Set(rest).size).toBe(1)
      return [teamSafeFor(teams, { beta: true, named: true }), rest[0]!]
    }
    expect(offered({ current: now, beta: null, former: [] })).toEqual([now, now])
    for (const beta of [one, grown]) {
      expect(offered({ current: null, beta, former: [now] })).toEqual([beta, null])
      expect(offered({ current: now, beta, former: [] })).toEqual([beta, now])
      expect(offered({ current: beta, beta: null, former: [] })[1]).toBeNull()
    }
    // Created with two and it has sent something: whatever that was, nobody can say from here that it still needs two.
    const changed = teamSafe([A, B], 0n, { owners: [B, C], nonce: 2n })
    expect(offered({ current: changed, beta: null, former: [] })[1]).toBeNull()
    for (const none of [{ current: null, beta: null, former: [now, grown] }, null, undefined]) expect(offered(none)).toEqual([null, null])
    expect([now, changed, one, grown].map(teamKeys)).toEqual([2, 1, 1, 1])
  })

  test('of the team only the one for everybody counts as a way back, needing two and good now; any other guardian does', () => {
    const [now, grown, old, before] = [teamSafe([A, B]), grownTeamSafe(teamSafe([A]), B).safe, teamSafe([B]), teamSafe([A, B], 1n)]
    const all = { current: now, beta: grown, former: [old, before] }
    const counts = (teams: Parameters<typeof teamCounts>[0], good: boolean) => [now.address.toLowerCase(), grown.address, old.address, before.address, C].map((a) => teamCounts(teams, a, () => good))
    expect(counts(all, true)).toEqual([true, false, false, false, true])
    expect(counts(all, false)).toEqual([false, false, false, false, true])
    expect(counts(null, false)).toEqual([true, true, true, true, true])
    const asked: string[] = []
    teamCounts(all, now.address, (t) => (asked.push(t.address), true))
    expect(asked).toEqual([now.address])
    expect(teamCounts({ ...all, current: teamSafe([A, B], 0n, { owners: [A, B], nonce: 1n }) }, now.address, () => true)).toBe(false)
    // Named first: the one that needs a single key, then one of before.
    const named = (...of: string[]) => teamOf(all, of.map((a) => a.toLowerCase()))
    expect([named(now.address, before.address, grown.address), named(now.address, before.address), named(C, now.address), named(C), teamOf(null, [now.address])]).toEqual([grown, before, now, undefined, undefined])
    // Whoever it was created with can still act for it, for all that anybody knows.
    expect(teamPeople(teamSafe([A], 0n, { owners: [B, C], nonce: 2n }))).toEqual([B, C, A])
  })

  test('the codes it accepts are the ones on the three networks', () => {
    expect([keccak256(SAFE_PROXY_141_CODE), keccak256(COMPAT_HANDLER_141_CODE)]).toEqual([SAFE_PROXY_141_CODEHASH, COMPAT_HANDLER_141_CODEHASH])
    for (const registry of [baseRegistry, ethereumRegistry, monadRegistry]) expect(entry('SafeL2_141', registry).codeHash).toBe(keccak256(SAFE_L2_141_CODE))
  })

  test('a chain that does not answer is unread, and an address with no code is nothing', async () => {
    const head = { number: 9n as bigint | null, hash: `0x${'9b'.repeat(32)}` as `0x${string}` | null }
    const node = (getCode: () => Promise<`0x${string}` | undefined>, block = head) => ({ getBlock: async () => block, getCode, getStorageAt: async () => '0x' as const, readContract: async () => null })
    const s = teamSafe([A, B])
    expect(await readTeamSafe(node(() => Promise.reject(new Error('HTTP 503\nurl'))), s)).toEqual({ kind: 'unread', error: 'HTTP 503' })
    expect(await readTeamSafe(node(async () => undefined), s)).toEqual({ kind: 'none', block: 9n })
    for (const missing of [{ number: null }, { hash: null }]) expect(await readTeamSafe(node(async () => undefined, { ...head, ...missing }), s)).toMatchObject({ kind: 'unread' })
  })
})
