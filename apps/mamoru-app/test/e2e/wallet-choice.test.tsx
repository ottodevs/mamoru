import { describe, expect, test } from 'bun:test'
import type { EIP1193Provider } from 'viem'
import { walletConnectProjectId } from '../../src/api/env.ts'
import { walletChoices, walletConnectId, type InjectedWallet } from '../../src/web/lib/wallets.ts'

// otto/mamoru#593: what "Add a wallet" offers. A phone's browser has no injected wallet: WalletConnect, when configured.

const ID = '5a7e0000000000000000000000000000'
const provider = { request: async () => [] } as unknown as EIP1193Provider
const metamask: InjectedWallet = { id: 'io.metamask', name: 'MetaMask', icon: '', provider }
const rabby: InjectedWallet = { id: 'io.rabby', name: 'Rabby', icon: '', provider }

describe('walletChoices', () => {
  test('injected wallets as before, WalletConnect not added beside them', () => {
    expect(walletChoices([metamask], ID)).toEqual([{ kind: 'injected', wallet: metamask }])
    expect(walletChoices([metamask, rabby], ID).map((c) => c.kind)).toEqual(['injected', 'injected'])
    expect(walletChoices([metamask], undefined)).toEqual([{ kind: 'injected', wallet: metamask }])
  })
  test('no injected wallet (a phone): WalletConnect with the project id', () => {
    expect(walletChoices([], ID)).toEqual([{ kind: 'walletconnect', projectId: ID }])
  })
  test('no injected wallet and no project id: nothing (the button stays off)', () => {
    expect(walletChoices([], undefined)).toEqual([])
  })
})

describe('walletConnectId', () => {
  test('/api/config first, then the build value', () => {
    expect(walletConnectId(ID, undefined)).toBe(ID)
    expect(walletConnectId(undefined, ID)).toBe(ID)
    expect(walletConnectId(` ${ID} `, undefined)).toBe(ID)
    const other = '5a7e1111111111111111111111111111'
    expect(walletConnectId(ID, other)).toBe(ID)
    expect(walletConnectId('nope', other)).toBe(other)
  })
  test('anything that is not 32 hex characters is none', () => {
    for (const v of [undefined, '', '   ', 'abc', `${ID}0`, 'z'.repeat(32), '<script>'.padEnd(32, 'a')]) expect(walletConnectId(v, undefined)).toBeUndefined()
  })
})

describe('the Worker hands out the project id only with its shape', () => {
  test('a 32-hex var or secret', () => {
    expect(walletConnectProjectId({ WALLETCONNECT_PROJECT_ID: ID })).toBe(ID)
    expect(walletConnectProjectId({ WALLETCONNECT_PROJECT_ID: `${ID}\n` })).toBe(ID)
  })
  test('unset or malformed: absent', () => {
    expect(walletConnectProjectId({})).toBeUndefined()
    expect(walletConnectProjectId({ WALLETCONNECT_PROJECT_ID: 'not-an-id' })).toBeUndefined()
  })
})
