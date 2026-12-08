// otto/mamoru#493: the backup owner added on a Base fork through the passkey signing path production uses. The passkey is
// the software authenticator (packages/scenarios/webauthn): it returns what a browser returns (authenticatorData,
// clientDataJSON, a DER signature), which goes through `browserOwnerSignature`, the same conversion the operator applies to
// a browser assertion, and `verifyOwnerSignature`, its pre-send check; then execTransaction on the fork, where
// SafeWebAuthnSharedSigner verifies it.
//
// Two Safes of the same passkey stand for two chains (one anvil, so both are chain 8453): the second one's send fails the
// first time, then the plan is made again from the chain and finishes it.
//
// Not part of `bun test` by default (needs anvil and a Base RPC). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_BACKUP_OWNER_FORK=1 bun test packages/account/backup-owner/backup-owner.fork.test.ts
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), through the loopback fork proxy (never in argv). Nothing is
// broadcast anywhere but the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPublicClient, createWalletClient, getAddress, http, parseEventLogs, zeroAddress, type Hex, type PublicClient, type WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { base } from 'viem/chains'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry, safeAbi, safeProxyFactoryAbi } from '@mamoru/registry'
import { startForkProxy, type ForkProxy } from '../../scenarios/proxy/index.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../scenarios/fork/anvil.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../scenarios/webauthn/index.ts'
import { browserOwnerSignature, verifyOwnerSignature } from '../live/index.ts'
import { accountSetup, counterfactualAddress } from '../recovery/index.ts'
import { createProxyCall, execTransactionData, signSafeTx, webAuthnSigner, type SafeTx } from '../safe/index.ts'
import { backupOwnerChallenge, followerState, GUARD_STORAGE_SLOT, isRemoveOwnerOnly, ownerReport, planBackupOwner, planRemoveOwner, readSafe, runBackupPlan, verifyBackupProof, type BackupDeps, type SafeTarget } from './index.ts'

const RUN = process.env.MAMORU_BACKUP_OWNER_FORK === '1'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const LONG = 300_000

