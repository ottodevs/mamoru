// otto/mamoru#508: the V4 remote's guardian on the remote's chain (remote-guardian.ts), on reads and sends answered by a
// fake node. The same functions against the deployed contracts on a Monad fork: remote-guardian-fork.test.ts.
import { describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, monadRegistry } from '@mamoru/registry'
import { oneAuthV4Deployment, V4_DOMAIN_BY_CHAIN } from '@mamoru/policy'
import { RECOVERY_MODULE, type GuardianRead } from '@mamoru/account/guardian'
import { v4RemoteGuardianDeploy, v4RemoteGuardianExec, v4RemoteGuardianHash } from '@mamoru/account/guardian/remote'
import { webAuthnSigner } from '@mamoru/account/safe'
import { ownerStateOf, v4Remote } from '@mamoru/account/one-auth'
import { prepareRemoteGuardian, remoteGuardianAtProvision, remoteGuardianHeld, RemoteGuardianError, sameGuardians, submitRemoteGuardian, type RemoteGuardianPorts, type RemoteGuardianSignature } from '../src/remote-guardian.ts'

const reg = monadRegistry
const SIGNER = address('SafeWebAuthnSharedSigner', reg)
const FILE = getAddress('0x00000000000000000000000000000000000f11e0') as Address
const SIG = `0x${'ab'.repeat(300)}` as Hex
const w = webAuthnSigner(0x1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00n, 0x0a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeffn, reg)
const remote = v4Remote({ home: '0x0000000000000000000000000000000000A11CE0', owners: ownerStateOf([SIGNER], w, reg), domain: V4_DOMAIN_BY_CHAIN[143]!, homeDomain: V4_DOMAIN_BY_CHAIN[8453]!, sessionKey: '0x00000000000000000000000000000000005e55e5', capUsd: 1_000_000_000n, deployment: oneAuthV4Deployment(reg)!, registry: reg })
const t = { remote, owners: [SIGNER], guardians: [FILE], registry: reg }

const safe = (over: Partial<Extract<GuardianRead, { kind: 'safe' }>> = {}): GuardianRead => ({
  kind: 'safe',
  owners: [SIGNER],
  threshold: 1n,
  nonce: 0n,
  modules: [address('Safe7579', reg)],
  moreModules: false,
  guard: '0x0000000000000000000000000000000000000000',
  module: RECOVERY_MODULE,
  recoveryModulesOn: over.moduleEnabled ? [RECOVERY_MODULE] : [],
  moduleEnabled: false,
  guardians: [],
  guardianThreshold: 0n,
  recoveryNonce: 0n,
  request: null,
  requests: over.request ? [{ ...over.request, module: RECOVERY_MODULE }] : [],
  ...over,
})
const held = safe({ nonce: 1n, modules: [RECOVERY_MODULE, address('Safe7579', reg)], moduleEnabled: true, guardians: [FILE], guardianThreshold: 1n })

/** A node: `reads` answered in order (the last one repeats); preflights and sends recorded; a send moves the chain to `after`. */
function ports(reads: GuardianRead[], o: { preflightFails?: boolean; sendStatus?: 'success' | 'reverted'; after?: GuardianRead; disk?: 'full' } = {}) {
  const queue = [...reads]
  const preflights: { to: Address; data: Hex }[] = []
  const sends: { to: Address; data: Hex }[] = []
  /** What had been sent when each was announced, and its nonce. */
  const sending: [number, bigint][] = []
  let sent = false
  const p: RemoteGuardianPorts = {
    sending: (nonce) => {
      if (o.disk === 'full') throw new Error('ENOSPC')
      sending.push([sends.length, nonce])
    },
    read: async () => (sent && o.after ? o.after : queue.length > 1 ? queue.shift()! : queue[0]!),
    preflight: async (call) => {
      preflights.push(call)
      if (o.preflightFails) throw new Error('execution reverted: GS026')
    },
    send: async (call) => {
      sends.push(call)
      sent = true
      return { hash: `0x${'77'.repeat(32)}`, status: o.sendStatus ?? 'success' }
    },
  }
  return { p, preflights, sends, sending }
}
const code = (e: unknown) => (e instanceof RemoteGuardianError ? e.code : String(e))
const keptSig: RemoteGuardianSignature = { guardian: FILE, remote: remote.address, signature: SIG, at: '' }

