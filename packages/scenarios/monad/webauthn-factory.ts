// otto/mamoru#496 on Monad: SafeWebAuthnSignerFactory at its Base address, the way #62 put the session policies there:
// the creation calldata of the canonical deployment (Ethereum tx, Arachnid CREATE2 deployer, salt 0) replayed byte for
// byte. Same deployer, same salt, same init code: same address, and a runtime identical to Base's (its one immutable,
// the singleton, is CREATE from the factory at nonce 1, so the same address too). The factory is permissionless and has
// no owner, no storage and no admin: deploying it gives nobody any power over anything.
//
// This file holds the pure plan (what to send, given what the chain has) and the read that feeds it;
// webauthn-factory-cli.ts prices, signs and sends.
import { keccak256, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { entry, baseRegistry } from '@mamoru/registry'
import { SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, SIGNER_PROXY_CREATION_CODE, SIGNER_SINGLETON } from '@mamoru/account/passkey-owner'
import spec from './webauthn-factory.json' with { type: 'json' }
import { ARACHNID_DEPLOYER, predictAddress } from './mainnet-policies.ts'

export type FactorySpec = { name: 'SafeWebAuthnSignerFactory'; address: Address; codeHash: Hex; input: Hex; ethereumTx: Hex }

/**
 * The factory replay, checked here (no network): the calldata CREATE2s to the Base registry's address through the
 * Arachnid deployer, the Base pin has the code hash the library pins, and the proxy creation code the library uses to
 * compute owner addresses sits inside this very init code.
 */
export function factorySpec(): FactorySpec {
  const base = entry('SafeWebAuthnSignerFactory', baseRegistry)
  const input = spec.input as Hex
  if ((spec.deployer as string).toLowerCase() !== ARACHNID_DEPLOYER.toLowerCase()) throw new Error('webauthn-factory.json: not the Arachnid deployer')
  const predicted = predictAddress(ARACHNID_DEPLOYER, input)
  if (predicted.toLowerCase() !== base.address.toLowerCase() || predicted.toLowerCase() !== SIGNER_FACTORY.toLowerCase()) throw new Error(`SafeWebAuthnSignerFactory: the calldata creates ${predicted}, Base registry says ${base.address}`)
  if (base.codeHash !== SIGNER_FACTORY_CODEHASH || spec.codeHash !== SIGNER_FACTORY_CODEHASH) throw new Error('SafeWebAuthnSignerFactory: code hash pins disagree')
  if (!input.toLowerCase().includes(SIGNER_PROXY_CREATION_CODE.slice(2).toLowerCase())) throw new Error('SafeWebAuthnSignerFactory: the proxy creation code is not in the factory init code')
  return { name: 'SafeWebAuthnSignerFactory', address: base.address, codeHash: SIGNER_FACTORY_CODEHASH, input, ethereumTx: spec.ethereumTx as Hex }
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
  return { spec: s, deployed, steps: deployed ? [] : [{ kind: 'deploy', to: ARACHNID_DEPLOYER, data: s.input, target: s.address }] }
}

export async function observeFactory(client: PublicClient, s: FactorySpec): Promise<Hex> {
  return ((await client.getCode({ address: s.address })) ?? '0x') as Hex
}

/** After a deploy: the factory's singleton is where the library computes it (owner addresses depend on it). */
export async function readSingleton(client: PublicClient, s: FactorySpec): Promise<{ singleton: Address; matches: boolean }> {
  const singleton = (await client.readContract({ address: s.address, abi: [{ type: 'function', name: 'SINGLETON', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const, functionName: 'SINGLETON' })) as Address
  return { singleton, matches: singleton.toLowerCase() === SIGNER_SINGLETON.toLowerCase() }
}
