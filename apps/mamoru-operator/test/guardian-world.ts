// otto/mamoru#615: one account against a node that keeps each recovery module's own state and runs the calls it is sent, for the
// tests of the guardian relays (guardian-wait.test.ts, guardian-team.test.ts). The same on forks: guardian-wait-fork.test.ts,
// guardian-team-fork.test.ts.
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, keccak256, pad, stringToHex, zeroAddress, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, multiSendCallOnlyAbi, safeAbi, type Registry } from '@mamoru/registry'
import { backupOwnerChallenge, GUARD_STORAGE_SLOT, safeTxHashOf } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, recoveryRequestMessage } from '@mamoru/account/guardian/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { COMPAT_HANDLER_141, teamSafe, teamSafeAt, teamSafeIds, type TeamSafes } from '@mamoru/account/team-safe'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { COMPAT_HANDLER_141_CODE, SAFE_L2_141_CODE, SAFE_PROXY_141_CODE } from '../../../packages/scenarios/team-safe/code.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GuardianRelay } from '../src/guardian.ts'
import { GuardianRecoveryRelay } from '../src/guardian-recovery.ts'
import type { RecoveryWitnesses } from '../src/recovery-witnesses.ts'
import { TeamSafeReads } from '../src/team-safe.ts'
import { coordinates } from './recovery-fork-world.ts'

export const DAY = 86_400
export const LONG: Address = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'
export const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
export const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE_L2 = address('SafeL2_141', baseRegistry)
export const SAFE7579 = address('Safe7579', baseRegistry)
export const SENTINEL = '0x0000000000000000000000000000000000000001' as Address
export const live = new SoftwarePasskey(PASSKEY_SCALARS.a1)
export const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
export const owner = recoveryPasskeyOwner(fresh.x, fresh.y)
export const file = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
export const later: Registry = { ...baseRegistry, recoveryModules: baseRegistry.recoveryModules.map(({ setUp: _, ...m }) => (m.address === LONG ? { ...m, setUp: true as const } : m)) }
const EXECUTION_SUCCESS = keccak256(stringToHex('ExecutionSuccess(bytes32,uint256)'))
export const T0 = Date.parse('2026-12-29T10:00:00Z')

type Held = { guardians: Address[]; threshold: bigint; nonce: bigint; request: { newOwners: Address[]; executeAfter: bigint } | null }

/** The team's Safes as the node shows them, by default each as this operator expects it: what is given is said of all of them. */
export type Team = { owners?: Address[]; threshold?: bigint; nonce?: bigint; modules: Address[]; code: Hex; singleton: Address; singletonCode: Hex; handler: Address; handlerCode: Hex; guard: Address; ownerCode: Hex; unread: boolean; /** The block all of it is read from: with none said the chain goes on, one more each time. */ block?: bigint; /** That block's own time, in milliseconds: with none said, now. */ time?: number; /** Storage words the node gives cut or not at all. */ words: Record<Hex, Hex | undefined> }
export const TEAM_OWNERS = [getAddress(`0x${'a1'.repeat(20)}`), getAddress(`0x${'a2'.repeat(20)}`)] as [Address, Address]
export const TEAM_SAFE = teamSafe(TEAM_OWNERS)
export const TEAM = TEAM_SAFE.address

/**
 * `unread`: the modules that do not answer, nor the Safe about them unless `said`. `send`: what becomes of a transaction (default: mined, with the Safe's own event of
 * the hash it ran; `silent`: without it). `landing`: what the chain
 * does while it is on its way.
 */
export type World = { /** The Safe, when it is not SAFE, and its chain. */ safe?: Address; chainId?: number; on?: Address[]; /** The code at the recovery file's address. */ fileCode?: () => Hex | undefined; held?: Partial<Record<Address, Partial<Held>>>; registry?: Registry; codeOf?: (a: Address) => Hex | undefined; unread?: Address[]; said?: boolean; send?: 'refused' | 'lost' | 'reverted' | 'silent'; landing?: () => void; owners?: Address[]; /** The team's Safes this operator has, and what the chain has at each of them. */ teams?: TeamSafes; team?: Partial<Team> | null; /** What happens while a transaction is simulated, and while a signed one waits for its turn, before it is told. */ simulating?: () => Promise<void>; queued?: () => Promise<void>; /** An alert that cannot be given throws here. */ alert?: () => void; /** Who else is asked of a recovery. Absent: nobody, as on a fork. */ witnesses?: RecoveryWitnesses }

