// otto/mamoru#613 (spec 018 T1): any passkey the Safe has as an owner approves, on real contracts. The Operator, the relays
// and BridgeOut as they are, over anvil forks of Base, Monad and Ethereum.
//
// Base: two passkeys on one Safe (K1 created it, K2 through its own proxy). K2 withdraws from a Safe with no code whose
// proxy has none either (deploy, createSigner, execTransaction), then with everything in place; K1 and K2 each sign every
// owner operation; what is neither is refused and the relayer sends nothing; an activation armed by K2 runs after a
// restart; a passkey removed on chain stops approving. And the reason for all of it: after a real recovery (7 days, the
// module's own finalize) the new passkey K3 cannot withdraw with the flag off, which is today, and can with it on. K1 is
// refused then, until K3 adds it again: it signs as its own proxy. A recovery is cancelled by K2 behind its own switch.
// And a recovery from the request to bound by the Operator's own tick (spec 018 T3), on an account whose engine runs: what K1
// had prepared is gone, the app is told once a finalized block shows K3, and K3 withdraws and stops what K1 started.
// Monad: with no passkey factory K2 is refused at the prepare; with the factory replayed there, it signs.
// Ethereum: K2 converts ETH and moves USDC home through BridgeOut. The USDC-paid path is in e2e-l1-userop.ts.
//
// Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_APPROVING_SIGNER_FORK=1 bun test apps/mamoru-operator/test/approving-signer-fork.test.ts
// RPC: E2E_RPC_URL, E2E_MONAD_RPC_URL, E2E_L1_RPC_URL, else public nodes, through the loopback fork proxy (never in argv).
// Nothing is broadcast but to the local anvil. Synthetic keys only.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, encodeFunctionData, getAddress, http, keccak256, parseAbi, toHex, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry, erc20Abi, ethereumRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { allFlagsOff, POLICIES } from '@mamoru/policy'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { createProxyCall, webAuthnSigner } from '@mamoru/account/safe'
import { encodeWebAuthnSignature } from '@mamoru/account/live'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { readGuardian, RECOVERY_MODULE, recoveryRequestCall, recoveryTypedData, signRecoveryRequest } from '@mamoru/account/guardian'
import { recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { browserWebAuthnParts, passkeyOwner, passkeyProofChallenge, passkeySafeSignature, SIGNER_FACTORY } from '@mamoru/account/passkey-owner'
import { startForkProxy, type ForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { WHALE } from '../../../packages/scenarios/fixtures/world.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { factorySpec, planFactory } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { SIGNER_CREATE_GAS } from '../src/approver.ts'
import type { BackupOwnerRelay } from '../src/backup-owner.ts'
import { ACROSS_SPOKE_POOL, BridgeOut, USEROP_VERIFY_GAS, type Fetch } from '../src/bridge-out.ts'
import { GuardianRelay } from '../src/guardian.ts'
import { GuardianRecoveryRelay } from '../src/guardian-recovery.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import { Relayer } from '../src/relayer.ts'
import { DEFAULT_SPONSOR, SPONSOR_BOUNDS } from '../src/sponsorship.ts'
import { StateStore } from '../src/state.ts'
import { e2eUpstream } from './e2e-env.ts'
import { catchUpClock, forkUpstreamArgs } from './fork-funding.ts'
import { sign as signTx } from './owner-world.ts'

const RUN = process.env.MAMORU_APPROVING_SIGNER_FORK === '1'
const LONG = 1_800_000
/** anvil's first default account (public test key). */
const RELAYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex
const SHARED = address('SafeWebAuthnSharedSigner', baseRegistry) as Address
const SINK = getAddress(`0x${'5a7e'.repeat(10)}`) as Address

const K1 = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const K2 = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const K3 = new SoftwarePasskey(toHex(0x5a7e0003n, { size: 32 }))
const K4 = new SoftwarePasskey(toHex(0x5a7e0004n, { size: 32 }))
const P2 = passkeyOwner(K2.x, K2.y).address
const P3 = passkeyOwner(K3.x, K3.y).address
const wallet = privateKeyToAccount(toHex(0x5a7e0010n, { size: 32 }))
const file = privateKeyToAccount(toHex(0x5a7e0011n, { size: 32 }))
/** One that was taken off does not go on again (GUARDIAN_FILE_USED): each set-up after it has a new one. */
const [file2, file3] = [0x5a7e0021n, 0x5a7e0022n].map((k) => privateKeyToAccount(toHex(k, { size: 32 }))) as [typeof file, typeof file]

const words = (k: SoftwarePasskey) => ({ x: toHex(k.x, { size: 32 }), y: toHex(k.y, { size: 32 }) })
const by = (c: AccountContext, k: SoftwarePasskey): AccountContext => (k === K1 ? c : { ...c, approver: words(k) })
const assertion = (p: { prepareId: string; safeTxHash: string }, k: SoftwarePasskey): OwnerSignature => signTx(p as never, k)
const refusal = (p: Promise<unknown>) => p.then((v) => `accepted: ${JSON.stringify(v)}`, (e: { code?: string; message?: string }) => e.code ?? e.message)

function context(owners: Address[], saltNonce: bigint, guardian?: Address): AccountContext {
  return {
    accountKey: `fork-${saltNonce}`,
    chainId: 8453,
    address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(K1.x, K1.y), baseRegistry, [], guardian)),
    owners,
    saltNonce: saltNonce.toString(),
    passkey: { credentialId: 'fork', ...words(K1) },
    ...(guardian ? { guardian } : {}),
  }
}

