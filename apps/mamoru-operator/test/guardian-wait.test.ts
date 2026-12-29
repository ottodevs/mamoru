import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, pad, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, multiSendCallOnlyAbi, safeAbi, type Registry } from '@mamoru/registry'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, recoveryTypedData, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GuardianRelay } from '../src/guardian.ts'
import { GuardianRecoveryRelay, type RecoveryRecord } from '../src/guardian-recovery.ts'
import { approve, coordinates } from './recovery-fork-world.ts'

// otto/mamoru#615: the relays on accounts of either recovery module, against a node that keeps each module's own state and
// runs the calls it is sent. The same on forks: guardian-wait-fork.test.ts.

const DAY = 86_400
const LONG: Address = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'
const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE7579 = address('Safe7579', baseRegistry)
const SENTINEL = '0x0000000000000000000000000000000000000001' as Address
const live = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const owner = recoveryPasskeyOwner(fresh.x, fresh.y)
const file = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const later: Registry = { ...baseRegistry, recoveryModules: baseRegistry.recoveryModules.map(({ setUp: _, ...m }) => (m.address === LONG ? { ...m, setUp: true as const } : m)) }
const T0 = Date.parse('2026-12-29T10:00:00Z')

type Held = { guardians: Address[]; threshold: bigint; nonce: bigint; request: { newOwners: Address[]; executeAfter: bigint } | null }

function world(o: { on?: Address[]; held?: Partial<Record<Address, Partial<Held>>>; registry?: Registry; codeOf?: (a: Address) => Hex | undefined } = {}) {
  const registry = o.registry ?? later
  const empty = (): Held => ({ guardians: [], threshold: 0n, nonce: 0n, request: null })
  const chain = { owners: [SIGNER, getAddress(`0x${'0b'.repeat(20)}`) as Address], nonce: 3n, modules: [...(o.on ?? [RECOVERY_MODULE]), SAFE7579], held: new Map<Address, Held>([RECOVERY_MODULE, LONG].map((m) => [m, { ...empty(), ...o.held?.[m] }])) }
  const asked: string[] = []
  const codes: Address[] = []
  const client = {
    getCode: async ({ address: a }: { address: Address }) => {
      const code = (o.codeOf ?? recoveryModuleCode)(a)
      if (recoveryModuleCode(a)) codes.push(a)
      return code ?? '0x6080'
    },
    readContract: async ({ address: a, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      asked.push(functionName)
      const held = chain.held.get(getAddress(a) as Address)
      switch (functionName) {
        case 'getOwners': return chain.owners
        case 'getThreshold': return 1n
        case 'nonce': return held ? held.nonce : chain.nonce
        case 'getModulesPaginated': return [chain.modules, SENTINEL]
        case 'getStorageAt': return pad('0x00', { size: 32 })
        case 'isModuleEnabled': return chain.modules.some((m) => isAddressEqual(m, args![0] as Address))
        case 'getGuardians': return held!.guardians
        case 'threshold': return held!.threshold
        case 'getRecoveryRequest': return held!.request ? { guardiansApprovalCount: 1n, newThreshold: 1n, ...held!.request } : { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
      }
      throw new Error(functionName)
    },
    call: async () => ({ data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: true }) }),
  } as unknown as PublicClient
  /** What one call from the Safe does. */
  const run = (to: Address, data: Hex) => {
    if (isAddressEqual(to, SAFE)) {
      const { functionName, args } = decodeFunctionData({ abi: safeAbi, data })
      if (functionName === 'enableModule') chain.modules.unshift(args[0] as Address)
      else if (functionName === 'disableModule') chain.modules = chain.modules.filter((m) => !isAddressEqual(m, args[1] as Address))
      else throw new Error(functionName)
      return
    }
    const held = chain.held.get(getAddress(to) as Address)!
    const { functionName, args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data })
    if (functionName === 'addGuardianWithThreshold') Object.assign(held, { guardians: [args[0], ...held.guardians], threshold: args[1] })
    else if (functionName === 'revokeGuardianWithThreshold') Object.assign(held, { guardians: held.guardians.filter((g) => !isAddressEqual(g, args[1] as Address)), threshold: args[2] })
    else if (functionName === 'cancelRecovery') held.request = null
    else throw new Error(functionName)
  }
  const sent: Address[] = []
  const send = async (tx: { to: Address; data: Hex }) => {
    sent.push(getAddress(tx.to) as Address)
    if (isAddressEqual(tx.to, SAFE)) {
      const exec = decodeFunctionData({ abi: safeAbi, data: tx.data })
      const [to, , data, operation] = exec.args as unknown as readonly [Address, bigint, Hex, number]
      if (operation === 0) run(to, data)
      else {
        const packed = (decodeFunctionData({ abi: multiSendCallOnlyAbi, data }).args[0] as string).slice(2)
        for (let i = 0; i < packed.length; ) {
          const size = Number(BigInt(`0x${packed.slice(i + 106, i + 170)}`)) * 2
          run(`0x${packed.slice(i + 2, i + 42)}`, `0x${packed.slice(i + 170, i + 170 + size)}`)
          i += 170 + size
        }
      }
      chain.nonce += 1n
    }
    return { hash: `0x${'ab'.repeat(32)}` as Hex, receipt: { status: 'success', logs: [] } as unknown as TransactionReceipt }
  }
  const deps = { chainId: 8453, registry, client, relayer: () => getAddress(`0x${'ee'.repeat(20)}`) as Address, now: () => T0, send, witnesses: () => 'none' as const }
  const recovery = new GuardianRecoveryRelay(deps)
  // The passkey factory's code-hash check needs its code (the fork tests run it); stubbed here.
  ;(recovery as unknown as { factoryReady: () => Promise<boolean> }).factoryReady = async () => true
  return { chain, asked, codes, sent, guardian: new GuardianRelay(deps), recovery }
}

