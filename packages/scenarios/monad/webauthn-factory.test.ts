import { describe, expect, test } from 'bun:test'
import { keccak256, type Hex } from 'viem'
import { SIGNER_FACTORY, SIGNER_PROXY_CREATION_CODE } from '@mamoru/account/passkey-owner'
import { ARACHNID_DEPLOYER, predictAddress } from './mainnet-policies.ts'
import { factorySpec, planFactory } from './webauthn-factory.ts'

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