type Fork = { pc: PublicClient; url: string; relayer: Relayer; lab: Lab; stop: () => Promise<void> }

/** anvil mines on each send only (its interval mining stalls beside many reads): blocks every half second while `p` waits for depth. */
async function mining<T>(f: Fork, p: Promise<T>): Promise<T> {
  let open = true
  const miner = (async () => {
    while (open) {
      await f.pc.request({ method: 'evm_mine', params: [] } as never).catch(() => {})
      await Bun.sleep(500)
    }
  })()
  return p.finally(() => {
    open = false
    return miner
  })
}

async function fork(chain: 'base' | 'l1' | 'monad', chainId: number): Promise<Fork> {
  const env = `APPROVING_SIGNER_${chain.toUpperCase()}_RPC_URL`
  process.env[env] = e2eUpstream(chain)
  // The Ethereum fork converts ETH: the swap reads Chainlink's ETH/USD, which has to be minutes old by the wall clock
  // (CONVERT_PRICE_UNAVAILABLE on a pin), so it forks the newest block (otto/mamoru#650).
  const proxy: ForkProxy = startForkProxy(env, { newest: chain === 'l1', chainId: chain === 'base' ? 8453 : chain === 'l1' ? 1 : 143 })
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = s.port as number
  s.stop(true)
  const argv = ['--fork-url', proxy.url, '--no-storage-caching', ...forkUpstreamArgs(), '--chain-id', String(chainId), '--host', '127.0.0.1', '--port', String(port), '--slots-in-an-epoch', '1', '--no-request-size-limit', '--silent']
  assertNoKeyInArgv(argv, [env])
  const bin = Bun.which('anvil')
  if (!bin) throw new Error('anvil is not on PATH')
  const proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
  const url = `http://127.0.0.1:${port}/`
  const pc = createPublicClient({ transport: http(url, { timeout: 120_000 }) }) as PublicClient
  for (const deadline = Date.now() + 120_000; ; ) {
    if ((await pc.getChainId().catch(() => 0)) === chainId) break
    if (Date.now() > deadline) throw new Error('anvil did not start')
    await Bun.sleep(250)
  }
  return {
    pc,
    url,
    relayer: new Relayer(RELAYER_KEY, pc, url, chainId),
    lab: new Lab(url, chainId),
    stop: async () => {
      proc.kill()
      await proc.exited
      proxy.stop()
    },
  }
}

