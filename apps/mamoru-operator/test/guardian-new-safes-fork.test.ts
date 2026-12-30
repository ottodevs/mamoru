// otto/mamoru#613 (spec 018 RC-13): the account's Safe on Ethereum is opened to moves by the one transaction that gives it its home's
// guardians, on a fork of Ethereum with the contracts live there: the Safe as onboarding creates it (its file inside the set-up, or
// none), then `buildMigrateV4` with the follow worked out from the two reads, signed by the software passkey. After it that Safe has
// exactly the guardians of the home, each enough alone, one owner and Mamoru's session, and it fits in the gas the relayer gives it.
//
// V4 keys its table by block.chainid: the fork runs at chain 1 (as remote-guardian-fork.test.ts at 143). Nothing is broadcast but to
// the local anvil. Run: PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_FORK=1 bun test apps/mamoru-operator/test/guardian-new-safes-fork.test.ts
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, type Hex, type PublicClient, type WalletClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, ethereumRegistry } from '@mamoru/registry'
import { guardianFollow, readGuardian, RECOVERY_MODULE, recoveryModule, type GuardiansHeld } from '@mamoru/account/guardian'
import { buildMigrateV4 } from '@mamoru/account/one-auth'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { createProxyCall, execTransactionData, webAuthnSigner } from '@mamoru/account/safe'
import { startForkProxy, type ForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey, signSafeTxWithPasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { DEPLOY_GAS, SIBLING_ENABLE_GAS, SIBLING_HOME_DOMAIN } from '../src/bridge-out.ts'

const RUN = process.env.MAMORU_GUARDIAN_FORK === '1'
const LONG = 600_000
const reg = ethereumRegistry
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const made = (n: string) => getAddress(`0x5a7e${n.padStart(36, '0')}`) as Address
const [file, other, team, sessionKey] = [made('f11e'), made('f12e'), made('7ea3'), made('5e55')]
const smartSessionAbi = parseAbi(['function getPermissionIDs(address account) view returns (bytes32[])'])
const ownersAbi = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)'])

/** A home with these guardians on `module`, the one its own set-up names. */
const home = (guardians: Address[], module: Address = RECOVERY_MODULE): GuardiansHeld => ({ module, moduleEnabled: true, recoveryModulesOn: [module], guardians, guardianThreshold: guardians.length ? 1n : 0n, requests: [] })

const CASES: { name: string; created: Address | null; home: GuardiansHeld; module: Address }[] = [
  { name: 'made without a file, which came later', created: null, home: home([file], recoveryModule(reg)), module: recoveryModule(reg) },
  { name: 'made without one, and the home has the file and the team', created: null, home: home([team, file], recoveryModule(reg)), module: recoveryModule(reg) },
  { name: 'made with its file, and the team came later', created: file, home: home([team, file]), module: RECOVERY_MODULE },
  { name: 'made with a file that the home changed for another, and the team', created: file, home: home([team, other]), module: RECOVERY_MODULE },
  { name: 'made with a file that the home has no more', created: file, home: home([]), module: RECOVERY_MODULE },
]

