import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { getAddress, isAddress, isHash } from 'viem'
import { ReasonError } from '@mamoru/domain'
import { address, assertRegistryChain, baseRegistry, entry, ethereumRegistry, isDeployed, loadRegistryFile, monadRegistry, nameOf, registries, registryFor, type Registry } from './index.ts'

const ACCOUNT_STACK = [
  'EntryPointV07',
  'SafeL2_141',
  'SafeProxyFactory_141',
  'Safe7579',
  'Safe7579Launchpad',
  'ModuleRegistry',
  'RhinestoneAttester',
  'SmartSession',
  'OwnableValidator',
  'UniActionPolicy',
  'TimeFramePolicy',
  'UsageLimitPolicy',
  'SafeWebAuthnSharedSigner',
  'P256Verifier',
  'MultiSendCallOnly_141',
  'MultiSend_141',
  'Multicall3',
]

/**
 * Ethereum (#307) hosts only V4 siblings: the Safe stack and SmartSession, not the v1-v6 session policies (UniAction,
 * TimeFrame, UsageLimit: TimeFrame and UsageLimit have no code there).
 */
const V4_ONLY_STACK = ACCOUNT_STACK.filter((n) => !['UniActionPolicy', 'TimeFramePolicy', 'UsageLimitPolicy'].includes(n))

/** Not deployed on Monad: a lookup must fail loudly, never fall back to Base. */
const MISSING_ON_MONAD = ['SafeWebAuthnSignerFactory']

function code(fn: () => unknown): string | undefined {
  try {
    fn()
  } catch (e) {
    return e instanceof ReasonError ? e.code : undefined
  }
  return undefined
}

describe('registryFor', () => {
  test('selects the registry by chain id', () => {
    expect(registryFor(8453)).toBe(baseRegistry)
    expect(registryFor(143)).toBe(monadRegistry)
    expect(baseRegistry.chain).toBe('base')
    expect(monadRegistry.chain).toBe('monad')
    expect(monadRegistry.chainId).toBe(143)
  })

  test('a chain without a registry is CHAIN_UNSUPPORTED, never another chain', () => {
    const unsupported = [10, 42161, 84532, 10143, 0, -1].filter((id) => !registries.some((r) => r.chainId === id))
    for (const chainId of unsupported) {
      expect(code(() => registryFor(chainId))).toBe('CHAIN_UNSUPPORTED')
    }
    expect(() => registryFor(10)).toThrow(/no registry for chain id 10/)
  })

  test('every registered chain id is unique', () => {
    expect(new Set(registries.map((r) => r.chainId)).size).toBe(registries.length)
  })
})

describe('assertRegistryChain', () => {
  test('passes the registry of the source chain through', () => {
    for (const r of registries) expect(assertRegistryChain(r, r.chainId)).toBe(r)
  })

  test('a registry read against another chain id is REGISTRY_CHAIN_MISMATCH', () => {
    expect(code(() => assertRegistryChain(baseRegistry, monadRegistry.chainId))).toBe('REGISTRY_CHAIN_MISMATCH')
    expect(code(() => assertRegistryChain(monadRegistry, baseRegistry.chainId))).toBe('REGISTRY_CHAIN_MISMATCH')
    // A lab fork runs under its own chain id; the registry is still the source chain's.
    expect(code(() => assertRegistryChain(baseRegistry, 31337))).toBe('REGISTRY_CHAIN_MISMATCH')
  })
})

