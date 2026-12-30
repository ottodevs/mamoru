// otto/mamoru#613 (spec 018 RC-14): what `guardiansNow` really asks of a provider, seen on the wire. Every read of one answer is of the block
// that this provider called its last one, by its hash and only while it is on its chain. The second half needs `anvil` in the PATH (no fork, no
// network) and is skipped without it: a real node, with the real code of the Safe and of the recovery module.
import { afterAll, describe, expect, test } from 'bun:test'
import { createPublicClient, decodeFunctionData, encodeFunctionData, encodeFunctionResult, getAddress, http, numberToHex, pad, toHex, zeroAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { guardiansNow, witnessClient } from '../src/recovery-witnesses.ts'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { SAFE_L2_141_CODE, SAFE_PROXY_141_CODE } from '../../../packages/scenarios/team-safe/code.ts'
import { holding, SAFE, SENTINEL, world } from './guardian-world.ts'

type Call = { id: number; method: string; params: unknown[] }
type Asked = { method: string; at: unknown }
const FILE = getAddress(`0x5a7e${'f1'.repeat(18)}`) as Address
const OWNER = getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address
const closing: (() => void)[] = []
afterAll(() => closing.forEach((close) => close()))

/** A provider on this machine that writes down what it is asked, and at which block, and has `answer` say the rest. */
function provider(answer: (c: Call) => Promise<unknown>) {
  const asked: Asked[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const c = (await req.json()) as Call
      asked.push({ method: c.method, at: c.method === 'eth_getBlockByNumber' ? c.params[0] : c.params[1] })
      return Response.json({ jsonrpc: '2.0', id: c.id, result: await answer(c) })
    },
  })
  closing.push(() => server.stop(true))
  return { asked, client: witnessClient(`http://127.0.0.1:${server.port}`) }
}
/** What each of them is asked: its last block, and then everything at the hash of that one. */
const pinnedTo = (asked: readonly Asked[], hash: Hex) => {
  expect([...new Set(asked.map((a) => a.method))].toSorted()).toEqual(['eth_call', 'eth_getBlockByNumber', 'eth_getCode'])
  expect(asked.filter((a) => a.method === 'eth_getBlockByNumber').map((a) => a.at)).toEqual(['latest'])
  const reads = asked.filter((a) => a.method !== 'eth_getBlockByNumber')
  // The Safe's own five, and of each module whether it is on, what waits on it and what it holds.
  expect(reads.length).toBeGreaterThanOrEqual(10)
  expect(new Set(reads.map((a) => JSON.stringify(a.at)))).toEqual(new Set([JSON.stringify({ blockHash: hash, requireCanonical: true })]))
}

describe('the reads of what a Safe holds now, on the wire (#613)', () => {
  test('all of them name the block by its hash, and that it has to be on the chain', async () => {
    const abi = [...safeAbi, ...socialRecoveryModuleAbi] as const
    const hash = toHex(0xb1n, { size: 32 })
    const chain = world({ held: { [RECOVERY_MODULE]: { ...holding, guardians: [FILE] } } })
    const all = ['one', 'two'].map((operator) => ({
      operator,
      ...provider(async ({ method, params }) => {
        if (method === 'eth_getBlockByNumber') return { number: '0x64', hash, timestamp: numberToHex(Math.floor(Date.now() / 1000)), transactions: [] }
        if (method === 'eth_getCode') return '0x6080'
        const { to, data } = params[0] as { to: Address; data: Hex }
        const { functionName, args } = decodeFunctionData({ abi, data })
        const result = await chain.client.readContract({ address: getAddress(to), abi, functionName, args } as never)
        return encodeFunctionResult({ abi, functionName, result } as never)
      }),
    }))
    expect(await guardiansNow({ client: all[0]!.client, witnesses: all }, SAFE, baseRegistry)).toMatchObject({ kind: 'safe', moduleEnabled: true, guardians: [FILE], nonce: 3n })
    for (const { asked } of all) pinnedTo(asked, hash)
  })

  test.skipIf(!Bun.which('anvil'))('a real node answers them, and with what there was in that block, whatever has been mined since', async () => {
    const node = Bun.spawn(['anvil', '--port', '0', '--chain-id', '8453'], { stdout: 'pipe', stderr: 'ignore' })
    closing.push(() => node.kill())
    let url = ''
    let out = ''
    for await (const chunk of node.stdout) if ((url = (out += new TextDecoder().decode(chunk)).match(/Listening on ([\d.:]+)/)?.[1] ?? '')) break
    const client = createPublicClient({ transport: http(`http://${url}`), pollingInterval: 20 })
    const rpc = (method: string, params: unknown[]) => client.request({ method, params } as never) as Promise<unknown>
    const singleton = address('SafeL2_141', baseRegistry)
    for (const [at, code] of [[singleton, SAFE_L2_141_CODE], [SAFE, SAFE_PROXY_141_CODE], ...baseRegistry.recoveryModules.map((m) => [m.address, recoveryModuleCode(m.address)!] as const)] as const) await rpc('anvil_setCode', [at, code])
    await rpc('anvil_setStorageAt', [SAFE, numberToHex(0, { size: 32 }), pad(singleton, { size: 32 })])
    await rpc('anvil_impersonateAccount', [SAFE])
    await rpc('anvil_setBalance', [SAFE, numberToHex(10n ** 18n)])
    // The Safe calls itself and the module: what an approval of its owner makes it do.
    const run = async (to: Address, data: Hex) => {
      const { status } = await client.waitForTransactionReceipt({ hash: (await rpc('eth_sendTransaction', [{ from: SAFE, to, data }])) as Hex })
      if (status !== 'success') throw new Error('it reverted')
    }
    await run(SAFE, encodeFunctionData({ abi: [{ type: 'function', name: 'setup', stateMutability: 'nonpayable', inputs: ['address[]', 'uint256', 'address', 'bytes', 'address', 'address', 'uint256', 'address'].map((type) => ({ type })), outputs: [] }], functionName: 'setup', args: [[OWNER], 1n, zeroAddress, '0x', zeroAddress, zeroAddress, 0n, zeroAddress] }))
    await run(SAFE, encodeFunctionData({ abi: safeAbi, functionName: 'enableModule', args: [RECOVERY_MODULE] }))
    await run(RECOVERY_MODULE, encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'addGuardianWithThreshold', args: [FILE, 1n] }))
    const then = (await client.getBlock()).hash

    // The file goes once both said which their last block is, and before either is asked for anything of it.
    let told = 0
    let gone: Promise<void> | null = null
    const all = ['one', 'two'].map((operator) => ({
      operator,
      ...provider(async ({ method, params }) => {
        if (method !== 'eth_getBlockByNumber') while (told < 2) await Bun.sleep(5)
        if (method !== 'eth_getBlockByNumber') await (gone ??= run(RECOVERY_MODULE, encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'revokeGuardianWithThreshold', args: [SENTINEL, FILE, 0n] })))
        const result = await rpc(method, params)
        if (method === 'eth_getBlockByNumber') told++
        return result
      }),
    }))
    const now = () => guardiansNow({ client: all[0]!.client, witnesses: all }, SAFE, baseRegistry)
    expect(await now()).toMatchObject({ kind: 'safe', owners: [OWNER], moduleEnabled: true, guardians: [FILE], guardianThreshold: 1n })
    for (const { asked } of all) pinnedTo(asked, then)
    expect(await now()).toMatchObject({ kind: 'safe', moduleEnabled: true, guardians: [], guardianThreshold: 0n })
  }, 60_000)
})