describe.skipIf(!RUN)('the account’s Safe on Ethereum with its home’s guardians, on a fork (#613)', () => {
  let proxy: ForkProxy
  let proc: ReturnType<typeof Bun.spawn>
  let pc: PublicClient
  let wc: WalletClient
  let relayer: Address

  beforeAll(async () => {
    if (!process.env.L1_RPC_URL) process.env.L1_RPC_URL = 'https://ethereum-rpc.publicnode.com'
    proxy = startForkProxy('L1_RPC_URL')
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = s.port as number
    s.stop(true)
    const argv = ['--fork-url', proxy.url, '--chain-id', '1', '--host', '127.0.0.1', '--port', String(port), '--silent', '--no-request-size-limit']
    assertNoKeyInArgv(argv, ['L1_RPC_URL'])
    const bin = Bun.which('anvil')
    if (!bin) throw new Error('anvil is not on PATH')
    proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
    const url = `http://127.0.0.1:${port}/`
    pc = createPublicClient({ transport: http(url, { timeout: 120_000 }), cacheTime: 0 }) as PublicClient
    for (const deadline = Date.now() + 120_000; ; ) {
      if ((await pc.getChainId().catch(() => 0)) === 1) break
      if (Date.now() > deadline) throw new Error('anvil did not start')
      await Bun.sleep(250)
    }
    relayer = ((await pc.request({ method: 'eth_accounts' } as never)) as Address[])[0]!
    wc = createWalletClient({ transport: http(url, { timeout: 120_000 }), account: relayer })
  }, LONG)

  afterAll(async () => {
    proc?.kill()
    await proc?.exited
    proxy?.stop()
  })

  const send = async (tx: { to: Address; data: Hex }, gas: bigint) => {
    const hash = await wc.sendTransaction({ ...tx, account: relayer, chain: null, gas })
    return pc.waitForTransactionReceipt({ hash })
  }

  for (const [i, c] of CASES.entries())
    test(
      c.name,
      async () => {
        const setup = accountSetup([address('SafeWebAuthnSharedSigner', reg)], 613_000n + BigInt(i), webAuthnSigner(passkey.x, passkey.y, reg), reg, [], c.created ?? undefined)
        const safe = counterfactualAddress(setup, reg) as Address
        const guardians = guardianFollow('not-made', c.home, c.created, reg)
        expect(guardians).not.toBeNull()
        expect((await send(createProxyCall(setup, reg), DEPLOY_GAS)).status).toBe('success')

        const built = buildMigrateV4({ chainId: 1, safe, safeNonce: '0', step: 1, capUsdc: '1000', sessionKey, generation: '1', admit: [], oldPermissionIds: [], removeIds: [], noncesBefore: [], home: safe, homeDomain: SIBLING_HOME_DOMAIN, guardians: guardians! }, reg)
        const tx = { to: built.safeTx.to, value: 0n, data: built.safeTx.data, operation: built.safeTx.operation, nonce: 0n }
        const exec = { to: safe, data: execTransactionData(tx, signSafeTxWithPasskey(passkey, safe, 1, tx)) }
        // What the relayer sends: the estimate plus 30 %, never over the ceiling.
        const gas = ((await pc.estimateGas({ account: relayer, ...exec })) * 13n) / 10n
        expect(gas).toBeLessThanOrEqual(SIBLING_ENABLE_GAS)
        const r = await send(exec, gas)
        expect(r.status).toBe('success')
        console.log(`[fork] ${c.name}: ${r.gasUsed} gas used, ${gas} given`)

        const now = await readGuardian(pc as never, safe, reg)
        if (now.kind !== 'safe') throw new Error(`no Safe: ${now.kind}`)
        expect(now.guardians.map((g) => g.toLowerCase()).sort()).toEqual(c.home.guardians.map((g) => g.toLowerCase()).sort())
        expect(now.guardianThreshold).toBe(c.home.guardianThreshold)
        expect(now.recoveryModulesOn).toEqual([c.module])
        // Read again it needs nothing: what the check before a move asks.
        expect(guardianFollow(now, c.home, c.created, reg)).toBeNull()
        expect(await pc.readContract({ address: safe, abi: ownersAbi, functionName: 'getOwners' })).toEqual([address('SafeWebAuthnSharedSigner', reg)])
        expect(await pc.readContract({ address: safe, abi: ownersAbi, functionName: 'getThreshold' })).toBe(1n)
        expect((await pc.readContract({ address: address('SmartSession', reg), abi: smartSessionAbi, functionName: 'getPermissionIDs', args: [safe] })).map((x) => x.toLowerCase())).toEqual([built.permissionId.toLowerCase()])
      },
      LONG,
    )
})