describe.each(registries.map((r) => [r.chain, r] as const))('%s registry', (_chain, registry: Registry) => {
  test('pins a block, its hash and a code hash for every entry', () => {
    expect(registry.block).toBeGreaterThan(0)
    expect(isHash(registry.blockHash)).toBe(true)
    for (const e of registry.entries) {
      expect(e.codeHash, e.name).not.toBeNull()
      expect(isHash(e.codeHash ?? '0x'), e.name).toBe(true)
    }
  })

  test('names and addresses are unique and checksummed', () => {
    expect(new Set(registry.entries.map((e) => e.name)).size).toBe(registry.entries.length)
    expect(new Set(registry.entries.map((e) => e.address.toLowerCase())).size).toBe(registry.entries.length)
    for (const e of registry.entries) expect(e.address, e.name).toBe(getAddress(e.address))
  })

  // otto/mamoru#221: the loader re-checksums, so the test above passed while base.json held a bad EIP-55 checksum and
  // scripts/pin.ts --pin (strict) threw. Every address in the raw files is valid as written.
  test('every address in the raw registry files has a valid checksum as written', () => {
    for (const f of ['base.json', 'monad.json']) {
      const raw = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
      for (const a of raw.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []) expect(isAddress(a, { strict: true }), `${f} ${a}`).toBe(true)
    }
  })

  test('tokens carry decimals and pools point at tokens of the same registry', () => {
    for (const e of registry.entries) {
      if (e.kind === 'token') expect(typeof e.decimals, e.name).toBe('number')
      if (e.kind === 'pool') {
        expect(entry(e.token0 ?? '', registry).kind, e.name).toBe('token')
        expect(entry(e.token1 ?? '', registry).kind, e.name).toBe('token')
        expect(e.name, e.name).toBe(`pool:${e.token0}/${e.token1}/${e.fee}`)
        expect(e.tickSpacing, e.name).toBe({ 100: 1, 500: 10, 3000: 60, 10000: 200 }[e.fee ?? 0])
      }
    }
  })

  test('carries the whole account stack', () => {
    for (const name of registry === ethereumRegistry ? V4_ONLY_STACK : ACCOUNT_STACK) expect(entry(name, registry).name).toBe(name)
  })
})

describe('monad registry', () => {
  test('account stack sits at the same addresses as Base', () => {
    for (const name of ACCOUNT_STACK) expect(address(name, monadRegistry), name).toBe(address(name, baseRegistry))
  })

  test('refuses the names that have no code on Monad instead of resolving them from Base', () => {
    for (const name of MISSING_ON_MONAD) {
      expect(address(name, baseRegistry), name).toMatch(/^0x/)
      expect(code(() => entry(name, monadRegistry)), name).toBe('POLICY_TARGET_NOT_IN_REGISTRY')
      expect(code(() => address(name, monadRegistry)), name).toBe('POLICY_TARGET_NOT_IN_REGISTRY')
      expect(nameOf(address(name, baseRegistry), monadRegistry), name).toBeUndefined()
    }
  })

  test('tokens, Uniswap v3 periphery and pools', () => {
    expect(entry('USDC', monadRegistry)).toMatchObject({ address: '0x754704Bc059F8C67012fEd69BC8A327a5aafb603', decimals: 6 })
    expect(entry('WMON', monadRegistry)).toMatchObject({ address: '0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A', decimals: 18 })
    expect(entry('EURW', monadRegistry)).toMatchObject({ decimals: 6 })
    expect(address('UniswapV3Factory', monadRegistry)).toBe('0x204FAca1764B154221e35c0d20aBb3c525710498')
    expect(address('NonfungiblePositionManager', monadRegistry)).toBe('0x7197E214c0b767cFB76Fb734ab638E2c192F4E53')
    expect(address('SwapRouter02', monadRegistry)).toBe('0xfE31F71C1b106EAc32F1A19239c9a9A72ddfb900')
    expect(address('QuoterV2', monadRegistry)).toBe('0x661E93cca42AfacB172121EF892830cA3b70F08d')
    expect(entry('pool:WMON/USDC/3000', monadRegistry)).toMatchObject({ token0: 'WMON', token1: 'USDC', fee: 3000, tickSpacing: 60 })
    expect(entry('pool:EURW/USDC/100', monadRegistry)).toMatchObject({ token0: 'EURW', token1: 'USDC', fee: 100, tickSpacing: 1 })
    expect(monadRegistry.entries.filter((e) => e.kind === 'pool')).toHaveLength(2)
  })

  test('Base-only tokens and pools do not leak into Monad', () => {
    for (const name of ['cbBTC', 'WETH', 'EURC', 'USDT', 'JPYT', 'pool:USDC/cbBTC/500', 'pool:WETH/USDC/500']) {
      expect(code(() => entry(name, monadRegistry)), name).toBe('POLICY_TARGET_NOT_IN_REGISTRY')
    }
    expect(nameOf(address('USDC', baseRegistry), monadRegistry)).toBeUndefined()
    expect(nameOf(address('USDC', monadRegistry), baseRegistry)).toBeUndefined()
  })
})

