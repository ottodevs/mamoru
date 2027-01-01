import { describe, expect, test } from 'bun:test'
import { getContractAddress, keccak256, type Hex } from 'viem'
import { SIGNER_FACTORY, SIGNER_PROXY_CREATION_CODE } from '@mamoru/account/passkey-owner'
import { ARACHNID_DEPLOYER, predictAddress } from './mainnet-policies.ts'
import { factoryCode, factorySpec, planFactory } from './webauthn-factory.ts'

const RUNTIME = '0x6080604052' as Hex

describe('#496 SafeWebAuthnSignerFactory replay on Monad', () => {
  const spec = factorySpec()

  test('the Ethereum calldata CREATE2s to the Base registry address through the Arachnid deployer, salt 0', () => {
    expect(spec.address).toBe(SIGNER_FACTORY)
    expect(predictAddress(ARACHNID_DEPLOYER, spec.input)).toBe(SIGNER_FACTORY)
    expect(spec.input.slice(0, 66)).toBe(`0x${'0'.repeat(64)}`)
  })

  test('the proxy creation code the library computes owners with is inside the factory init code', () => {
    expect(spec.input.toLowerCase()).toContain(SIGNER_PROXY_CREATION_CODE.slice(2).toLowerCase())
  })

  test('no code: one deploy to the Arachnid deployer with the calldata as is', () => {
    const p = planFactory(spec, '0x')
    expect(p.steps).toEqual([{ kind: 'deploy', to: ARACHNID_DEPLOYER, data: spec.input, target: SIGNER_FACTORY }])
  })

  test('idempotent with Base code; refuses foreign code', () => {
    expect(planFactory({ ...spec, codeHash: keccak256(RUNTIME) }, RUNTIME)).toMatchObject({ deployed: true, steps: [] })
    expect(() => planFactory(spec, RUNTIME)).toThrow(/not Base's/)
  })
})

// otto/mamoru#598: v0.2.1 replayed for the network only; Mamoru keeps 0.2.0 and the registry does not have it.
describe('#598 SafeWebAuthnSignerFactory v0.2.1 replay on Monad', () => {
  const V021 = '0x1d31F259eE307358a26dFb23EB365939E8641195'
  const SAFE_SINGLETON_FACTORY = '0x914d7fec6aac8cd542e72bca78b30650d45643d7'
  const spec = factorySpec('0.2.1')

  test('the default stays 0.2.0', () => {
    expect(factorySpec().version).toBe('0.2.0')
    expect(factorySpec().address).toBe(SIGNER_FACTORY)
    expect(spec.address).not.toBe(SIGNER_FACTORY)
  })

  test('the Base calldata CREATE2s to the v0.2.1 address through the Safe singleton factory, salt 0', () => {
    expect(spec.address).toBe(V021)
    expect(spec.deployer.toLowerCase()).toBe(SAFE_SINGLETON_FACTORY)
    expect(spec.originChain).toBe('Base')
    expect(spec.originTx).toBe('0xbca8cd08a380ec52a8880508d374a99a38cd34a522c24a6b8b63db4d28222413')
    expect(spec.input.slice(0, 66)).toBe(`0x${'0'.repeat(64)}`)
    expect(predictAddress(spec.deployer, spec.input)).toBe(V021)
  })

  test('its singleton is the CREATE of the factory at nonce 1', () => {
    expect(spec.singleton).toBe(getContractAddress({ opcode: 'CREATE', from: V021, nonce: 1n }))
    expect(spec.singleton).not.toBe(factorySpec().singleton)
  })

  test('no code: one deploy to the singleton factory with the calldata as is; Base code hash pinned', () => {
    expect(spec.codeHash).toBe('0x655b1f71eedf5aa223c8a7f5fc70f140a6475259a030829bc731642e181e4853')
    expect(planFactory(spec, '0x').steps).toEqual([{ kind: 'deploy', to: spec.deployer, data: spec.input, target: V021 }])
  })

  test('idempotent with Base code; refuses foreign code, including the v0.2.0 runtime', () => {
    expect(planFactory({ ...spec, codeHash: keccak256(RUNTIME) }, RUNTIME)).toMatchObject({ deployed: true, steps: [] })
    expect(() => planFactory(spec, RUNTIME)).toThrow(/not Base's/)
    expect(() => planFactory(spec, factoryCode())).toThrow(/not Base's/)
  })
})

// Flags are read before any network call, so these run offline.
describe('#598 the CLI never falls back to a default on a flag it did not understand', () => {
  for (const bad of [['--version'], ['--version', '--execute'], ['--version', '0.3.0'], ['--version='], ['--versoin', '0.2.1'], ['--version', '0.2.0', '--version', '0.2.1'], ['--rpc'], ['--exec'], ['0.2.1']]) {
    test(bad.join(' '), () => {
      // Never with a deployer key: if the reader ever lets one of these through, it must not be able to send.
      const run = Bun.spawnSync(['bun', `${import.meta.dir}/webauthn-factory-cli.ts`, ...bad], { env: { PATH: process.env.PATH ?? '' } })
      expect(run.exitCode).not.toBe(0)
      expect(run.stdout.toString()).toBe('')
      expect(run.stderr.toString()).toContain('ABORT')
    })
  }
})
