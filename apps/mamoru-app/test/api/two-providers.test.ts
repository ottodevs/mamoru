import { afterEach, beforeEach, expect, spyOn, test, type Mock } from 'bun:test'
import type { Address } from '@mamoru/domain'
import { readFollowerOwners } from '../../src/api/accounts/backup-owner.ts'
import { fundingRpcUrls } from '../../src/api/accounts/chain-funding.ts'
import { providerUrls } from '../../src/api/accounts/other-chains.ts'
import { ownerRpcCounts, ownerRpcUrls, readGuardiansTwice, readNonceTwice, readOwnersTwice } from '../../src/api/accounts/safe-owners.ts'
import { K2, SHARED, world } from './second-passkey-world.ts'

// otto/mamoru#670: what two providers have to say alike is said by two of different domains. Two addresses of one provider are one opinion.

const [A1, A2, B1, C1] = ['https://a1.one.test/rpc', 'https://a2.one.test/rpc', 'https://b1.two.test/rpc', 'https://c1.three.test/rpc']
const OTHER: Address[] = [SHARED]

let log: Mock<typeof console.error>
beforeEach(() => void (log = spyOn(console, 'error').mockImplementation(() => {})))
afterEach(() => void log.mockRestore())

const account = async () => {
  const w = world()
  await w.open([K2.proxy, SHARED])
  const owners = (urls: string[]) => readOwnersTwice(w.chainFetch, urls, 8453, w.address).then((r) => (r.kind === 'safe' ? r.owners.length : r.kind === 'unread' && r.differ ? 'differ' : r.kind))
  const follower = (urls: string[], quorum?: number) => readFollowerOwners(w.chainFetch, urls, w.address, { chainId: 8453, known: true, ...(quorum ? { quorum } : {}) }).then((r) => (r.kind === 'safe' ? r.owners.length : r.kind))
  return { w, owners, follower }
}

test('the first two that are asked are of two providers, whatever the order they are written in, and one address is asked once', async () => {
  const { w } = await account()
  const at = (env: Record<string, string>, id: number) => ownerRpcUrls({ ...w.h.env, ...env }, id)
  expect(at({ MONAD_RPC_URLS: [A1, A2, B1].join() }, 143)).toEqual([A1, B1, A2])
  expect(at({ BASE_RPC_URLS: [A1, A1, A2, B1, C1].join() }, 8453)).toEqual([A1, B1, C1])
  // Ethereum has two settings: the order is the one of both.
  expect(at({ ETHEREUM_RPC_URLS: [A1, A2].join(), ETH_RPC_URL: [A1, B1, C1].join() }, 1)).toEqual([A1, B1, C1])
  expect(at({ MONAD_RPC_URLS: [B1, A1].join() }, 143)).toEqual([B1, A1])
  // Another provider is found after three addresses of the first, in either setting.
  const A3 = 'https://a3.one.test/rpc'
  for (const env of [{ ETHEREUM_RPC_URLS: [A1, A2, A3, B1].join(), ETH_RPC_URL: A1 }, { ETHEREUM_RPC_URLS: '', ETH_RPC_URL: [A1, A2, A3, B1].join() }]) expect(at(env, 1)).toEqual([A1, B1, A2])
  // And by whoever reads a network from its setting, one provider or more.
  const last = [A1, A2, A3, B1].join()
  for (const urls of [providerUrls(last), fundingRpcUrls({ ...w.h.env, BASE_RPC_URLS: last }, 8453), fundingRpcUrls({ ...w.h.env, MONAD_RPC_URLS: last }, 143)]) expect(urls).toEqual([A1, B1, A2])
  // A host with a final dot is that host, and an address is no name to cut: two that end alike are two.
  const [dot, ip, ip2, ip6] = ['https://a2.one.test./rpc', 'https://10.0.0.1/rpc', 'https://10.9.0.1/rpc', 'https://[2001:db8::1]/rpc']
  expect([providerUrls([A1, dot, B1].join()), providerUrls([ip, ip2, B1].join()), providerUrls([ip, `${ip}2`, ip6].join())]).toEqual([[A1, B1, dot], [ip, ip2, B1], [ip, ip6, `${ip}2`]])
  // The counts are of the three that are asked.
  expect(ownerRpcCounts({ ...w.h.env, MONAD_RPC_URLS: [A1, A2, B1].join(), BASE_RPC_URLS: [A1, A2, B1, C1].join(), ETHEREUM_RPC_URLS: A1, ETH_RPC_URL: A2 })).toEqual({ 1: { addresses: 2, domains: 1 }, 143: { addresses: 3, domains: 2 }, 8453: { addresses: 3, domains: 3 } })
})

test('three addresses of two providers: one of the two that the same provider has can be down; without the other provider nobody agrees', async () => {
  const urls = [A1, B1, A2]
  for (const [down, want] of [[[], 2], [['a1.'], 2], [['a2.'], 2], [['b1.'], 'unread'], [['a1.', 'a2.'], 'unread'], [['a1.', 'b1.'], 'unread']] as [string[], number | string][]) {
    const { w, owners, follower } = await account()
    for (const d of down) w.broken.set(d, 'down')
    expect([down, await owners(urls), await follower(urls)]).toEqual([down, want, want])
    for (const read of [readNonceTwice, readGuardiansTwice]) expect([down, (await read(w.chainFetch, urls, 8453, w.address)).kind]).toEqual([down, want === 2 ? 'safe' : 'unread'])
  }
})

test('one provider that says another thing twice does not win over the other one', async () => {
  const { w, owners, follower } = await account()
  for (const a of ['a1.', 'a2.']) w.broken.set(a, OTHER)
  expect([await owners([A1, B1, A2]), await owners([A1, A2, B1]), await follower([A1, B1, A2])]).toEqual(['differ', 'differ', 'unread'])
  // With a third one, the two that say the same.
  expect(await owners([A1, B1, C1, A2])).toBe(2)
  // And nobody says otherwise when only that one was heard: that is an account not read, not one they do not agree on.
  w.broken.set('b1.', 'down')
  expect(await owners([A1, B1, A2])).toBe('unread')
  expect(log.mock.calls.filter(([l]) => String(l).includes('no two providers agree'))).toHaveLength(2)
})

test('two that say the same from before the block that is known already are told from one that was not read', async () => {
  const { w } = await account()
  expect(await readOwnersTwice(w.chainFetch, [A1, B1], 8453, w.address, 100)).toMatchObject({ kind: 'safe', block: 100 })
  expect(await readOwnersTwice(w.chainFetch, [A1, B1], 8453, w.address, 101)).toMatchObject({ kind: 'unread', differ: [{ block: 100 }, { block: 100 }] })
  expect(log.mock.calls.at(-1)).toEqual(['owners read: no two providers agree', 'chain 8453, 2 behind block 101'])
})

test('two addresses of one provider are not two, and nothing is asked of them', async () => {
  const { w, owners, follower } = await account()
  const n = w.reads.length
  expect(await owners([A1, A2])).toBe('unread')
  expect(w.reads).toHaveLength(n)
  expect(log.mock.calls.at(-1)).toEqual(['owners read: two providers are needed', 'chain 8453: 1 configured, 2 addresses'])
  // A follower's own read asks for two where there are two, as before; where two are asked for, these are one.
  expect(await follower([A1, A2])).toBe(2)
  const m = w.reads.length
  expect([await follower([A1, A2], 2), w.reads.length]).toEqual(['unread', m])
})