describe.skipIf(!RUN)('the approving signer on a Base fork (#613)', () => {
  let f: Fork
  let op: Operator
  let on = true
  let cancels = true
  const told: unknown[] = []
  const dir = mkdtempSync(join(tmpdir(), 'mamoru-approving-signer-'))
  const salt = BigInt(Date.now())
  const two = context([SHARED, P2], salt)

  const start = () => {
    const cfg: OperatorConfig = {
      chainId: 8453,
      registry: baseRegistry,
      blockTimeMs: 1_000,
      live: true,
      rpcUrl: f.url,
      bundlerUrl: '',
      policy: POLICIES['conservador-live-v2']!,
      reviewMs: 60_000,
      waitBlockMs: 1_100,
      maxWaitBlocks: 30,
      // anvil quotes a gas price far above Base's: the activations here are over the default daily budget (e2e-rerange.ts).
      sponsor: { ...DEFAULT_SPONSOR, weiPerDay: SPONSOR_BOUNDS.weiPerDay[1], activationWeiPerDay: SPONSOR_BOUNDS.activationWeiPerDay[1] },
      opsFlags: () => ({ ...allFlagsOff(), approve_any_passkey: on, second_passkey_live: cancels, guardian_recovery: true }),
      opsScopedFlags: () => ({ approve_any_passkey: on ? null : [], guardian_recovery: null }),
      tellRecovery: async (m) => void told.push(m),
      recoveryWitnesses: 'none',
    }
    const o = new Operator(cfg, f.pc, f.relayer, new StateStore(dir))
    // The engine is not what is tested here: an active account's reviews would only load the fork.
    ;(o as unknown as { startLoop(): void }).startLoop = () => {}
    // Ethereum, where these accounts have nothing: a recovery is offered only where that can be read.
    o.siblingBackup = { client: { getBlock: async () => ({ number: 7n, hash: `0x${'e1'.repeat(32)}`, timestamp: 1_800_000_000n }), getCode: async () => undefined } as unknown as PublicClient, relayer: () => f.relayer.address, send: async () => Promise.reject(new Error('unused')), busy: async () => false, forget: () => {}, spendLost: async () => {}, unsettled: async () => null, sentFor: () => false, witnesses: () => 'none' }
    return o
  }
  const sends = () => f.pc.getTransactionCount({ address: f.relayer.address })
  const usdc = (a: Address) => f.pc.readContract({ address: address('USDC', baseRegistry), abi: erc20Abi, functionName: 'balanceOf', args: [a] })
  const owners = async (a: string) => [...((await f.pc.readContract({ address: a as Address, abi: safeAbi, functionName: 'getOwners' })) as readonly Address[])]
  const hasCode = async (a: string) => ((await f.pc.getCode({ address: a as Address })) ?? '0x') !== '0x'
  const landed = async (c: AccountContext, sent: Promise<{ opId: string }>) => {
    const { opId } = await sent
    for (const deadline = Date.now() + 120_000; ; ) {
      const o = op.ops(c, null).ops.find((x) => x.opId === opId)!
      if (o.state === 'confirmed') return o
      if (o.state === 'failed' || Date.now() > deadline) throw new Error(`${o.kind} ${o.state} ${o.code}`)
      await Bun.sleep(250)
    }
  }
  /** One USDC to SINK, prepared and approved by `k`. */
  const withdraw = async (c: AccountContext, k: SoftwarePasskey) => {
    const before = await usdc(SINK)
    const { ownerTx } = await op.prepareTransfer(by(c, k), { to: SINK, amountUsdc: '1000000' })
    await landed(c, op.submit(by(c, k), 'transfer', assertion(ownerTx, k)))
    expect((await usdc(SINK)) - before).toBe(1_000_000n)
  }
  /** The Worker's part of an owner change: a fresh signed challenge of the new method. */
  let n = 0
  const proof = async (safe: string, who: typeof wallet, kind: 'wallet' | 'recovery-file') => {
    const nonce = `fork-nonce-613-${++n}`.padEnd(24, 'x')
    const issuedAt = new Date().toISOString()
    const message = backupOwnerChallenge({ account: safe as Address, backup: who.address, nonce, issuedAt })
    return { nonce, issuedAt, proof: { kind, address: who.address, message, signature: await who.signMessage({ message }) } }
  }

  beforeAll(async () => {
    f = await fork('base', 8453)
    op = start()
    await f.lab.whaleTransfer('USDC', WHALE, two.address as Address, 40_000_000n)
  }, LONG)
  afterAll(async () => f?.stop())

  test(
    'RCS-02, RCS-01: K2 withdraws from a Safe with no code and a proxy with none: deployed, created, sent; then one transaction',
    async () => {
      expect([await hasCode(two.address), await hasCode(P2)]).toEqual([false, false])
      const before = await sends()
      const from = await f.pc.getBlockNumber({ cacheTime: 0 })
      await withdraw(two, K2)
      expect((await sends()) - before).toBe(3)
      // What SIGNER_CREATE_GAS reserves is above what it costs.
      const made = (await f.pc.getLogs({ address: SIGNER_FACTORY, fromBlock: from })).map((l) => l.transactionHash)
      expect(made).toHaveLength(1)
      const { gasUsed } = await f.pc.getTransactionReceipt({ hash: made[0]! })
      console.log(`[fork] createSigner used ${gasUsed} gas`)
      expect(gasUsed).toBeLessThan(SIGNER_CREATE_GAS)
      expect([await hasCode(two.address), await hasCode(P2)]).toEqual([true, true])
      expect(await owners(two.address)).toEqual([SHARED, P2])
      await withdraw(two, K2)
      expect((await sends()) - before).toBe(4)
      await withdraw(two, K1)
      expect((await sends()) - before).toBe(5)
    },
    LONG,
  )

  test(
    'RCS-06, RC-04: a key the Safe does not have, and one passkey under the other\'s name: refused, the relayer sends nothing',
    async () => {
      const before = await sends()
      // Each on its own prepare: a signature that is not the named passkey's spends it.
      const as = async (named: SoftwarePasskey, signs: SoftwarePasskey) => {
        const { ownerTx } = await op.prepareTransfer(two, { to: SINK, amountUsdc: '1000000' })
        return refusal(op.submit(by(two, named), 'transfer', assertion(ownerTx, signs)))
      }
      expect(await as(K4, K4)).toBe('SIGNER_NOT_OWNER')
      expect(await as(K2, K1)).toBe('BAD_SIGNATURE')
      expect(await as(K2, K4)).toBe('BAD_SIGNATURE')
      expect(await as(K1, K2)).toBe('BAD_SIGNATURE')
      expect(await sends()).toBe(before)
    },
    LONG,
  )

  test(
    'RCS-09: an activation K2 approved before any deposit runs after the operator starts again',
    async () => {
      const waits = context([SHARED, P2], salt + 1n)
      const t = await op.prepareActivate(by(waits, K2))
      expect(await op.submit(by(waits, K2), 'activate', assertion(t, K2))).toMatchObject({ code: 'ARMED' })
      op = start()
      const acc = op.account(waits, { readOnly: true }).acc
      expect(acc.armed?.signer).toEqual({ ...words(K2), kind: 'proxy' })
      await f.lab.whaleTransfer('USDC', WHALE, waits.address as Address, 20_000_000n)
      await (op as unknown as { checkArmed(): Promise<void> }).checkArmed()
      expect(acc.ops.map((o) => [o.kind, o.state, o.code])).toEqual([['activate', 'confirmed', 'EXEC_OK']])
      expect(acc.active).toBe(true)
      expect(await owners(waits.address)).toEqual([SHARED, P2])
    },
    LONG,
  )

  test(
    'RCS-04: K1 and K2 each start and stop',
    async () => {
      for (const k of [K2, K1]) {
        const c = by(two, k)
        await landed(two, op.submit(c, 'activate', assertion(await op.prepareActivate(c), k)))
        expect(op.account(two).acc.active).toBe(true)
        await landed(two, op.submit(c, 'stop', assertion(await op.prepareStop(c), k)))
        expect(op.account(two).acc.active).toBe(false)
      }
    },
    LONG,
  )

  const addWallet = async (c: AccountContext, k: SoftwarePasskey) => {
    const p = await op.prepareBackupOwner(by(c, k), { backup: wallet.address, ...(await proof(c.address, wallet, 'wallet')) })
    expect(await mining(f, op.submitBackupOwner(by(c, k), { ...assertion(p, k), namedBackup: wallet.address } as never))).toMatchObject({ state: 'done' })
  }
  const removeOwner = async (c: AccountContext, k: SoftwarePasskey, owner: Address) => {
    const p = await op.prepareBackupOwner(by(c, k), { remove: owner })
    expect(await mining(f, op.submitBackupOwner(by(c, k), { ...assertion(p, k), namedRemove: owner } as never))).toMatchObject({ state: 'done' })
  }
  const setFile = async (c: AccountContext, k: SoftwarePasskey, who = file) => {
    const p = await op.prepareGuardian(by(c, k), { guardian: who.address, ...(await proof(c.address, who, 'recovery-file')) } as never)
    expect(await op.submitGuardian(by(c, k), assertion(p, k))).toMatchObject({ state: 'done' })
  }
  const removeFile = async (c: AccountContext, k: SoftwarePasskey, who = file) => {
    const p = await op.prepareGuardianRemove(by(c, k), { guardian: who.address })
    expect(await op.submitGuardianRemove(by(c, k), assertion(p, k))).toMatchObject({ state: 'done' })
  }
  const askRecovery = async (c: AccountContext) => {
    const g = await readGuardian(f.pc as never, c.address as Address, baseRegistry)
    if (g.kind !== 'safe') throw new Error('no Safe')
    const rp = { chainId: 8453, safe: c.address as Address, newOwners: [P3], nonce: g.recoveryNonce, module: RECOVERY_MODULE, registry: baseRegistry }
    await f.relayer.send(recoveryRequestCall({ ...rp, guardian: file.address, signature: await signRecoveryRequest(file, rp), guardians: g.guardians }))
  }
  const cancel = async (c: AccountContext, k: SoftwarePasskey) => {
    const p = await op.prepareCancelRecovery(by(c, k))
    expect(await op.submitCancelRecovery(by(c, k), assertion(p, k))).toMatchObject({ state: 'done', status: { request: null } })
  }

  test(
    'RCS-04: K1 and K2 each add and remove a signer, set up and remove the file, and cancel a recovery',
    async () => {
      await addWallet(two, K2)
      expect(await owners(two.address)).toEqual([wallet.address, SHARED, P2])
      await removeOwner(two, K1, wallet.address)
      await addWallet(two, K1)
      await removeOwner(two, K2, wallet.address)
      expect(await owners(two.address)).toEqual([SHARED, P2])
      await setFile(two, K2)
      await askRecovery(two)
      await cancel(two, K2)
      await askRecovery(two)
      await cancel(two, K1)
      // RC-26, RC-50 (the operator's half of RCS-42). Before the first gate only K1 cancels, whatever approve_any_passkey says.
      cancels = false
      await askRecovery(two)
      for (const any of [true, false]) {
        on = any
        expect(await refusal(op.submitCancelRecovery(by(two, K2), assertion(await op.prepareCancelRecovery(by(two, K2)), K2)))).toBe('BAD_SIGNATURE')
      }
      await cancel(two, K1)
      // After it K2 cancels with approve_any_passkey off, and does nothing else.
      cancels = true
      await askRecovery(two)
      await cancel(two, K2)
      const { ownerTx } = await op.prepareTransfer(by(two, K2), { to: SINK, amountUsdc: '1000000' })
      expect(await refusal(op.submit(by(two, K2), 'transfer', assertion(ownerTx, K2)))).toBe('BAD_SIGNATURE')
      on = true
      await removeFile(two, K1)
      expect(await refusal(setFile(two, K1))).toBe('GUARDIAN_FILE_USED')
      await setFile(two, K1, file2)
      await removeFile(two, K2, file2)
      expect(await op.guardianStatus(two)).toMatchObject({ guardians: [] })
    },
    LONG,
  )

  test(
    'RCS-05: K2 cannot remove itself, not even with a removal K1 prepared; once K1 removes it on chain it approves nothing',
    async () => {
      await setFile(two, K1, file3)
      expect(await refusal(op.prepareBackupOwner(by(two, K2), { remove: P2 }))).toBe('SIGNER_REMOVE_SELF')
      const p = await op.prepareBackupOwner(two, { remove: P2 })
      expect(await refusal(op.submitBackupOwner(by(two, K2), { ...assertion(p, K2), namedRemove: P2 } as never))).toBe('SIGNER_REMOVE_SELF')
      const { ownerTx } = await op.prepareTransfer(by(two, K2), { to: SINK, amountUsdc: '1000000' })
      await removeOwner(two, K1, P2)
      expect(await owners(two.address)).toEqual([SHARED])
      const before = await sends()
      expect(await refusal(op.submit(by(two, K2), 'transfer', assertion(ownerTx, K2)))).toBe('SIGNER_NOT_OWNER')
      expect(await refusal(op.prepareTransfer(by(two, K2), { to: SINK, amountUsdc: '1000000' }))).toBe('SIGNER_NOT_OWNER')
      expect(await refusal(op.prepareCancelRecovery(by(two, K2)))).toBe('NO_RECOVERY_PENDING')
      expect(await refusal(op.prepareGuardianRemove(by(two, K2), { guardian: file3.address }))).toBe('SIGNER_NOT_OWNER')
      expect(await refusal(op.prepareBackupOwner(by(two, K2), { remove: SHARED }))).toBe('SIGNER_FIRST_PASSKEY')
      expect(await sends()).toBe(before)
      await withdraw(two, K1)
    },
    LONG,
  )

  test(
    'RC-06: the passkey the account was created with is not removed through Mamoru; gone from the Safe, it approves nothing and K2 everything',
    async () => {
      const lost = context([SHARED, P2], salt + 3n)
      await f.lab.whaleTransfer('USDC', WHALE, lost.address as Address, 5_000_000n)
      await withdraw(lost, K2)
      await addWallet(lost, K2)
      const { ownerTx } = await op.prepareTransfer(lost, { to: SINK, amountUsdc: '1000000' })
      for (const k of [K1, K2]) expect(await refusal(op.prepareBackupOwner(by(lost, k), { remove: SHARED }))).toBe('SIGNER_FIRST_PASSKEY')
      // Outside Mamoru: the owners' own transaction, which the relay builds and sends here without the operator's gate.
      const relay = (op as unknown as { backupOwnerRelay(): BackupOwnerRelay }).backupOwnerRelay()
      const { live } = op.account(by(lost, K2), { readOnly: true })
      const account = { accountKey: lost.accountKey, safe: live.safe, role: 'home' as const, webauthn: live.webauthn, approver: live.approver }
      const p = await relay.prepare(account, { remove: SHARED })
      expect(await refusal(op.submitBackupOwner(by(lost, K2), { ...assertion(p, K2), namedRemove: SHARED } as never))).toBe('SIGNER_FIRST_PASSKEY')
      expect(await mining(f, relay.submit(account, { ...assertion(p, K2), namedRemove: SHARED } as never))).toMatchObject({ state: 'done' })
      expect(await owners(lost.address)).toEqual([wallet.address, P2])
      const before = await sends()
      expect(await refusal(op.submit(lost, 'transfer', assertion(ownerTx, K1)))).toBe('SIGNER_NOT_OWNER')
      expect(await refusal(op.prepareTransfer(lost, { to: SINK, amountUsdc: '1000000' }))).toBe('SIGNER_NOT_OWNER')
      expect(await sends()).toBe(before)
      // The address is still the one K1 derives, and the operator still runs the account for K2.
      expect(op.account(by(lost, K2), { readOnly: true }).live.safe).toBe(lost.address as Address)
      await withdraw(lost, K2)
    },
    LONG,
  )

  // From here on the fork's clock is moved, a week at a time.
  test(
    'RCS-30, RCS-45, RCS-46: a recovery through the operator, from the request to bound, on an account that runs',
    async () => {
      const lost = context([SHARED], salt + 4n, file.address)
      await f.lab.whaleTransfer('USDC', WHALE, lost.address as Address, 20_000_000n)
      await landed(lost, op.submit(lost, 'activate', assertion(await op.prepareActivate(lost), K1)))
      const { acc } = op.account(lost)
      expect(acc.active).toBe(true)
      const grants = structuredClone(acc.grants)

      const nonce = 'fork-nonce-613-home-ready'
      const issuedAt = new Date().toISOString()
      const message = recoveryRequestMessage({ domain: 'app.mamoru.lol', account: lost.address as Address, guardian: file.address, newOwner: P3, chainIds: [8453], waitSeconds: 7 * 86_400, nonce, issuedAt })
      const asked = await op.prepareGuardianRecovery(lost, { guardian: file.address, newPasskey: words(K3), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: 'app.mamoru.lol' })
      const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: lost.address as Address, newOwners: [P3], nonce: BigInt(asked.recoveryNonce), module: RECOVERY_MODULE, registry: baseRegistry }))
      expect(await op.requestGuardianRecovery(lost, { prepareId: asked.prepareId, signature })).toMatchObject({ state: 'requested', newOwner: P3 })
      // K1 still approves while it waits: what it prepares now is not executed.
      const old = await op.prepareTransfer(lost, { to: SINK, amountUsdc: '1000000' })
      await op.tickGuardianRecoveries()
      expect(acc.guardianRecovery?.state).toBe('waiting')
      await f.pc.request({ method: 'evm_increaseTime', params: [toHex(8n * 86_400n)] } as never)
      await f.pc.request({ method: 'evm_mine', params: [] } as never)
      // Finalized in a block that is not final yet: neither state, the account locked, the app not told.
      await op.tickGuardianRecoveries()
      expect(await owners(lost.address)).toEqual([P3])
      expect(acc.guardianRecovery?.state).toBe('done')
      expect([told.length, op.ownerSetLock(lost.accountKey)]).toEqual([0, null])
      await f.pc.request({ method: 'anvil_mine', params: ['0x50'] } as never)
      await op.tickGuardianRecoveries()
      expect(acc.guardianRecovery).toMatchObject({ state: 'bound', told: 'bound' })
      expect(told).toEqual([{ accountKey: lost.accountKey, chainId: 8453, safe: lost.address, newOwner: P3, state: 'bound', block: expect.any(Number), nonce }])
      // RCS-45: what K1 prepared is gone.
      expect(await refusal(op.submit(lost, 'transfer', assertion(old.ownerTx, K1)))).toBe('PREPARE_UNKNOWN')
      // RCS-46: the permission K1 gave is still there; K3 stops it. RCS-30: K3 withdraws, changes the owners and K1 does nothing.
      expect([acc.active, acc.grants]).toEqual([true, grants])
      await withdraw(lost, K3)
      await landed(lost, op.submit(by(lost, K3), 'stop', assertion(await op.prepareStop(by(lost, K3)), K3)))
      expect(op.account(lost).acc.active).toBe(false)
      expect(await refusal(op.prepareTransfer(lost, { to: SINK, amountUsdc: '1000000' }))).toBe('SIGNER_NOT_OWNER')
      await addWallet(lost, K3)
      expect(await owners(lost.address)).toEqual([wallet.address, P3])
      expect(acc.ctx).toEqual(lost)
    },
    LONG,
  )

  test(
    'RCS-11, RCS-16: a recovery installs K3. Flag off, which is today: it cannot withdraw. Flag on: K3 withdraws, K1 only once added again',
    async () => {
      const lost = context([SHARED], salt + 2n, file.address)
      const call = createProxyCall(accountSetup([SHARED], salt + 2n, webAuthnSigner(K1.x, K1.y), baseRegistry, [], file.address), baseRegistry)
      expect((await f.relayer.send(call)).receipt.status).toBe('success')
      await f.lab.whaleTransfer('USDC', WHALE, lost.address as Address, 10_000_000n)
      // The recovery as the operator relays it: the file signs, seven days, finalize.
      const recovery = new GuardianRecoveryRelay({ chainId: 8453, registry: baseRegistry, client: f.pc, relayer: () => f.relayer.address, send: (tx, onSigned, nonce) => f.relayer.send(tx, undefined, undefined, onSigned, nonce), witnesses: () => 'none' })
      const nonce = 'fork-nonce-613-recovery-x'
      const issuedAt = new Date().toISOString()
      const message = recoveryRequestMessage({ domain: 'app.mamoru.lol', account: lost.address as Address, guardian: file.address, newOwner: P3, chainIds: [8453], waitSeconds: 7 * 86_400, nonce, issuedAt })
      const who = { accountKey: lost.accountKey, safe: lost.address as Address }
      const asked = await recovery.prepare(who, { guardian: file.address, newPasskey: words(K3), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: 'app.mamoru.lol' })
      const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: lost.address as Address, newOwners: [P3], nonce: BigInt(asked.recoveryNonce), module: RECOVERY_MODULE, registry: baseRegistry }))
      const { record } = await recovery.request(who, { prepareId: asked.prepareId, signature }, () => {})
      await f.pc.request({ method: 'evm_increaseTime', params: [toHex(8n * 86_400n)] } as never)
      await f.pc.request({ method: 'evm_mine', params: [] } as never)
      expect(await recovery.advance(record)).toMatchObject({ kind: 'seen', seen: { kind: 'done' } })
      expect(await owners(lost.address)).toEqual([P3])

      // Today: K3 owns the Safe and Mamoru refuses it; K1 is refused by the chain. The money is stuck behind both.
      on = false
      const held = await usdc(lost.address as Address)
      const before = await sends()
      const today = await op.prepareTransfer(by(lost, K3), { to: SINK, amountUsdc: '1000000' })
      expect(await refusal(op.submit(by(lost, K3), 'transfer', assertion(today.ownerTx, K3)))).toBe('BAD_SIGNATURE')
      const old = await op.prepareTransfer(lost, { to: SINK, amountUsdc: '1000000' })
      const sent = await op.submit(lost, 'transfer', assertion(old.ownerTx, K1))
      expect(await refusal(landed(lost, Promise.resolve(sent)))).toContain('OWNER_TX_REVERTS')
      expect([await sends(), await usdc(lost.address as Address)]).toEqual([before, held])

      // With the change: the address is still the one K1 derives, K3 approves, K1 is refused before any prompt.
      on = true
      expect(op.account(by(lost, K3), { readOnly: true }).live.safe).toBe(lost.address as Address)
      expect(await refusal(op.prepareTransfer(lost, { to: SINK, amountUsdc: '1000000' }))).toBe('SIGNER_NOT_OWNER')
      await withdraw(lost, K3)
      // RC-06 after a recovery: the new passkey adds a signer, removes it and removes the file while another method stays.
      await addWallet(lost, K3)
      expect(await owners(lost.address)).toEqual([wallet.address, P3])
      await removeFile(lost, K3)
      // RCS-16: K1 is found and added again: it is its own proxy now, which the relayer creates, and it withdraws.
      const P1 = passkeyOwner(K1.x, K1.y).address
      const nonce1 = 'fork-nonce-613-again-xxxx'
      const at = new Date().toISOString()
      const text = backupOwnerChallenge({ account: lost.address as Address, backup: P1, nonce: nonce1, issuedAt: at })
      const again = { kind: 'passkey' as const, address: P1, message: text, signature: encodeWebAuthnSignature(K1.assert(passkeyProofChallenge(text))), passkey: words(K1) }
      const add = await op.prepareBackupOwner(by(lost, K3), { backup: P1, nonce: nonce1, issuedAt: at, proof: again })
      expect(await mining(f, op.submitBackupOwner(by(lost, K3), { ...assertion(add, K3), namedBackup: P1 } as never))).toMatchObject({ state: 'done' })
      expect(await owners(lost.address)).toEqual([P1, wallet.address, P3])
      await withdraw(lost, K1)
      expect(op.account(lost).acc.ctx).toEqual(lost)
    },
    LONG,
  )
})