/** DER for (r, s), as a browser's AuthenticatorAssertionResponse.signature carries it. */
function der(r: bigint, s: bigint): Uint8Array {
  const int = (v: bigint) => {
    let b = Buffer.from(v.toString(16).padStart(64, '0'), 'hex')
    while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1)
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    return Buffer.concat([Buffer.from([0x02, b.length]), b])
  }
  const body = Buffer.concat([int(r), int(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}
const b64url = (b: Uint8Array | string) => Buffer.from(b).toString('base64url')

/** What signOwnerTx returns in a browser, from the software authenticator. */
function browserAssertion(passkey: SoftwarePasskey, safeTxHash: Hex): OwnerSignature {
  const a = passkey.assert(safeTxHash)
  return { prepareId: 'fork', authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }
}

describe.skipIf(!RUN)('backup owner on a Base fork (#493)', () => {
  let proxy: ForkProxy
  let proc: ReturnType<typeof Bun.spawn>
  let pc: PublicClient
  let wc: WalletClient
  let relayer: Address
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const backupKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
  const targets: SafeTarget[] = []

  beforeAll(async () => {
    if (!process.env.BASE_FORK_RPC_URL) process.env.BASE_FORK_RPC_URL = 'https://mainnet.base.org'
    proxy = startForkProxy('BASE_FORK_RPC_URL')
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
    const port = s.port as number
    s.stop(true)
    const argv = ['--fork-url', proxy.url, '--chain-id', '8453', '--host', '127.0.0.1', '--port', String(port), '--silent']
    assertNoKeyInArgv(argv, ['BASE_FORK_RPC_URL'])
    const bin = Bun.which('anvil')
    if (!bin) throw new Error('anvil is not on PATH')
    proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
    const url = `http://127.0.0.1:${port}/`
    pc = createPublicClient({ chain: base, transport: http(url) }) as PublicClient
    for (const deadline = Date.now() + 120_000; ; ) {
      if ((await pc.getChainId().catch(() => 0)) === 8453) break
      if (Date.now() > deadline) throw new Error('anvil did not start')
      await Bun.sleep(250)
    }
    const [first] = (await pc.request({ method: 'eth_accounts' } as never)) as Address[]
    if (!first) throw new Error('anvil has no unlocked account')
    relayer = first
    wc = createWalletClient({ chain: base, transport: http(url), account: relayer! })
    // Two Safes of the passkey, the way accounts are created: SafeWebAuthnSharedSigner the one owner, threshold 1.
    for (const [i, role] of (['home', 'remote'] as const).entries()) {
      const setup = accountSetup([SIGNER], 0xb0b0n + BigInt(i), webAuthnSigner(passkey.x, passkey.y))
      const call = createProxyCall(setup)
      const hash = await wc.sendTransaction({ to: call.to, data: call.data, account: relayer!, chain: base })
      const receipt = await pc.waitForTransactionReceipt({ hash })
      const [created] = parseEventLogs({ abi: safeProxyFactoryAbi, logs: receipt.logs, eventName: 'ProxyCreation' })
      expect(getAddress(created!.args.proxy)).toBe(counterfactualAddress(setup))
      targets.push({ chainId: 8453, safe: getAddress(created!.args.proxy), role })
    }
  }, LONG)

  afterAll(async () => {
    proc?.kill()
    await proc?.exited
    proxy?.stop()
  })

  test(
    'the passkey adds the backup on both Safes, the second after a failed send; then either owner signs alone',
    async () => {
      const reads0 = await Promise.all(targets.map((t) => readSafe(pc as never, t.safe)))
      for (const r of reads0) expect(r).toMatchObject({ kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 0n, guard: zeroAddress })
      expect(ownerReport(targets, reads0).meetsInvariant).toBe(false)
      // No guard on a Safe created this way (Safe 1.4.1 setup cannot set one; nothing in the account's setup does).
      expect(await pc.getStorageAt({ address: targets[0]!.safe, slot: GUARD_STORAGE_SLOT })).toBe(`0x${'0'.repeat(64)}`)

      // The backup proves it holds its key (here a wallet; a recovery file signs the same text).
      const nonce = 'fork-nonce-0001'
      const issuedAt = new Date().toISOString()
      const message = backupOwnerChallenge({ account: targets[0]!.safe, backup: backupKey.address, nonce, issuedAt })
      const backup = await verifyBackupProof({ kind: 'wallet', address: backupKey.address, message, signature: await backupKey.signMessage({ message }) }, { account: targets[0]!.safe, nonce, issuedAt })

      let failRemote = true
      const deps: BackupDeps = {
        sign: async (step) => {
          const sig = browserOwnerSignature(browserAssertion(passkey, step.safeTxHash), step.safeTxHash)
          expect(await verifyOwnerSignature(sig, step.safeTxHash, passkey)).toBe(true)
          return sig
        },
        submit: async (step, signature) => {
          if (step.target.role === 'remote' && failRemote) {
            failRemote = false
            throw new Error('relayer unavailable')
          }
          const hash = await wc.sendTransaction({ to: step.target.safe, data: execTransactionData(step.tx, signature), account: relayer!, chain: base })
          const receipt = await pc.waitForTransactionReceipt({ hash })
          if (receipt.status !== 'success' || !parseEventLogs({ abi: safeAbi, logs: receipt.logs, eventName: 'ExecutionSuccess' }).length) throw new Error(`execTransaction ${hash} failed`)
          return hash
        },
        reread: (t) => readSafe(pc as never, t.safe),
      }

      const first = await runBackupPlan(planBackupOwner(targets, reads0, backup), deps)
      expect(first.outcomes.map((o) => o.state)).toEqual(['done', 'failed'])
      expect(first.report.consistent).toBe(false)
      expect(first.report.meetsInvariant).toBe(false)

      const reads1 = await Promise.all(targets.map((t) => readSafe(pc as never, t.safe)))
      const second = await runBackupPlan(planBackupOwner(targets, reads1, backup), deps)
      expect(second.outcomes.map((o) => o.state)).toEqual(['present', 'done'])
      expect(second.complete).toBe(true)
      expect(second.report.meetsInvariant).toBe(true)
      expect(second.report.consistent).toBe(true)
      for (const c of second.report.chains) expect(c.read).toMatchObject({ kind: 'safe', owners: [backupKey.address, SIGNER], threshold: 1n })

      // Either owner alone still moves the Safe (threshold 1): the backup sends 1 wei out, then the passkey does.
      const home = targets[0]!.safe
      await pc.request({ method: 'anvil_setBalance', params: [home, '0x10'] } as never)
      const send = (nonce: bigint): SafeTx => ({ to: relayer!, value: 1n, data: '0x', operation: 0, nonce })
      const byBackup = send(1n)
      const h1 = await wc.sendTransaction({ to: home, data: execTransactionData(byBackup, await signSafeTx(backupKey, home, 8453, byBackup)), account: relayer!, chain: base })
      expect((await pc.waitForTransactionReceipt({ hash: h1 })).status).toBe('success')
      const byPasskey = send(2n)
      const hash = (await pc.readContract({ address: home, abi: safeAbi, functionName: 'getTransactionHash', args: [byPasskey.to, 1n, '0x', 0, 0n, 0n, 0n, zeroAddress, zeroAddress, 2n] })) as Hex
      const h2 = await wc.sendTransaction({ to: home, data: execTransactionData(byPasskey, browserOwnerSignature(browserAssertion(passkey, hash), hash)), account: relayer!, chain: base })
      expect((await pc.waitForTransactionReceipt({ hash: h2 })).status).toBe('success')
      expect(await pc.getBalance({ address: home })).toBe(14n)
    },
    LONG,
  )

  test(
    'otto/mamoru#594: the passkey removes the backup on the home, the other Safe follows by the same removal; the passkey cannot remove itself',
    async () => {
      const [home, other] = targets as [SafeTarget, SafeTarget]
      const r0 = await readSafe(pc as never, home.safe)
      if (r0.kind !== 'safe') throw new Error('no home')
      expect(r0.owners).toEqual([backupKey.address, SIGNER])
      expect(planRemoveOwner(home, r0, SIGNER)).toMatchObject({ kind: 'blocked', reason: 'PASSKEY_SIGNER' })
      const removeOn = async (t: SafeTarget) => {
        const r = await readSafe(pc as never, t.safe)
        const step = planRemoveOwner(t, r, backupKey.address)
        if (step.kind !== 'remove') throw new Error(`expected a removal, got ${JSON.stringify(step)}`)
        expect(isRemoveOwnerOnly(step.tx, t.safe, step.prev, backupKey.address)).toBe(true)
        const sig = browserOwnerSignature(browserAssertion(passkey, step.safeTxHash), step.safeTxHash)
        expect(await verifyOwnerSignature(sig, step.safeTxHash, passkey)).toBe(true)
        const hash = await wc.sendTransaction({ to: t.safe, data: execTransactionData(step.tx, sig), account: relayer!, chain: base })
        expect((await pc.waitForTransactionReceipt({ hash })).status).toBe('success')
        return step.expectedOwners
      }
      expect(await removeOn(home)).toEqual([SIGNER])
      const h1 = await readSafe(pc as never, home.safe)
      if (h1.kind !== 'safe') throw new Error('no home')
      expect(h1.owners).toEqual([SIGNER])
      // The other Safe is one removal behind the home: exactly that one.
      expect(followerState(await readSafe(pc as never, other.safe), h1.owners)).toEqual({ state: 'behind-remove', remove: backupKey.address })
      expect(await removeOn(other)).toEqual([SIGNER])
      expect(followerState(await readSafe(pc as never, other.safe), h1.owners)).toEqual({ state: 'in-sync' })
      // The removed key no longer signs.
      await pc.request({ method: 'anvil_setBalance', params: [home.safe, '0x10'] } as never)
      const n = (h1 as { nonce: bigint }).nonce
      const out: SafeTx = { to: relayer!, value: 1n, data: '0x', operation: 0, nonce: n }
      await expect(pc.call({ account: relayer!, to: home.safe, data: execTransactionData(out, await signSafeTx(backupKey, home.safe, 8453, out)) })).rejects.toThrow()
    },
    LONG,
  )
})
