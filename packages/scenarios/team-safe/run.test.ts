import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, pad, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, safeProxyFactoryAbi } from '@mamoru/registry'
import { COMPAT_HANDLER_141, grownTeamSafe, teamSafe, teamSafeConfig } from '@mamoru/account/team-safe'
import { GUARD_STORAGE_SLOT } from '@mamoru/account/backup-owner'
import { parseArgs, proofMessage } from './args.ts'
import { COMPAT_HANDLER_141_CODE, SAFE_FACTORY_141_CODE, SAFE_L2_141_CODE, SAFE_PROXY_141_CODE } from './code.ts'
import { Abort, report, type Network } from './run.ts'

// otto/mamoru#615: what the script prints for each state of the networks. A Safe on one network of three is no guardian for an
// account that has the others, so whatever is wrong on any of them stops everything.
const [first, second] = [1, 2].map((n) => privateKeyToAccount(`0x${`5a7e0${n}`.padStart(64, '0')}`)) as [ReturnType<typeof privateKeyToAccount>, ReturnType<typeof privateKeyToAccount>]
const SAFE = teamSafe([first.address])
const GROWN = grownTeamSafe(SAFE, second.address)
const STRANGER = getAddress(`0x5a7e${'0e'.repeat(18)}`) as Address
const NAMES = ['base', 'ethereum', 'monad'] as const
const registries = { base: baseRegistry, ethereum: ethereumRegistry, monad: monadRegistry }

type Shape = { chainId: number; there: boolean; owners: readonly Address[]; threshold: bigint; nonce: bigint; code: Partial<Record<Address, Hex | undefined>>; down: boolean; at: Address; /** What adding the second signer does there. */ runs: 'ok' | 'reverts' | 'false' }
const missing = {}
const one: Partial<Shape> = { there: true }
const two: Partial<Shape> = { there: true, owners: GROWN.safe.owners, threshold: 2n, nonce: 1n }

/** The three networks, each with what is different on it. A node that is asked for anything it does not know here fails: nothing is ever sent. */
const networks = (shapes: Partial<Record<(typeof NAMES)[number], Partial<Shape>>> = {}): Network[] =>
  NAMES.map((name) => {
    const registry = registries[name]
    const s: Shape = { chainId: registry.chainId, there: false, owners: SAFE.owners, threshold: 1n, nonce: 0n, code: {}, down: false, at: SAFE.address, runs: 'ok', ...shapes[name] }
    const pinned: [Address, Hex][] = [[address('SafeProxyFactory_141', registry), SAFE_FACTORY_141_CODE], [address('SafeL2_141', registry), SAFE_L2_141_CODE], [COMPAT_HANDLER_141, COMPAT_HANDLER_141_CODE]]
    const client = {
      getChainId: async () => s.chainId,
      getBlock: async () => ({ number: 100n, hash: `0x${'5a'.repeat(32)}`, timestamp: 1_790_000_000n }),
      getCode: async ({ address: a }: { address: Address }) => {
        if (s.down) throw new Error('HTTP request failed.\n\nURL: https://node.example/a-key')
        const other = Object.entries(s.code).find(([x]) => isAddressEqual(x as Address, a))
        return other ? other[1] : isAddressEqual(a, SAFE.address) ? (s.there ? SAFE_PROXY_141_CODE : undefined) : pinned.find(([x]) => isAddressEqual(x, a))?.[1]
      },
      getStorageAt: async ({ slot }: { slot: Hex }) => pad(BigInt(slot) === 0n ? address('SafeL2_141', registry) : slot === GUARD_STORAGE_SLOT ? zeroAddress : COMPAT_HANDLER_141, { size: 32 }),
      readContract: async ({ functionName }: { functionName: string }) => ({ getOwners: s.owners, getThreshold: s.threshold, nonce: s.nonce, getModulesPaginated: [[], '0x0000000000000000000000000000000000000001'] })[functionName],
      call: async ({ account, to }: { account?: Address; to: Address }) => {
        if (!isAddressEqual(to, SAFE.address)) return { data: encodeFunctionResult({ abi: safeProxyFactoryAbi, functionName: 'createProxyWithNonce', result: s.at }) }
        if (!account || !isAddressEqual(account, first.address) || s.runs === 'reverts') throw new Error('execution reverted: GS025\n\nURL: https://node.example/a-key')
        return { data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: s.runs === 'ok' }) }
      },
      estimateGas: async () => 280_000n,
      getGasPrice: async () => 1n,
    } as unknown as PublicClient
    return { name, registry, client }
  })