describe.skipIf(!RUN)('the approving signer on a Monad fork, before and after the passkey factory (#613)', () => {
  let f: Fork
  let safe: Address
  let relay: GuardianRelay
  let sent = 0
  const chainId = 143
  const account = (k: SoftwarePasskey) => ({ accountKey: 'fork-monad', safe, webauthn: K1, approver: { x: k.x, y: k.y } })

  beforeAll(async () => {
    f = await fork('monad', chainId)
    const call = createProxyCall(accountSetup([SHARED, P2], 0x613n, webAuthnSigner(K1.x, K1.y, monadRegistry), monadRegistry, [], file.address), monadRegistry)
    safe = counterfactualAddress(accountSetup([SHARED, P2], 0x613n, webAuthnSigner(K1.x, K1.y, monadRegistry), monadRegistry, [], file.address), monadRegistry)
    expect((await f.relayer.send(call)).receipt.status).toBe('success')
    relay = new GuardianRelay({
      chainId,
      registry: monadRegistry,
      client: f.pc,
      relayer: () => f.relayer.address,
      send: (tx) => {
        sent++
        return f.relayer.send(tx)
      },
    })
  }, LONG)
  afterAll(async () => f?.stop())

  test(
    'RCS-03: no factory: K2 is refused at the prepare with its reason and nothing is sent; K1 is not. With it replayed, K2 signs',
    async () => {
      const code = ((await f.pc.getCode({ address: SIGNER_FACTORY })) ?? '0x') as Hex
      const plan = planFactory(factorySpec(), code)
      if (!plan.deployed) {
        expect(await refusal(relay.prepareRemove(account(K2), { guardian: file.address }))).toBe('SIGNER_FACTORY_MISSING')
        expect(sent).toBe(0)
        for (const step of plan.steps) expect((await f.relayer.send({ to: step.to, data: step.data })).receipt.status).toBe('success')
      } else console.log('[fork] the factory is on Monad already: the refusal without it is not shown here')
      expect((await relay.prepareRemove(account(K1), { guardian: file.address })).action).toBe('remove')
      const p = await relay.prepareRemove(account(K2), { guardian: file.address })
      expect(await relay.submit(account(K2), 'remove', assertion(p, K2))).toMatchObject({ state: 'done', status: { guardians: [] } })
      // createSigner, then the removal.
      expect(sent).toBe(2)
    },
    LONG,
  )
})