const V5_UNDEPLOYED = 'MamoruActionPolicyV5'

describe('MamoruActionPolicyV5 (otto/mamoru#410)', () => {
  test('is named on the two chains with action-policy accounts, with no address, and not on Ethereum', () => {
    for (const r of [baseRegistry, monadRegistry]) {
      expect(isDeployed('MamoruActionPolicyV5', r), r.chain).toBe(false)
      expect(() => address('MamoruActionPolicyV5', r), r.chain).toThrow()
    }
    expect(ethereumRegistry.undeployed).toEqual([])
  })
})

describe('MamoruActionPolicyV2 (spec 007, otto/mamoru#151)', () => {
  test('is deployed on Base at the address and code hash read on chain; the guardian is an EOA, not an entry', () => {
    // otto/mamoru#213: MamoruPauseGate is named before its deployment (contracts/action-policy/script/DeployPauseGate.s.sol).
    // otto/mamoru#251: MamoruPauseGate re-deployed bound to V3 on Base 2026-11-01 (DeployPauseGate.s.sol, nonce 5) and pinned.
    // otto/mamoru#293, #348: spec 010's T7 (deployed 2 Nov, guardian era) is retired unused; A1 is pinned as T8 (3 Nov).
    // otto/mamoru#410: MamoruActionPolicyV5 is named before its deployment (contracts/action-policy/script/DeployV5.s.sol).
    expect(baseRegistry.undeployed).toEqual([V5_UNDEPLOYED])
    expect(address('MamoruPauseGate', baseRegistry)).toBe('0xf939c0FF7F095BA2ED7DDaaCD2D75da9A8cdF4e7')
    // otto/mamoru#214: deployed on Monad 2026-10-27 (DeployMonad.s.sol) and pinned.
    expect(monadRegistry.undeployed).toEqual([V5_UNDEPLOYED])
    expect(isDeployed('MamoruGasPolicy', monadRegistry)).toBe(true)
    expect(address('MamoruGasPolicy', monadRegistry)).toBe('0xD62ab993c37A0b48E4593d83aF6C3555fc1B34fe')
    expect(address('MamoruActionPolicyV2', monadRegistry)).toBe('0xc50408916C253B9E9EeBC0308813eD6B470466Ac')
    expect(isDeployed('MamoruActionPolicyV2', baseRegistry)).toBe(true)
    expect(isDeployed('MamoruActionPolicyV2', monadRegistry)).toBe(true)
    expect(address('MamoruActionPolicyV2', baseRegistry)).toBe('0x9ef35e544C93A6722a13473AB9EF115f719bbE6B')
    expect(entry('MamoruActionPolicyV2', baseRegistry).codeHash).toBe('0x4a72ac333dd6c4b6fd81d586be5149dbea79aedd8aa28bb350f3600ab72570f9')
    expect(nameOf('0x9ef35e544C93A6722a13473AB9EF115f719bbE6B', baseRegistry)).toBe('MamoruActionPolicyV2')
    expect(isDeployed('MamoruGuardian', baseRegistry)).toBe(false)
    expect(entry('MamoruActionPolicyV2', monadRegistry).codeHash).toBe('0x816722100ff48de176030206d129049c751e8164e76d55e44d03be06862e7717')
    expect(isDeployed('UniActionPolicy', baseRegistry)).toBe(true)
  })
})

