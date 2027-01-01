// otto/mamoru#642 (spec 018 RC-20): the public nodes that the page asks itself before a recovery file signs, three for each network, each of
// another operator. Two of them have to say the same. Here and not in the page, so that an operator can watch the ones the page asks: one that
// stops answering is seen in nobody's log but the browser's. No viem here. These are not the providers that an operator reads
// through. Who runs each, and what to do when one falls: docs/process/rpc-providers.md.
import type { SafeChainId } from './every-safe.ts'

export const PAGE_NODES: Readonly<Record<SafeChainId, readonly [string, string, string]>> = {
  8453: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://gateway.tenderly.co/public/base'],
  1: ['https://ethereum-rpc.publicnode.com', 'https://cloudflare-eth.com', 'https://gateway.tenderly.co/public/mainnet'],
  // Not `rpc`, `rpc1` or `rpc-mainnet.monadinfra.com`: Monad says of its own that they are not for production.
  143: ['https://rpc2.monad.xyz', 'https://monad-mainnet.drpc.org', 'https://gateway.tenderly.co/public/monad'],
}