const account = { accountKey: 'k', safe: SAFE, webauthn: webAuthnSigner(live.x, live.y, baseRegistry) }
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof BackupOwnerRefusal ? e.code : Promise.reject(e)))
const setUpBody = async () => {
  const [nonce, issuedAt] = ['n'.repeat(43), new Date(T0).toISOString()]
  const message = backupOwnerChallenge({ account: SAFE, backup: file.address, nonce, issuedAt })
  return { guardian: file.address, nonce, issuedAt, proof: { kind: 'recovery-file', address: file.address, message, signature: await file.signMessage({ message }) } }
}
const recoverBody = async (waitSeconds: number) => {
  const [nonce, issuedAt] = ['r'.repeat(43), new Date(T0).toISOString()]
  const message = recoveryRequestMessage({ domain: 'app.mamoru.lol', account: SAFE, guardian: file.address, newOwner: owner.address, chainIds: [8453], waitSeconds, nonce, issuedAt })
  return { guardian: file.address, newPasskey: coordinates(fresh), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: 'app.mamoru.lol' }
}
const holding = { guardians: [file.address as Address], threshold: 1n }
const waiting = { ...holding, nonce: 1n, request: { newOwners: [owner.address], executeAfter: BigInt(T0 / 1000 + 14 * DAY) } }

describe('the module an account has, and its wait (#615)', () => {
  test('the status says which module is on and its wait, read once from its code', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding } })
    for (let i = 0; i < 3; i++) expect(await w.guardian.status(account)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY, guardians: [file.address.toLowerCase()] })
    expect(w.codes).toEqual([LONG])
    expect(await world({ held: { [RECOVERY_MODULE]: holding } }).guardian.status(account)).toMatchObject({ module: RECOVERY_MODULE.toLowerCase(), waitSeconds: 7 * DAY })
  })

  test('a module whose code is not the pinned one: the status has no wait, and nothing is set up on it', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding }, codeOf: () => '0x6080' })
    expect(await w.guardian.status(account)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: null })
    expect(await code(world({ on: [], codeOf: () => '0x6080' }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_READ_UNAVAILABLE')
  })

  test('new set-ups go on the module the registry names, with its wait in the answer', async () => {
    for (const [registry, module, days] of [[baseRegistry, RECOVERY_MODULE, 7], [later, LONG, 14]] as const) {
      const w = world({ on: [], registry })
      const p = await w.guardian.prepareSetup(account, await setUpBody())
      expect(p).toMatchObject({ module, waitSeconds: days * DAY, guardians: [file.address], enables: true })
      expect(p.from).toBeUndefined()
      expect((await w.guardian.submit(account, 'setup', approve(live, p))).status).toMatchObject({ module: module.toLowerCase(), waitSeconds: days * DAY, guardians: [file.address.toLowerCase()] })
    }
  })
})