describe('ERC-4626 vaults of the stables bucket (otto/mamoru#186, #210)', () => {
  test('Morpho gtUSDCp and Aave waBasUSDC, both of Base USDC, the Aave proxy with its implementation pinned', () => {
    expect(entry('vault:gtUSDCp', baseRegistry)).toMatchObject({ kind: 'vault', asset: 'USDC', decimals: 18, address: '0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61' })
    expect(entry('vault:gtUSDCp', baseRegistry).implementation).toBeUndefined()
    expect(entry('vault:waBasUSDC', baseRegistry)).toMatchObject({
      kind: 'vault',
      asset: 'USDC',
      decimals: 6,
      address: '0xC768c589647798a6EE01A91FdE98EF2ed046DBD6',
      implementation: { address: '0xbCb167bDCF14a8F791d6f4A6EDd964aed2F8813B', codeHash: '0xa3445aa71780dcc4130aa745163660eb37cb5602bba8147f008192bf3777c6df' },
    })
    for (const r of registries) for (const e of r.entries.filter((x) => x.kind === 'vault')) expect(entry(e.asset ?? '', r).kind, e.name).toBe('token')
    // SESS-10's "venue Mamoru never calls" (steakUSDC) stays out of the registry.
    expect(nameOf('0xbeeF010f9cb27031ad51e3333f9aF9C6B1228183', baseRegistry)).toBeUndefined()
    expect(monadRegistry.entries.filter((e) => e.kind === 'vault')).toEqual([])
  })
})

describe('ethereum registry (#307)', () => {
  test("V4's stack sits at the same addresses as Base", () => {
    for (const name of V4_ONLY_STACK) expect(address(name, ethereumRegistry), name).toBe(address(name, baseRegistry))
    expect(address('TokenMessengerV2', ethereumRegistry)).toBe(address('TokenMessengerV2', baseRegistry))
  })

  test('the v1-v6 session policies are not there: a lookup fails loudly', () => {
    for (const name of ['TimeFramePolicy', 'UsageLimitPolicy', 'MamoruActionPolicyV3']) {
      expect(code(() => entry(name, ethereumRegistry)), name).toBe('POLICY_TARGET_NOT_IN_REGISTRY')
    }
  })
})

describe('spec 010 T7, retired unused (otto/mamoru#348)', () => {
  const T7 = {
    MamoruRegistry: '0x2a70976970964faB1FBadaFF2f0b3851C2Cb74C7',
    MamoruActionPolicyV4: '0xb1383F8E5045aFdcfF2031743d3c25082C8858a4',
    MamoruGasPolicyV2: '0xe58dad8B381FF93A28Aa2A43De80acb96F535C7B',
  } as const

  test('no chain pins a T7 address; each lists the three as retired', () => {
    for (const r of registries) {
      for (const [name, a] of Object.entries(T7)) {
        expect(nameOf(a, r), `${r.chain} ${name}`).toBeUndefined()
        expect(r.retired?.find((x) => x.address === a)?.name, `${r.chain} ${name}`).toBe(name)
      }
      expect(isDeployed('MamoruRegistry', r)).toBe(false)
      // The migration check is A1's too: same source, same CREATE2 salt, DeployV4.s.sol EXPECTED_CHECK.
      expect(address('MamoruMigrationCheck', r)).toBe('0xc04046b4649471875372FA9e800143491cD4fB31')
    }
  })

  test('a retired address pinned again is refused at load', () => {
    const raw = JSON.parse(readFileSync(new URL('../base.json', import.meta.url), 'utf8')) as { entries: unknown[]; retired: { name: string; address: string; codeHash: string }[] }
    const t7 = raw.retired[0]!
    raw.entries.push({ name: t7.name, kind: 'read', role: 'pinned again by mistake', address: t7.address, codeHash: t7.codeHash })
    expect(() => loadRegistryFile(raw)).toThrow(/retired/)
  })

  test('DeployV4.s.sol (A1) does not predict any T7 address', () => {
    const src = readFileSync(new URL('../../../contracts/action-policy/script/DeployV4.s.sol', import.meta.url), 'utf8').toLowerCase()
    for (const a of Object.values(T7)) expect(src.includes(a.toLowerCase().slice(2))).toBe(false)
  })
})

