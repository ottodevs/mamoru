import { concat, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, getContractAddress, keccak256, pad } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { baseRegistry, address, safeProxyFactoryAbi, smartSessionAbi, type Registry } from '@mamoru/registry'
import { createProxyCall, safeInitializer, setupDelegate, type SafeSetup, type WebAuthnSigner } from '../safe/index.ts'
import type { SmartSessionStruct } from '../sessions/index.ts'
import { RECOVERY_MODULE, recoveryModulePin } from '../guardian/module.ts'

/** SmartSession's install mode that enables the sessions in its init data with no owner signature (the Safe's setup is the owner's act). */
export const SMART_SESSION_UNSAFE_ENABLE: Hex = '0x02'

const SESSIONS_PARAM = smartSessionAbi.find((f) => f.type === 'function' && f.name === 'enableSessions')!.inputs

/**
 * otto/mamoru#251: SmartSession's `onInstall` data. Empty: installed with no session. Otherwise `mode ‖ abi.encode(Session[])`
 * with UNSAFE_ENABLE, so the sessions are enabled in the Safe setup itself and the address commits to them
 * (contracts/action-policy/test/V3SetupFork.t.sol deploys this exact shape through the launchpad).
 */
export function smartSessionInstallData(sessions: readonly SmartSessionStruct[]): Hex {
  if (!sessions.length) return '0x'
  return concat([SMART_SESSION_UNSAFE_ENABLE, encodeAbiParameters(SESSIONS_PARAM, [sessions as never])])
}

/**
 * type(SafeProxy).creationCode of Safe 1.4.1, as embedded in the
 * SafeProxyFactory_141 runtime code whose hash the registry pins.
 */
export const SAFE_PROXY_141_CREATION_CODE: Hex =
  '0x608060405234801561001057600080fd5b506040516101e63803806101e68339818101604052602081101561003357600080fd5b8101908080519060200190929190505050600073ffffffffffffffffffffffffffffffffffffffff168173ffffffffffffffffffffffffffffffffffffffff1614156100ca576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004018080602001828103825260228152602001806101c46022913960400191505060405180910390fd5b806000806101000a81548173ffffffffffffffffffffffffffffffffffffffff021916908373ffffffffffffffffffffffffffffffffffffffff1602179055505060ab806101196000396000f3fe608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033496e76616c69642073696e676c65746f6e20616464726573732070726f7669646564'

/**
 * FR-ONB-005: the given owners, threshold 1, Safe7579, Smart Sessions installed
 * with no sessions. A passkey owner (SafeWebAuthnSharedSigner) is configured in
 * the same setup, so the address commits to its x, y and verifiers.
 * otto/mamoru#251: with `sessions`, Smart Sessions is installed with them enabled (`smartSessionInstallData`), and the
 * address commits to them too: the account's Safe on another chain (`remoteSafe`, ../remote).
 */
export function accountSetup(
  owners: Address[],
  saltNonce: bigint,
  webauthn: WebAuthnSigner | null,
  registry: Registry = baseRegistry,
  sessions: readonly SmartSessionStruct[] = [],
  guardian?: Address,
): SafeSetup {
  if (owners.length === 0) throw new Error('at least one owner')
  const setup: SafeSetup = { owners, threshold: 1n, validators: [{ module: address('SmartSession', registry), initData: smartSessionInstallData(sessions) }], saltNonce }
  if (webauthn) setup.webauthn = { ...webauthn }
  // otto/mamoru#512: the recovery file as guardian of the SocialRecoveryModule, from the Safe's first block. The address
  // commits to this module: it stays the one those accounts were created with, whatever new set-ups use (otto/mamoru#615).
  if (guardian) {
    if (!recoveryModulePin(RECOVERY_MODULE, registry)) throw new Error(`SocialRecoveryModule was not read on chain ${registry.chainId}`)
    setup.guardian = { module: RECOVERY_MODULE, guardian: getAddress(guardian) }
  }
  setupDelegate(setup, registry)
  return setup
}

/**
 * Address that SafeProxyFactory_141.createProxyWithNonce deploys for this
 * setup, read from the same call createProxyCall builds.
 */
