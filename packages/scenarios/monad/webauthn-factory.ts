// otto/mamoru#496 on Monad: SafeWebAuthnSignerFactory at its Base address, the way #62 put the session policies there:
// the creation calldata of the canonical deployment (Ethereum tx, Arachnid CREATE2 deployer, salt 0) replayed byte for
// byte. Same deployer, same salt, same init code: same address, and a runtime identical to Base's (its one immutable,
// the singleton, is CREATE from the factory at nonce 1, so the same address too). The factory is permissionless and has
// no owner, no storage and no admin: deploying it gives nobody any power over anything.
//
// This file holds the pure plan (what to send, given what the chain has) and the read that feeds it;
// webauthn-factory-cli.ts prices, signs and sends.
import { getContractAddress, keccak256, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { entry, baseRegistry } from '@mamoru/registry'
import { SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, SIGNER_PROXY_CREATION_CODE, SIGNER_SINGLETON } from '@mamoru/account/passkey-owner'
import spec from './webauthn-factory.json' with { type: 'json' }
import spec021 from './webauthn-factory-0.2.1.json' with { type: 'json' }
import { ARACHNID_DEPLOYER, predictAddress } from './mainnet-policies.ts'

export type FactoryVersion = '0.2.0' | '0.2.1'
export const FACTORY_VERSIONS: readonly FactoryVersion[] = ['0.2.0', '0.2.1']

export type FactorySpec = {
  name: 'SafeWebAuthnSignerFactory'
  version: FactoryVersion
  address: Address
  codeHash: Hex
  /** Salt (32 bytes) ++ init code, sent as the whole calldata to `deployer`. */
  input: Hex
  deployer: Address
  /** The factory's one immutable: CREATE from the factory at nonce 1. */
  singleton: Address
  /** Chain the calldata comes from, and the creation tx there. */
  originChain: 'Ethereum' | 'Base'
  originTx: Hex
}

/**
 * The factory replay, checked here (no network). v0.2.0 (the one Mamoru uses): the calldata CREATE2s to the Base registry's
 * address through the Arachnid deployer, the Base pin has the code hash the library pins, and the proxy creation code the
 * library uses to compute owner addresses sits inside this very init code. v0.2.1 (a contribution to the network, not in
 * the registry): the Base calldata CREATE2s to its pinned address through Safe's singleton factory, which reads the first
 * 32 bytes of calldata as the salt and the rest as the init code, like the Arachnid deployer; the singleton is the CREATE
 * address of the factory at nonce 1.
 */
export function factorySpec(version: FactoryVersion = '0.2.0'): FactorySpec {
  if (version === '0.2.1') {
    const input = spec021.input as Hex
    const address = spec021.address as Address
    const predicted = predictAddress(spec021.deployer as Address, input)
    if (predicted.toLowerCase() !== address.toLowerCase()) throw new Error(`SafeWebAuthnSignerFactory 0.2.1: the calldata creates ${predicted}, pinned ${address}`)
    const singleton = getContractAddress({ opcode: 'CREATE', from: address, nonce: 1n })
    if (singleton.toLowerCase() !== spec021.singleton.toLowerCase()) throw new Error(`SafeWebAuthnSignerFactory 0.2.1: singleton is ${singleton}, pinned ${spec021.singleton}`)
    return { name: 'SafeWebAuthnSignerFactory', version, address, codeHash: spec021.codeHash as Hex, input, deployer: spec021.deployer as Address, singleton, originChain: 'Base', originTx: spec021.originTx as Hex }
  }
  const base = entry('SafeWebAuthnSignerFactory', baseRegistry)
  const input = spec.input as Hex
  if ((spec.deployer as string).toLowerCase() !== ARACHNID_DEPLOYER.toLowerCase()) throw new Error('webauthn-factory.json: not the Arachnid deployer')
  const predicted = predictAddress(ARACHNID_DEPLOYER, input)
  if (predicted.toLowerCase() !== base.address.toLowerCase() || predicted.toLowerCase() !== SIGNER_FACTORY.toLowerCase()) throw new Error(`SafeWebAuthnSignerFactory: the calldata creates ${predicted}, Base registry says ${base.address}`)
  if (base.codeHash !== SIGNER_FACTORY_CODEHASH || spec.codeHash !== SIGNER_FACTORY_CODEHASH) throw new Error('SafeWebAuthnSignerFactory: code hash pins disagree')
  if (!input.toLowerCase().includes(SIGNER_PROXY_CREATION_CODE.slice(2).toLowerCase())) throw new Error('SafeWebAuthnSignerFactory: the proxy creation code is not in the factory init code')
  return { name: 'SafeWebAuthnSignerFactory', version, address: base.address, codeHash: SIGNER_FACTORY_CODEHASH, input, deployer: ARACHNID_DEPLOYER, singleton: SIGNER_SINGLETON, originChain: 'Ethereum', originTx: spec.ethereumTx as Hex }
}

/** The factory's runtime code, for tests: cut from its creation code with its one immutable (the singleton) in place. */
export function factoryCode(): Hex {
  const proxy = SIGNER_PROXY_CREATION_CODE.slice(2).toLowerCase()
  const init = factorySpec().input.slice(2 + 64).toLowerCase().replaceAll(proxy, 'P')
  const full = init.replaceAll(`7f${'0'.repeat(64)}`, `7f${'0'.repeat(24)}${SIGNER_SINGLETON.slice(2).toLowerCase()}`).replaceAll('P', proxy)
  const code = `0x${full.slice(270, full.length - 4556)}` as Hex
  if (keccak256(code) !== SIGNER_FACTORY_CODEHASH) throw new Error('not the factory runtime code')
  return code
}

export type FactoryStep = { kind: 'deploy'; to: Address; data: Hex; target: Address }
export type FactoryPlan = { spec: FactorySpec; deployed: boolean; steps: FactoryStep[] }

/** Deploy only when the address has no code; foreign code there is refused, never worked around. */
export function planFactory(s: FactorySpec, code: Hex): FactoryPlan {
  const deployed = code !== '0x' && code.length > 2
  if (deployed && keccak256(code) !== s.codeHash) throw new Error(`${s.name}: ${s.address} has code of hash ${keccak256(code)}, not Base's ${s.codeHash}; refusing`)
  return { spec: s, deployed, steps: deployed ? [] : [{ kind: 'deploy', to: s.deployer, data: s.input, target: s.address }] }
}

export async function observeFactory(client: PublicClient, s: FactorySpec): Promise<Hex> {
  return ((await client.getCode({ address: s.address })) ?? '0x') as Hex
}

/** After a deploy: the factory's singleton is where it is computed offline (for 0.2.0, where the library computes owner addresses). */
export async function readSingleton(client: PublicClient, s: FactorySpec): Promise<{ singleton: Address; matches: boolean }> {
  const singleton = (await client.readContract({ address: s.address, abi: [{ type: 'function', name: 'SINGLETON', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const, functionName: 'SINGLETON' })) as Address
  return { singleton, matches: singleton.toLowerCase() === s.singleton.toLowerCase() }
}