describe('remote guardian, remote side (#508)', () => {
  test('prepare: not deployed asks for the nonce-0 presign; bare asks for the setup at its nonce; held and blocked carry nothing', async () => {
    const none = await prepareRemoteGuardian(t, ports([{ kind: 'none' }]).p)
    expect(none).toMatchObject({ chainId: 143, remote: remote.address, guardian: FILE, step: 'presign', tx: { nonce: '0', value: '0' }, safeTxHash: v4RemoteGuardianHash(remote, [SIGNER], FILE, reg) })
    expect(none.signed).toBeUndefined()
    expect((await prepareRemoteGuardian(t, ports([{ kind: 'none' }]).p, keptSig)).signed).toBe(true)
    expect(await prepareRemoteGuardian(t, ports([safe({ nonce: 2n })]).p)).toMatchObject({ step: 'setup', tx: { nonce: '2' } })
    const h = await prepareRemoteGuardian(t, ports([held]).p)
    expect(h).toMatchObject({ step: 'present' })
    expect(h.tx).toBeUndefined()
    expect(await prepareRemoteGuardian(t, ports([{ ...held, owners: [FILE] } as GuardianRead]).p)).toMatchObject({ step: 'blocked' })
    expect(await prepareRemoteGuardian(t, ports([{ ...held, requests: [{ module: RECOVERY_MODULE, approvals: 1n, newThreshold: 1n, executeAfter: 9n, newOwners: [SIGNER] }] } as GuardianRead]).p)).toMatchObject({ step: 'blocked', reason: 'RECOVERY_PENDING' })
    expect(await prepareRemoteGuardian(t, ports([{ kind: 'unread', error: 'x' }]).p).catch(code)).toBe('REMOTE_GUARDIAN_UNREADABLE')
  })

  test('submit, not deployed: an eth_call of the deploy with the signature, then the signature is kept; nothing is sent', async () => {
    const n = ports([{ kind: 'none' }])
    const r = await submitRemoteGuardian(t, SIG, n.p)
    expect(n.preflights).toEqual([v4RemoteGuardianDeploy(remote, [SIGNER], FILE, SIG, reg)])
    expect(n.sends).toHaveLength(0)
    expect(r.keep).toMatchObject({ guardian: FILE, remote: remote.address, signature: SIG })
    expect(r.view).toMatchObject({ step: 'presign', signed: true })
    // A signature the eth_call refuses is not kept.
    expect(await submitRemoteGuardian(t, SIG, ports([{ kind: 'none' }], { preflightFails: true }).p).catch(code)).toBe('REMOTE_GUARDIAN_BAD_SIGNATURE')
    expect(await submitRemoteGuardian(t, '0x12', ports([{ kind: 'none' }]).p).catch(code)).toBe('REMOTE_GUARDIAN_BAD_SIGNATURE')
  })

  test('submit, deployed: the setup at its nonce, eth_call then sent; already held or blocked: refused, nothing sent', async () => {
    const d = ports([safe({ nonce: 2n })], { after: held })
    const r = await submitRemoteGuardian(t, SIG, d.p)
    expect(d.sends).toHaveLength(1)
    expect(d.sends[0]!.to).toBe(remote.address)
    expect(r.keep).toBeUndefined()
    expect(r.txHash).toBeDefined()
    expect(r.view.step).toBe('present')
    expect(await submitRemoteGuardian(t, SIG, ports([safe({ nonce: 2n })], { sendStatus: 'reverted' }).p).catch(code)).toBe('REMOTE_GUARDIAN_SEND_FAILED')
    const h = ports([held])
    expect(await submitRemoteGuardian(t, SIG, h.p).catch(code)).toBe('REMOTE_GUARDIAN_BLOCKED')
    expect(h.preflights.length + h.sends.length).toBe(0)
  })

  test('provision: held passes; not deployed without a kept signature is refused and nothing is deployed', async () => {
    expect(await remoteGuardianAtProvision(t, ports([held]).p, undefined)).toEqual({})
    const n = ports([{ kind: 'none' }])
    expect(await remoteGuardianAtProvision(t, n.p, undefined).catch(code)).toBe('REMOTE_GUARDIAN_UNSIGNED')
    expect(n.sends).toHaveLength(0)
    // A signature kept for another guardian or another remote does not count.
    expect(await remoteGuardianAtProvision(t, ports([{ kind: 'none' }]).p, { ...keptSig, guardian: getAddress('0x00000000000000000000000000000000000f11e1') }).catch(code)).toBe('REMOTE_GUARDIAN_UNSIGNED')
    expect(await remoteGuardianAtProvision(t, ports([{ kind: 'none' }]).p, { ...keptSig, remote: getAddress('0x00000000000000000000000000000000000f11e1') }).catch(code)).toBe('REMOTE_GUARDIAN_UNSIGNED')
  })

  test('provision: deployed with the kept signature in one call (eth_call first), then read held; a bare nonce-0 one gets the exec', async () => {
    const n = ports([{ kind: 'none' }], { after: held })
    const r = await remoteGuardianAtProvision(t, n.p, keptSig)
    expect(r.deployedBy).toBe('guardian-deploy')
    expect(n.preflights).toEqual([v4RemoteGuardianDeploy(remote, [SIGNER], FILE, SIG, reg)])
    expect(n.sends).toEqual([v4RemoteGuardianDeploy(remote, [SIGNER], FILE, SIG, reg)])
    const b = ports([safe()], { after: held })
    expect((await remoteGuardianAtProvision(t, b.p, keptSig)).deployedBy).toBeUndefined()
    expect(b.sends).toEqual([v4RemoteGuardianExec(remote, [SIGNER], FILE, SIG, reg)])
  })

  test('provision refuses: a preflight that fails (sends nothing), a remote whose nonce moved, a send that leaves it without the guardian', async () => {
    const f = ports([{ kind: 'none' }], { preflightFails: true })
    expect(await remoteGuardianAtProvision(t, f.p, keptSig).catch(code)).toBe('REMOTE_GUARDIAN_MISSING')
    expect(f.sends).toHaveLength(0)
    expect(await remoteGuardianAtProvision(t, ports([safe({ nonce: 1n })]).p, keptSig).catch(code)).toBe('REMOTE_GUARDIAN_MISSING')
    expect(await remoteGuardianAtProvision(t, ports([{ kind: 'none' }], { after: safe({ nonce: 1n }) }).p, keptSig).catch(code)).toBe('REMOTE_GUARDIAN_MISSING')
    expect(await remoteGuardianAtProvision(t, ports([{ kind: 'none' }], { sendStatus: 'reverted' }).p, keptSig).catch(code)).toBe('REMOTE_GUARDIAN_SEND_FAILED')
    expect(await remoteGuardianAtProvision(t, ports([{ kind: 'unread', error: 'x' }]).p, keptSig).catch(code)).toBe('REMOTE_GUARDIAN_UNREADABLE')
  })

  // otto/mamoru#613 (RC-14): what is sent there is on the list of that Safe before it goes.
  test('it is said right before each send, with the nonce that it spends; where that is not kept nothing goes', async () => {
    const sets = (o: Parameters<typeof ports>[1]) => {
      const [d, n, b] = [ports([safe({ nonce: 2n })], o), ports([{ kind: 'none' }], o), ports([safe()], o)]
      return [[d, submitRemoteGuardian(t, SIG, d.p)], [n, remoteGuardianAtProvision(t, n.p, keptSig)], [b, remoteGuardianAtProvision(t, b.p, keptSig)]] as const
    }
    const nonces = [2n, 0n, 0n]
    for (const [i, [p, done]] of sets({ after: held }).entries()) {
      await done
      expect([i, p.sending, p.sends.length]).toEqual([i, [[0, nonces[i]!]], 1])
    }
    for (const [i, [p, done]] of sets({ disk: 'full' }).entries()) expect([i, await done.then(() => 'OK', (e: Error) => e.message), p.sends.length]).toEqual([i, 'ENOSPC', 0])
    // One that is only kept is not sent.
    const kept = ports([{ kind: 'none' }])
    await submitRemoteGuardian(t, SIG, kept.p)
    expect(kept.sending).toEqual([])
  })

  test('the same guardians, however each list writes and orders them', () => {
    const [a, b] = [`0x5A7E${'aB'.repeat(18)}`, `0x5a7e${'cd'.repeat(18)}`]
    expect([sameGuardians([a, b], [b, a.toLowerCase()]), sameGuardians([a], [a, b]), sameGuardians([a], [b])]).toEqual([true, false, false])
  })

  test('held: the bridge rule on a fresh read', async () => {
    expect(await remoteGuardianHeld(t, ports([held]).p)).toBe('held')
    expect(await remoteGuardianHeld(t, ports([safe()]).p)).toBe('missing')
    expect(await remoteGuardianHeld(t, ports([{ kind: 'none' }]).p)).toBe('missing')
    expect(await remoteGuardianHeld(t, ports([{ kind: 'unread', error: 'x' }]).p)).toBe('unknown')
    expect(await remoteGuardianHeld(t, ports([{ ...held, owners: [FILE] } as GuardianRead]).p)).toBe('missing')
  })
})
