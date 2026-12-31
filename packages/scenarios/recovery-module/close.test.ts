import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createTestClient, encodeAbiParameters, encodeFunctionData, getAddress, http, keccak256, pad, parseEventLogs, publicActions, toHex, walletActions, zeroAddress, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, ethereumRegistry, safeAbi } from '@mamoru/registry'
import { cancelRecoveryTx, recoveryRequestCall, recoveryTypedData, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { inOneCall } from '@mamoru/account/passkey-owner'
import { execTransactionData, signSafeTx, type SafeTx } from '@mamoru/account/safe'
import { SAFE_L2_141_CODE, SAFE_PROXY_141_CODE } from '../team-safe/code.ts'
import { recoveryModuleCode, RECOVERY_MODULE_7_DAYS as MODULE } from './index.ts'

// otto/mamoru#613 (spec 018 RC-28): the close of a signed request on the real code of the recovery module, of a Safe and of Multicall3, on a
// local chain with nothing behind it. An owner signs a cancel, and the file's request goes right before it in the same transaction.
// `multicall3.hex` is the runtime code that Base and Ethereum have, with the hash that the registry pins (read 31 Dec 2026).
const ANVIL = Bun.which('anvil')
const CHAIN = 31_337
const SAFE = getAddress(`0x5a7e${'c1'.repeat(18)}`) as Address
const [owner, file, team, sender] = Array.from({ length: 4 }, () => privateKeyToAccount(generatePrivateKey()))
const NEW = getAddress(`0x5a7e${'e1'.repeat(18)}`) as Address

describe.skipIf(!ANVIL)('the close of a signed recovery, on the code of the chain (RC-28)', () => {
  let node: ReturnType<typeof Bun.spawn>
  let c: ReturnType<typeof client>
  const client = (port: number) => createTestClient({ mode: 'anvil', account: sender!, chain: { id: CHAIN, name: 'local', nativeCurrency: { name: 'E', symbol: 'E', decimals: 18 }, rpcUrls: { default: { http: [] } } }, transport: http(`http://127.0.0.1:${port}`, { retryCount: 0 }) }).extend(publicActions).extend(walletActions)
  let clean: Hex
  const send = async (call: { to: Address; data: Hex }) => {
    const hash = await c.sendTransaction({ ...call, gas: 2_000_000n } as never)
    return c.waitForTransactionReceipt({ hash })
  }
  const safeNonce = () => c.readContract({ address: SAFE, abi: safeAbi, functionName: 'nonce' })
  const byOwner = async (tx: SafeTx) => ({ to: SAFE, data: execTransactionData(tx, await signSafeTx(owner!, SAFE, CHAIN, tx)) })
  const own = async (to: Address, data: Hex) => expect((await send(await byOwner({ to, value: 0n, data, operation: 0, nonce: await safeNonce() }))).status).toBe('success')
  const waits = async () => (await c.readContract({ address: MODULE, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [SAFE] })).executeAfter > 0n
  const nonce = () => c.readContract({ address: MODULE, abi: socialRecoveryModuleAbi, functionName: 'nonce', args: [SAFE] })
  /** What the guardian `by` signed for the nonce `n`. */
  const request = async (by = file!, n = 0n, newOwner = NEW) =>
    recoveryRequestCall({ chainId: CHAIN, safe: SAFE, newOwners: [newOwner], nonce: n, guardian: by.address, guardians: [file!.address, team!.address], module: MODULE, registry: ethereumRegistry, signature: await by.signTypedData(recoveryTypedData({ chainId: CHAIN, safe: SAFE, newOwners: [newOwner], nonce: n, module: MODULE })) })
  /** As the relayer sends it: the request first, which may be there already, and the cancel, which has to run. */
  const close = async (first: { to: Address; data: Hex }) => {
    const { to, data } = inOneCall([{ ...first, mayFail: true }, await byOwner(cancelRecoveryTx(await safeNonce(), MODULE))], ethereumRegistry)
    const receipt = await send({ to, data })
    const events = parseEventLogs({ abi: socialRecoveryModuleAbi, logs: receipt.logs }).map((l) => l.eventName)
    return [receipt.status, events, await waits(), await nonce()]
  }

  beforeAll(async () => {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = probe.port!
    probe.stop(true)
    node = Bun.spawn([ANVIL!, '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(CHAIN), '--silent'], { stdout: 'ignore', stderr: 'ignore' })
    c = client(port)
    for (let i = 0; i < 200 && !(await c.getChainId().catch(() => 0)); i++) await Bun.sleep(50)
    const multicall = readFileSync(join(import.meta.dir, 'multicall3.hex'), 'utf8').trim() as Hex
    expect(keccak256(multicall)).toBe(ethereumRegistry.entries.find((e) => e.name === 'Multicall3')!.codeHash as Hex)
    for (const [address, bytecode] of [[MODULE, recoveryModuleCode(MODULE)!], [addressOf('SafeL2_141'), SAFE_L2_141_CODE], [addressOf('Multicall3'), multicall], [SAFE, SAFE_PROXY_141_CODE]] as const) await c.setCode({ address, bytecode })
    await c.setStorageAt({ address: SAFE, index: 0, value: pad(addressOf('SafeL2_141'), { size: 32 }) })
    await c.setBalance({ address: sender!.address, value: 10n ** 20n })
    expect((await send({ to: SAFE, data: encodeFunctionData({ abi: safeAbi, functionName: 'setup', args: [[owner!.address], 1n, zeroAddress, '0x', zeroAddress, zeroAddress, 0n, zeroAddress] }) })).status).toBe('success')
    await own(SAFE, encodeFunctionData({ abi: safeAbi, functionName: 'enableModule', args: [MODULE] }))
    for (const g of [file!, team!]) await own(MODULE, encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'addGuardianWithThreshold', args: [g.address, 1n] }))
    clean = await c.snapshot()
  }, 60_000)
  beforeEach(async () => {
    await c.revert({ id: clean })
    clean = await c.snapshot()
  })
  afterAll(() => node?.kill())
  const addressOf = (name: string) => address(name as never, ethereumRegistry)

  test('nothing is there yet: the request lands and the cancel takes it out, in one transaction', async () => {
    expect(await close(await request())).toEqual(['success', ['RecoveryExecuted', 'RecoveryCanceled'], false, 1n])
    // What the file signed is good for nothing now.
    expect([(await send(await request())).status, await waits()]).toEqual(['reverted', false])
  })

  test('somebody sent the request first: it cannot run again, and the cancel takes out the one that is there', async () => {
    expect([(await send(await request())).status, await waits()]).toEqual(['success', true])
    expect(await close(await request())).toEqual(['success', ['RecoveryCanceled'], false, 1n])
  })

  test('a request that cannot run, with none there: a cancel of nothing reverts, and all of it with it', async () => {
    const [stranger, bad] = [privateKeyToAccount(generatePrivateKey()), await request(file!, 1n)]
    const signedByAnother = recoveryRequestCall({ chainId: CHAIN, safe: SAFE, newOwners: [NEW], nonce: 0n, guardian: file!.address, guardians: [file!.address], module: MODULE, registry: ethereumRegistry, signature: await stranger.signTypedData(recoveryTypedData({ chainId: CHAIN, safe: SAFE, newOwners: [NEW], nonce: 0n, module: MODULE })) })
    for (const first of [bad, signedByAnother]) expect(await close(first)).toEqual(['reverted', [], false, 0n])
    expect(await safeNonce()).toBe(3n)
    // And by itself.
    expect((await send(await byOwner(cancelRecoveryTx(await safeNonce(), MODULE)))).status).toBe('reverted')
  })

  test('one of another guardian took the nonce: that one is what the cancel takes out, and the file\'s is good for nothing', async () => {
    expect((await send(await request(team!, 0n, getAddress(`0x5a7e${'e2'.repeat(18)}`) as Address))).status).toBe('success')
    expect(await close(await request())).toEqual(['success', ['RecoveryCanceled'], false, 1n])
    expect((await send(await request())).status).toBe('reverted')
  })
})