/** Two independent providers that show what this node shows, as of now: `client` is what is asked each time, for a test that changes it. */
export const twoLike = (client: () => PublicClient) =>
  ['one', 'two'].map((operator) => ({
    operator,
    client: new Proxy({} as PublicClient, {
      get: (_, name) => (name === 'getBlock' ? async () => ({ number: 1_000n, hash: `0x${'b1'.repeat(32)}`, timestamp: BigInt(Math.floor(Date.now() / 1000)) }) : (client() as unknown as Record<string | symbol, unknown>)[name]),
    }),
  }))

export function world(o: World = {}) {
  const registry = o.registry ?? later
  const empty = (): Held => ({ guardians: [], threshold: 0n, nonce: 0n, request: null })
  const chain = { owners: o.owners ?? [SIGNER, getAddress(`0x${'0b'.repeat(20)}`) as Address], nonce: 3n, modules: [...(o.on ?? [RECOVERY_MODULE]), SAFE7579], held: new Map<Address, Held>([RECOVERY_MODULE, LONG].map((m) => [m, { ...empty(), ...o.held?.[m] }])) }
  const team: Team | null = o.team === null ? null : { modules: [], code: SAFE_PROXY_141_CODE, singleton: SAFE_L2, singletonCode: SAFE_L2_141_CODE, handler: COMPAT_HANDLER_141, handlerCode: COMPAT_HANDLER_141_CODE, guard: zeroAddress, ownerCode: '0x', unread: false, words: {}, ...o.team }
  const teamOf = (a: Address) => teamSafeAt(o.teams ?? { current: TEAM_SAFE, beta: null, former: [] }, a)
  const isTeam = (a: Address) => !!teamOf(a)
  const asked: string[] = []
  const codes: Address[] = []
  const clock = { now: T0 }
  let head = 100n
  const client = {
    getBlock: async () => ({ number: team?.block ?? head++, hash: `0x${'b0'.repeat(32)}`, timestamp: BigInt(Math.floor((team?.time ?? clock.now) / 1000)) }),
    getCode: async ({ address: a }: { address: Address }) => {
      if (isTeam(a) && team?.unread) throw new Error('HTTP 503')
      if (isTeam(a)) return team?.code
      if (isAddressEqual(a, SAFE_L2)) return team?.singletonCode
      if (isAddressEqual(a, COMPAT_HANDLER_141)) return team?.handlerCode
      if (TEAM_OWNERS.some((x) => isAddressEqual(x, a))) return team?.ownerCode
      if (isAddressEqual(file.address, a)) return o.fileCode?.()
      const code = (o.codeOf ?? recoveryModuleCode)(a)
      if (recoveryModuleCode(a)) codes.push(a)
      return code ?? '0x6080'
    },
    readContract: async ({ address: a, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      if (isTeam(a)) return { getOwners: team!.owners ?? teamOf(a)!.owners, getThreshold: team!.threshold ?? teamOf(a)!.threshold, getModulesPaginated: [team!.modules, SENTINEL], nonce: team!.nonce ?? teamOf(a)!.nonce }[functionName]
      asked.push(functionName)
      const held = chain.held.get(getAddress(a) as Address)
      if (held && o.unread?.includes(getAddress(a) as Address)) throw new Error('HTTP 503')
      switch (functionName) {
        case 'getOwners': return chain.owners
        case 'getThreshold': return 1n
        case 'nonce': return held ? held.nonce : chain.nonce
        case 'getModulesPaginated': return [chain.modules, SENTINEL]
        case 'getStorageAt': return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          if (!o.said && o.unread?.includes(args![0] as Address)) throw new Error('HTTP 503')
          return chain.modules.some((m) => isAddressEqual(m, args![0] as Address))
        case 'getGuardians': return held!.guardians
        case 'threshold': return held!.threshold
        case 'getRecoveryRequest': return held!.request ? { guardiansApprovalCount: 1n, newThreshold: 1n, ...held!.request } : { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
      }
      throw new Error(functionName)
    },
    getStorageAt: async ({ address: a, slot }: { address: Address; slot: Hex }) => isTeam(a) && slot in team!.words ? team!.words[slot] : pad(!isTeam(a) ? '0x00' : BigInt(slot) === 0n ? team!.singleton : slot === GUARD_STORAGE_SLOT ? team!.guard : team!.handler, { size: 32 }),
    call: async () => (await o.simulating?.(), { data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: true }) }),
  } as unknown as PublicClient
  /** What one call from the Safe does. */
  const run = (to: Address, data: Hex) => {
    if (isAddressEqual(to, o.safe ?? SAFE)) {
      const { functionName, args } = decodeFunctionData({ abi: safeAbi, data })
      if (functionName === 'enableModule') chain.modules.unshift(args[0] as Address)
      else if (functionName === 'removeOwner') chain.owners = chain.owners.filter((x) => !isAddressEqual(x, args[1] as Address))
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
  const send = async (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex, nonce: number) => void, turn?: () => Promise<void>) => {
    if (o.send === 'refused') {
      o.landing?.()
      throw new Error('no gas for it')
    }
    const hash = `0x${'ab'.repeat(32)}` as Hex
    await o.queued?.()
    await turn?.()
    // As the relayer does: signed, told, and right after that broadcast. When it throws nothing leaves.
    onSigned?.(hash, 7)
    sent.push(getAddress(tx.to) as Address)
    o.landing?.()
    if (o.send === 'lost') throw new Error('no receipt')
    if (o.send === 'reverted') return { hash, receipt: { status: 'reverted', logs: [] } as unknown as TransactionReceipt }
    const logs: unknown[] = []
    if (isAddressEqual(tx.to, o.safe ?? SAFE)) {
      const exec = decodeFunctionData({ abi: safeAbi, data: tx.data })
      const [to, , data, operation] = exec.args as unknown as readonly [Address, bigint, Hex, number]
      if (o.send !== 'silent') logs.push({ address: o.safe ?? SAFE, topics: [EXECUTION_SUCCESS, safeTxHashOf(o.safe ?? SAFE, o.chainId ?? 8453, { to, value: 0n, data, operation: operation as 0 | 1, nonce: chain.nonce })], data: '0x' })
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
    return { hash, receipt: { status: 'success', blockNumber: head, logs } as unknown as TransactionReceipt }
  }
  const deps = { chainId: o.chainId ?? 8453, registry, client, relayer: () => getAddress(`0x${'ee'.repeat(20)}`) as Address, now: () => T0, send, witnesses: () => o.witnesses ?? ('none' as const), ...(o.teams ? { teamSafes: o.teams } : {}) }
  const alerts: string[] = []
  const teams = o.teams ? new TeamSafeReads(o.teams, [{ chainId: o.chainId ?? 8453, client, registry }], (t) => (o.alert?.(), void alerts.push(t)), () => clock.now) : null
  // The app has the same ones.
  teams?.compare(teamSafeIds(o.teams))
  const recovery = new GuardianRecoveryRelay({ ...deps, send: (tx, onSigned) => send(tx, onSigned) })
  // The passkey factory's code-hash check needs its code (the fork tests run it); stubbed here.
  ;(recovery as unknown as { factoryReady: () => Promise<boolean> }).factoryReady = async () => true
  return { client, send, chain, team, teams, alerts, clock, asked, codes, sent, guardian: new GuardianRelay({ ...deps, ...(teams ? { team: teams } : {}) }), recovery, set: (n: World) => Object.assign(o, n) }
}

/** `team`: the one of the team it can be offered, when the operator has it. */
export const account = { accountKey: 'k', safe: SAFE, team: TEAM_SAFE, webauthn: webAuthnSigner(live.x, live.y, baseRegistry) }
export const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof BackupOwnerRefusal ? e.code : Promise.reject(e)))
export const setUpBody = async (key = file) => {
  const [nonce, issuedAt] = ['n'.repeat(43), new Date(T0).toISOString()]
  const message = backupOwnerChallenge({ account: SAFE, backup: key.address, nonce, issuedAt })
  return { guardian: key.address, nonce, issuedAt, proof: { kind: 'recovery-file', address: key.address, message, signature: await key.signMessage({ message }) } }
}
export const recoverBody = async (waitSeconds: number) => {
  const [nonce, issuedAt] = ['r'.repeat(43), new Date(T0).toISOString()]
  const message = recoveryRequestMessage({ domain: 'app.mamoru.lol', account: SAFE, guardian: file.address, newOwner: owner.address, chainIds: [8453], waitSeconds, nonce, issuedAt })
  return { guardian: file.address, newPasskey: coordinates(fresh), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: 'app.mamoru.lol' }
}
export const holding = { guardians: [file.address as Address], threshold: 1n }
export const waiting = { ...holding, nonce: 1n, request: { newOwners: [owner.address], executeAfter: BigInt(T0 / 1000 + 14 * DAY) } }