describe.skipIf(!RUN)('the approving signer on an Ethereum fork: money home and ETH converted (#613)', () => {
  let f: Fork
  let bo: BridgeOut
  const ctx = context([SHARED, P2], BigInt(Date.now()) + 7n)
  /** The home's owners on Base, as the operator there would read them. */
  let onBase: Address[] = [SHARED, P2]
  const fetcher: Fetch = async (url) => {
    // Across's quote, made here: 0.1 USDC under the amount, for the block the fork is at.
    const amount = BigInt(new URL(url).searchParams.get('amount') ?? '0')
    const at = Number((await f.pc.getBlock()).timestamp)
    const fee = 100_000n
    return Response.json({ outputAmount: String(amount - fee), totalRelayFee: { total: String(fee) }, exclusiveRelayer: `0x${'0'.repeat(40)}`, timestamp: String(at - 30), fillDeadline: String(at + 4 * 3600), exclusivityDeadline: 0, estimatedFillTimeSec: 2, isAmountTooLow: false, spokePoolAddress: ACROSS_SPOKE_POOL })
  }

  beforeAll(async () => {
    f = await fork('l1', 1)
    await catchUpClock(f.lab)
    bo = new BridgeOut(f.pc, f.relayer, mkdtempSync(join(tmpdir(), 'mamoru-approving-l1-')), fetcher, Date.now, undefined, () => true)
    bo.approverOf = (c) => ({ creation: K1, key: c.approver ? { x: BigInt(c.approver.x), y: BigInt(c.approver.y) } : K1 })
    bo.homeOwnersNow = async () => onBase
  }, LONG)
  afterAll(async () => f?.stop())

  test(
    'RCS-04: K2 converts from an account with no code there (deployed, proxy created, swapped) and moves the USDC home; an unknown key is refused; K1 converts too',
    async () => {
      const ETH = 10n ** 17n
      const sends = () => f.pc.getTransactionCount({ address: f.relayer.address })
      await f.lab.setBalance(ctx.address as Address, ETH)
      const before = await sends()
      // RCS-65: the Safe has no code here, so it would start with K1; the home was recovered to another passkey. What K1
      // signed before that is not sent, and nobody approves here from then on.
      const early = await bo.prepareConvert(ctx)
      onBase = [passkeyOwner(K4.x, K4.y).address]
      expect(await refusal(bo.submitConvert(ctx, assertion(early as never, K1)))).toBe('SIGNER_NOT_OWNER')
      for (const k of [K1, K2, K4]) expect(await refusal(bo.prepareConvert(by(ctx, k)))).toBe('SIGNER_NOT_OWNER')
      expect(await sends()).toBe(before)
      onBase = [SHARED, P2]
      const wrong = await bo.prepareConvert(ctx)
      expect(await refusal(bo.submitConvert(by(ctx, K4), assertion(wrong as never, K4)))).toBe('SIGNER_NOT_OWNER')
      expect(await refusal(bo.prepareConvert(by(ctx, K4)))).toBe('SIGNER_NOT_OWNER')
      expect(await sends()).toBe(before)
      const p = await bo.prepareConvert(by(ctx, K2))
      expect((await bo.submitConvert(by(ctx, K2), assertion(p as never, K2))).convert).toMatchObject({ state: 'done' })
      expect((await sends()) - before).toBe(3)
      await f.lab.setBalance(ctx.address as Address, ETH)
      const q = await bo.prepareConvert(ctx)
      expect((await bo.submitConvert(ctx, assertion(q as never, K1))).convert).toMatchObject({ state: 'done' })
      expect((await sends()) - before).toBe(4)
      // The USDC of both conversions goes home, approved by K2: one transaction, and none of it is left here.
      const held = () => f.pc.readContract({ address: address('USDC', ethereumRegistry), abi: erc20Abi, functionName: 'balanceOf', args: [ctx.address as Address] })
      expect(await held()).toBeGreaterThan(0n)
      const home = await bo.prepare(by(ctx, K2))
      expect(await refusal(bo.submit(by(ctx, K2), assertion(home as never, K1)))).toBe('BAD_SIGNATURE')
      const again = await bo.prepare(by(ctx, K2))
      expect((await bo.submit(by(ctx, K2), assertion(again as never, K2))).route).toMatchObject({ state: 'deposited' })
      expect((await sends()) - before).toBe(5)
      expect(await held()).toBe(0n)
    },
    LONG,
  )

  test(
    'the signature check of a proxy against the one of the shared signer, which stands in for it in a gas estimate',
    async () => {
      // The Safe is there after the test above, with both as owners. Same hash, same blob size: only the signer differs.
      const data = '0x5a7e0613' as Hex
      const hash = keccak256(data)
      const check = parseAbi(['function checkSignatures(bytes32 dataHash, bytes data, bytes signatures) view'])
      const gas = (k: SoftwarePasskey, signer: Address) =>
        f.pc.estimateGas({ account: f.relayer.address, to: ctx.address as Address, data: encodeFunctionData({ abi: check, functionName: 'checkSignatures', args: [hash, data, passkeySafeSignature(signer, browserWebAuthnParts(assertion({ prepareId: 'x', safeTxHash: hash }, k), hash))] }) })
      const [shared, proxy] = [await gas(K1, SHARED), await gas(K2, P2)]
      console.log(`[fork] checkSignatures: ${shared} gas by the shared signer, ${proxy} by a proxy`)
      const over = proxy > shared ? proxy - shared : 0n
      // Under the fifth that is added to every estimate, on the smallest limit that is ever signed.
      expect(over).toBeLessThan(USEROP_VERIFY_GAS / 10n)
    },
    LONG,
  )
})