export function counterfactualAddress(setup: SafeSetup, registry: Registry = baseRegistry): Address {
  const call = createProxyCall(setup, registry)
  const { args } = decodeFunctionData({ abi: safeProxyFactoryAbi, data: call.data })
  const [singleton, initializer, saltNonce] = args
  const salt = keccak256(encodePacked(['bytes32', 'uint256'], [keccak256(initializer), saltNonce]))
  const bytecode = concat([SAFE_PROXY_141_CREATION_CODE, pad(singleton)])
  return getContractAddress({ opcode: 'CREATE2', from: call.to, salt, bytecode })
}

export const WALKAWAY_DOC = 'docs/walkaway.md'

/** FR-ONB-006. Public data only; integers as decimal strings so the kit is plain JSON. */
export type RecoveryKit = {
  chainId: number
  address: Address
  setup: {
    factory: Address
    singleton: Address
    owners: Address[]
    threshold: string
    saltNonce: string
    /** The delegatecall inside Safe.setup (MultiSend 1.4.1 with a passkey owner). */
    to: Address
    data: Hex
    initializer: Hex
  }
  /** SafeWebAuthnSharedSigner configuration bound at setup; public key only. */
  webauthn: { signer: Address; x: string; y: string; verifiers: string } | null
  modules: {
    adapter: Address
    launchpad: Address
    validators: { module: Address; initData: Hex }[]
    registry: Address
    attesters: Address[]
    attesterThreshold: number
  }
  owners: Address[]
  /** otto/mamoru#512: the guardian the setup gives the recovery module (Candide SocialRecoveryModule). Absent: none. */
  guardian?: { module: Address; address: Address; threshold: '1' }
  permissionIds: Hex[]
  tokenIds: string[]
  walkaway: typeof WALKAWAY_DOC
}

export type RecoveryKitInput = {
  chainId: number
  owners: Address[]
  saltNonce: bigint
  webauthn: WebAuthnSigner | null
  permissionIds: Hex[]
  tokenIds: bigint[]
  /** otto/mamoru#512: the recovery file's address, guardian of the recovery module set in the setup. */
  guardian?: Address
}

/** Copies only the listed fields: extra fields on the input never reach the kit. */
export function recoveryKit(input: RecoveryKitInput): RecoveryKit {
  const setup = accountSetup([...input.owners], input.saltNonce, input.webauthn, baseRegistry, [], input.guardian)
  const delegate = setupDelegate(setup)
  return {
    chainId: input.chainId,
    address: counterfactualAddress(setup),
    setup: {
      factory: address('SafeProxyFactory_141', baseRegistry),
      singleton: address('SafeL2_141', baseRegistry),
      owners: [...setup.owners],
      threshold: setup.threshold.toString(),
      saltNonce: setup.saltNonce.toString(),
      to: delegate.to,
      data: delegate.data,
      initializer: safeInitializer(setup),
    },
    webauthn: setup.webauthn
      ? {
          signer: address('SafeWebAuthnSharedSigner', baseRegistry),
          x: setup.webauthn.x.toString(),
          y: setup.webauthn.y.toString(),
          verifiers: setup.webauthn.verifiers.toString(),
        }
      : null,
    modules: {
      adapter: address('Safe7579', baseRegistry),
      launchpad: address('Safe7579Launchpad', baseRegistry),
      validators: setup.validators.map((v) => ({ module: v.module, initData: v.initData })),
      registry: address('ModuleRegistry', baseRegistry),
      attesters: [address('RhinestoneAttester', baseRegistry)],
      attesterThreshold: 1,
    },
    owners: [...setup.owners],
    ...(setup.guardian ? { guardian: { module: setup.guardian.module, address: setup.guardian.guardian, threshold: '1' } } : {}),
    permissionIds: [...input.permissionIds],
    tokenIds: input.tokenIds.map((t) => t.toString()),
    walkaway: WALKAWAY_DOC,
  }
}

/** WALK-04: the factory call an owner sends from the kit alone, without Mamoru code. */
export function deployCallFromKit(kit: RecoveryKit): { to: Address; data: Hex } {
  return {
    to: kit.setup.factory,
    data: encodeFunctionData({
      abi: safeProxyFactoryAbi,
      functionName: 'createProxyWithNonce',
      args: [kit.setup.singleton, kit.setup.initializer, BigInt(kit.setup.saltNonce)],
    }),
  }
}