describe('the recovery module, one deployment per wait (otto/mamoru#615)', () => {
  const file = (recoveryModules: unknown) => ({ ...JSON.parse(readFileSync(new URL('../base.json', import.meta.url), 'utf8')), recoveryModules })
  const pin = { address: '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2', codeHash: `0x${'11'.repeat(32)}`, waitSeconds: 604_800, setUp: true }
  const other = { ...pin, address: '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b', waitSeconds: 1_209_600, setUp: undefined }

  test('one, and only one, is for new set-ups; none at all is a chain where it was not read', () => {
    expect(loadRegistryFile(file([pin, other])).recoveryModules).toEqual([{ ...pin, codeHash: pin.codeHash as `0x${string}`, address: pin.address as `0x${string}`, setUp: true }, { address: other.address as `0x${string}`, codeHash: other.codeHash as `0x${string}`, waitSeconds: 1_209_600 }])
    expect(loadRegistryFile(file(undefined)).recoveryModules).toEqual([])
    expect(() => loadRegistryFile(file([other]))).toThrow('only one, is for new set-ups')
    expect(() => loadRegistryFile(file([pin, { ...other, setUp: true }]))).toThrow('only one, is for new set-ups')
  })

  test('refused at load: one listed twice, no wait, no code hash', () => {
    expect(() => loadRegistryFile(file([pin, { ...other, address: pin.address.toLowerCase() }]))).toThrow('listed twice')
    for (const waitSeconds of [0, -1, 1.5, '604800']) expect(() => loadRegistryFile(file([{ ...pin, waitSeconds }]))).toThrow('has no wait')
    expect(() => loadRegistryFile(file([{ ...pin, codeHash: '0x' }]))).toThrow('has no code hash')
  })
})

describe('spec 010 A1 pinned as T8 (otto/mamoru#348)', () => {
  // Deployed 2026-11-03 by DeployV4.s.sol at main 7d8139f8; code hashes read on each chain after the deploy.
  const T8 = {
    MamoruV4Table: ['0x1e3a8EA397941791A6E5bcB797CC207deF563Ad3', '0x8c3bf4e20f30859b9bc9654de796632bbd6589e153873687fcba762db4880db5'],
    MamoruGasPolicyV2: ['0xEF86039BcCB06CDC1d16F3f424059D0084Da6C5C', '0xa85f9c3f11ef515578c4dd41481646245abfde007ba1a7c9f4689d8707e0ada1'],
    MamoruActionPolicyV4: ['0xCd278c96dC14d59ded497bE63c5c8E2De456f2d8', '0xf528a3695007591e38bfa96a01c55e588fb91a26d7af3aaffa3fa5f8d6236313'],
    MamoruV4Helper: ['0x305cA9b816c3a3D8760c610352de60F091D9B31A', '0x950baa67a23a7d2d6d6439be9c185d6897a7b25e812697728b5435aa3a169e59'],
    MamoruRemoteInit: ['0x57f2B890A42F49E2994820d292623Ebf3061a41c', '0xa25cf797c2f5afbaf601a82a0a52932ff43b4fc30a47ff082b793585b94afa1a'],
  } as const

  test('Base, Ethereum and Monad pin the same five contracts at the same addresses and code hashes; none of the five is undeployed', () => {
    for (const r of registries) {
      for (const name of r.undeployed) expect(Object.keys(T8), r.chain).not.toContain(name)
      for (const [name, [a, h]] of Object.entries(T8)) {
        expect(address(name, r), `${r.chain} ${name}`).toBe(a)
        expect(entry(name, r).codeHash, `${r.chain} ${name}`).toBe(h)
        expect(r.retired?.some((x) => x.address === a), `${r.chain} ${name}`).toBe(false)
      }
    }
  })

  test('DeployV4.s.sol expects the pinned table, gas policy, policy and check', () => {
    const src = readFileSync(new URL('../../../contracts/action-policy/script/DeployV4.s.sol', import.meta.url), 'utf8')
    expect(src).toContain(`EXPECTED_TABLE = ${T8.MamoruV4Table[0]};`)
    expect(src).toContain(`EXPECTED_GAS_POLICY = ${T8.MamoruGasPolicyV2[0]};`)
    expect(src).toContain(`EXPECTED_POLICY = ${T8.MamoruActionPolicyV4[0]};`)
    expect(src).toContain('EXPECTED_CHECK = 0xc04046b4649471875372FA9e800143491cD4fB31;')
  })
})