const all = (s: Partial<Shape>) => ({ base: s, ethereum: s, monad: s })
const prove = (who: typeof first) => who.signMessage({ message: proofMessage(SAFE, who.address) }).then((sig) => ['--proof', sig])
const print = async (argv: string[], shapes?: Parameters<typeof networks>[0]) => (await report(parseArgs(argv), networks(shapes))).join('\n')
const count = (text: string, what: string) => text.split(what).length - 1
/** Whole lines: the value of now is how the one of after starts. */
const says = (text: string, line: string) => text.split('\n').includes(line)
const [now, then] = [`MAMORU_TEAM_SAFE_BETA=${teamSafeConfig(SAFE)}`, `MAMORU_TEAM_SAFE_BETA=${teamSafeConfig(GROWN.safe)}`]

describe('bun run team:safe, what it prints', () => {
  test('one signer, nowhere yet: the message to sign, and once signed what creates it on each network and the value it will have', async () => {
    const text = await print([first.address])
    expect([count(text, 'not there yet'), count(text, SAFE.create.data), count(text, `what creates it is printed once ${first.address} signed`)]).toEqual([3, 0, 3])
    expect(text).toContain(SAFE.address)
    expect(text).toContain('only for the accounts of beta named in its trial, also after it grows')
    // The value makes it a way back, so not before its signer has signed.
    expect(text).toContain(proofMessage(SAFE, first.address))
    expect(text).not.toContain('MAMORU_TEAM_SAFE')
    const signed = await print([first.address, ...(await prove(first))])
    expect([count(signed, 'not there yet'), count(signed, SAFE.create.data), count(signed, `to     ${SAFE.create.to}`)]).toEqual([3, 3, 3])
    expect(signed.endsWith(`\nOnce it is there on every network, and not before:\n${now}`)).toBe(true)
    expect(signed).not.toContain('--proof')
    expect(signed).not.toContain('second')
  })

  test('the second signer: nothing that adds them until they have signed; then the same transaction on each network, before and after it is there', async () => {
    const args = [first.address, '--second', second.address, ...(await prove(first))]
    for (const shapes of [all(missing), all(one)]) {
      const text = await print(args, shapes)
      expect(text).toContain(`${second.address} has not shown that they can sign, so nothing that relies on it is printed`)
      expect([says(text, now), says(text, then)]).toEqual([true, false])
      expect(text).toContain(proofMessage(SAFE, second.address))
      expect(text).not.toContain(GROWN.send.data)
    }
    // Nor with the second alone: it is the first one who has to send it.
    for (const shapes of [all(missing), all(one)]) expect(await print([first.address, '--second', second.address, ...(await prove(second))], shapes)).not.toContain('  data   ')
    args.push(...(await prove(second)))
    const before = await print(args)
    expect([count(before, SAFE.create.data), count(before, GROWN.send.data), count(before, 'later, once the Safe is there')]).toEqual([3, 3, 3])
    const after = await print(args, all(one))
    expect([count(after, SAFE.create.data), count(after, GROWN.send.data), count(after, `from   ${first.address}`)]).toEqual([0, 3, 3])
    expect(after).toContain(`It is there on every network, so now:\n${now}\n`)
    expect(after).toContain(`Once it has its second signer on every network, and not before:\n${then}`)
    // What is printed is a plain call of the Safe to itself.
    expect(decodeFunctionData({ abi: safeAbi, data: GROWN.send.data }).args!.slice(0, 4)).toEqual([SAFE.address, 0n, GROWN.call.data, 0])
  })

  test('created by two: the one for every account, with the signature of each, and nothing to add later', async () => {
    const both = [first.address, second.address]
    const pair = teamSafe(both)
    const mine = (who: typeof first) => who.signMessage({ message: proofMessage(pair, who.address) }).then((sig) => ['--proof', sig])
    const at = all({ at: pair.address })
    const text = await print(both, at)
    expect([count(text, pair.create.data), count(text, 'has not shown that they can sign')]).toEqual([0, 2])
    expect(text).toContain('with two signers, both needed: for every account')
    const half = await print([...both, ...(await mine(first))], at)
    expect([count(half, pair.create.data), count(half, `what creates it is printed once ${second.address} signed`), count(half, 'MAMORU_TEAM_SAFE')]).toEqual([0, 3, 0])
    const text2 = await print([...both, ...(await mine(first)), ...(await mine(second))], at)
    expect(count(text2, pair.create.data)).toBe(3)
    expect(text2).toContain(`Once it is there on every network, and not before:\nMAMORU_TEAM_SAFE=${teamSafeConfig(pair)}`)
  })

  test('grown on every network: nothing left to send, and only the value of now', async () => {
    const text = await print([first.address, '--second', second.address, ...(await prove(first)), ...(await prove(second))], all(two))
    expect(count(text, '  data   ')).toBe(0)
    expect(text).toContain(`It has its second signer on every network, so now:\n${then}`)
    expect(says(text, now)).toBe(false)
  })

  test('grown on some: each network says what is left, and that nobody new is offered it meanwhile', async () => {
    const text = await print([first.address, '--second', second.address, ...(await prove(first)), ...(await prove(second))], { base: two, ethereum: one })
    expect([count(text, SAFE.create.data), count(text, GROWN.send.data)]).toEqual([1, 2])
    expect(text).toContain('The networks are not the same now')
    expect(text).not.toContain('so now')
    // The value of before is for no network any more: that one does not go back.
    expect([says(text, now), says(text, then), count(text, 'Once it is there')]).toEqual([false, true, 0])
  })

  test('anything wrong on any network, the last one too: nothing is printed but that', async () => {
    const wrong: [Partial<Shape>, string][] = [
      [{ chainId: 10 }, 'chain id 10'],
      [{ ...one, owners: [STRANGER] }, 'its owners are not the ones expected'],
      [{ ...one, nonce: 1n }, 'it is 1 of 1 with 1 transaction sent, and it should be 2 of 2 with 1 transaction sent'],
      [{ ...two, owners: [first.address, STRANGER] }, 'its owners are not the ones expected'],
      [{ ...two, nonce: 2n }, 'it is 2 of 2 with 2 transactions sent'],
      [{ ...two, threshold: 1n }, 'it is 1 of 2 with 1 transaction sent'],
      [{ code: { [SAFE.address]: '0x6080' } }, 'not a Safe 1.4.1'],
      [{ code: { [COMPAT_HANDLER_141]: '0x6080' } }, 'the fallback handler'],
      [{ code: { [address('SafeProxyFactory_141', baseRegistry)]: undefined } }, 'SafeProxyFactory_141 is not the pinned code'],
      [{ code: { [address('SafeL2_141', baseRegistry)]: '0x6080' } }, 'SafeL2_141 is not the pinned code'],
      [{ code: { [first.address]: '0x6080' } }, 'has code there, delegated accounts included'],
      [{ code: { [first.address]: null as never } }, `the code of ${first.address} did not come`],
      // An account that delegated its code (EIP-7702).
      [{ code: { [second.address]: `0xef0100${'5a'.repeat(20)}` } }, 'has code there, delegated accounts included'],
      [{ at: STRANGER }, 'the factory would create'],
      [{ ...one, runs: 'reverts' }, 'adding the second signer would not run there: execution reverted: GS025'],
      [{ ...one, runs: 'false' }, 'adding the second signer would not run there'],
      [{ down: true }, 'HTTP request failed.'],
    ]
    const args = [first.address, '--second', second.address, ...(await prove(first)), ...(await prove(second))]
    for (const at of NAMES) {
      for (const [shape, why] of wrong) {
        const e = await print(args, { [at]: shape }).catch((x: unknown) => x)
        expect(e).toBeInstanceOf(Abort)
        expect((e as Error).message).toContain(`${at}: `)
        expect((e as Error).message).toContain(why)
        // The URL of a node can carry a key.
        expect((e as Error).message).not.toContain('node.example')
      }
    }
    // Without its second signer named, one that has grown is not the one asked for.
    await expect(print([first.address], { base: two })).rejects.toThrow('it is 2 of 2 with 1 transaction sent, and it should be 1 of 1')
    // A signature that is of neither of them.
    await expect(print([first.address, ...(await prove(second))])).rejects.toBeInstanceOf(Abort)
  })
})