describe('a Safe with modules Mamoru did not turn on (#615)', () => {
  const stranger = getAddress(`0x${'d0'.repeat(20)}`) as Address

  test('a module that is not in the registry reaches the status: never read as "no recovery"', async () => {
    const s = await world({ on: [stranger] }).guardian.status(account)
    expect(s).toMatchObject({ moduleEnabled: false, request: null, moduleProblem: { code: 'UNKNOWN_MODULE', modules: [stranger.toLowerCase()] } })
    // Beside the account's own module too; and nothing is said of an account with only that one.
    expect(await world({ on: [stranger, RECOVERY_MODULE], held: { [RECOVERY_MODULE]: holding } }).guardian.status(account)).toMatchObject({ guardians: [file.address.toLowerCase()], moduleProblem: { modules: [stranger.toLowerCase()] } })
    expect(await world({ held: { [RECOVERY_MODULE]: holding } }).guardian.status(account)).not.toHaveProperty('moduleProblem')
  })

  test('the 14-day module turned on outside Mamoru, with a request: the status shows it, alone or beside the 7-day one', async () => {
    const request = { newOwners: [owner.address.toLowerCase()], newThreshold: '1', approvals: '1', executeAfter: waiting.request.executeAfter.toString() }
    expect(await world({ registry: baseRegistry, on: [LONG], held: { [LONG]: waiting } }).guardian.status(account)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY, request })
    const both = await world({ registry: baseRegistry, on: [RECOVERY_MODULE, LONG], held: { [RECOVERY_MODULE]: holding, [LONG]: waiting } }).guardian.status(account)
    expect(both).toMatchObject({ module: LONG.toLowerCase(), request, moduleProblem: { code: 'UNKNOWN_MODULE', modules: [] } })
  })
})

describe('moving from the 7-day module to the 14-day one', () => {
  test('one approval: the file changes module, the old one is off and empty', async () => {
    const w = world({ held: { [RECOVERY_MODULE]: holding } })
    const p = await w.guardian.prepareSetup(account, await setUpBody())
    expect(p).toMatchObject({ module: LONG, from: { module: RECOVERY_MODULE, prev: SENTINEL, guardians: [file.address] }, guardians: [file.address] })
    const done = await w.guardian.submit(account, 'setup', approve(live, p))
    expect(done.status).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY, guardians: [file.address.toLowerCase()], guardianThreshold: '1' })
    expect(w.sent).toEqual([SAFE])
    expect(w.chain.modules).toEqual([LONG, SAFE7579])
    expect(w.chain.held.get(RECOVERY_MODULE)).toMatchObject({ guardians: [], threshold: 0n })
    expect(await code(w.guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_PRESENT')
  })

  test('with today\'s registry nobody moves: the file is already there', async () => {
    expect(await code(world({ registry: baseRegistry, held: { [RECOVERY_MODULE]: holding } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_PRESENT')
  })

  test('not while a recovery waits, nor onto a module that already holds something for this Safe', async () => {
    expect(await code(world({ held: { [RECOVERY_MODULE]: waiting } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
    expect(await code(world({ held: { [RECOVERY_MODULE]: holding, [LONG]: { guardians: [getAddress(`0x${'0c'.repeat(20)}`) as Address], threshold: 1n } } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
  })
})

describe('a recovery on the 14-day module', () => {
  test('cancel and removal are sent to the module that is on', async () => {
    const w = world({ on: [LONG], held: { [LONG]: waiting } })
    const c = await w.guardian.prepareCancel(account)
    expect([c.module, c.tx.to]).toEqual([LONG, LONG])
    expect((await w.guardian.submit(account, 'cancel', approve(live, c))).status).toMatchObject({ request: null })
    const r = await w.guardian.prepareRemove(account, { guardian: file.address })
    expect([r.module, r.tx.to]).toEqual([LONG, LONG])
    expect((await w.guardian.submit(account, 'remove', approve(live, r))).status).toMatchObject({ guardians: [] })
  })

  test('with both modules on, a request on either one can be cancelled; no recovery starts there', async () => {
    const w = world({ on: [RECOVERY_MODULE, LONG], held: { [RECOVERY_MODULE]: holding, [LONG]: waiting } })
    const c = await w.guardian.prepareCancel(account)
    expect(c.module).toBe(LONG)
    expect((await w.guardian.submit(account, 'cancel', approve(live, c))).state).toBe('done')
    expect(w.chain.held.get(LONG)!.request).toBeNull()
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(7 * DAY)))).toBe('RECOVERY_NOT_GUARDIAN')
  })

  test('the text the file signs says the wait of the account: another one is refused, and so is one no module has', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding } })
    expect(await w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY))).toMatchObject({ module: LONG, waitSeconds: 14 * DAY })
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(7 * DAY)))).toBe('RECOVERY_STALE')
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(15 * DAY)))).toBe('RECOVERY_PROOF_REFUSED')
    const seven = world({ held: { [RECOVERY_MODULE]: holding } })
    expect(await code(seven.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY)))).toBe('RECOVERY_STALE')
  })

  test('the file signs for that module: a signature for the other one is refused; an account that changed module since is stale', async () => {
    const signed = (nonce: string, module: Address) => file.signTypedData(recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner.address], nonce: BigInt(nonce), module }))
    const w = world({ on: [LONG], held: { [LONG]: holding } })
    const t = await w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY))
    expect(await code(w.recovery.request({ accountKey: 'k', safe: SAFE }, { prepareId: t.prepareId, signature: await signed(t.recoveryNonce, RECOVERY_MODULE) }, () => {}))).toBe('BAD_SIGNATURE')
    const t2 = await w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY))
    w.chain.modules = [RECOVERY_MODULE, SAFE7579]
    Object.assign(w.chain.held.get(RECOVERY_MODULE)!, holding)
    expect(await code(w.recovery.request({ accountKey: 'k', safe: SAFE }, { prepareId: t2.prepareId, signature: await signed(t2.recoveryNonce, LONG) }, () => {}))).toBe('RECOVERY_STALE')
    expect(w.sent).toEqual([])
  })

  test('a record is followed on its own module, and one without a module is the 7-day one\'s', async () => {
    const rec = { chainId: 8453, safe: SAFE, guardian: file.address, owner: owner.address, ...coordinates(fresh), recoveryNonce: '0', ownersBefore: [SIGNER], requestedAt: new Date(T0).toISOString(), state: 'waiting', executeAfter: String(T0 / 1000 + 14 * DAY) } as unknown as RecoveryRecord
    const block = { number: 100n, hash: `0x${'11'.repeat(32)}` as Hex, timestamp: BigInt(T0 / 1000) }
    const at = (w: ReturnType<typeof world>) => {
      const client = (w.recovery as unknown as { deps: { client: Record<string, unknown> } }).deps.client
      client.getBlock = async () => block
      return w.recovery
    }
    // The Safe turned the 14-day module off since: the request still waits there, and only there.
    const w = world({ on: [RECOVERY_MODULE], held: { [LONG]: waiting } })
    expect((await at(w).advance({ ...rec, module: LONG } as RecoveryRecord)).kind).toBe('wait')
    const old = world({ held: { [RECOVERY_MODULE]: waiting } })
    expect((await at(old).advance(rec)).kind).toBe('wait')
  })
})
