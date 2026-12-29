import type { Context } from 'hono'
import { getAddress } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { readRecoveryWait } from '@mamoru/account/guardian'
import { registryFor } from '@mamoru/registry'
import type { AppEnv } from '../context.ts'
import { ReadError, rpc } from '../accounts/chain-funding.ts'
import type { ChainFetch } from '../accounts/other-chains.ts'
import { ownerRpcUrls } from '../accounts/safe-owners.ts'

/** The waits already read, for as long as the isolate lives: the code of a module never changes. */
const read = new WeakMap<ChainFetch, Map<string, number>>()

/**
 * otto/mamoru#615: how long a recovery waits on `module`, in seconds, from the module's own code on the chain, since the owner signs
 * a text that says it. One provider is enough: the code must be the pinned one, byte for byte. Null when none gives it; that is
 * not kept, and the next request asks again.
 */
export async function recoveryWaitOf(c: Context<AppEnv>, chainId: number, module: Address): Promise<number | null> {
  const fetcher = c.var.chainFetch
  const known = read.get(fetcher) ?? new Map<string, number>()
  read.set(fetcher, known)
  const at = `${chainId} ${getAddress(module)}`
  const had = known.get(at)
  if (had !== undefined) return had
  const urls = ownerRpcUrls(c.env, chainId)
  for (const [i, url] of urls.entries()) {
    let answered = false
    const getCode = async ({ address }: { address: Address }) => {
      const code = (await rpc(fetcher, url, 'eth_getCode', [address, 'latest'])) as Hex
      answered = true
      return code
    }
    try {
      const wait = await readRecoveryWait({ getCode }, module, registryFor(chainId))
      known.set(at, wait)
      return wait
    } catch (e) {
      // A foreign error may quote the provider's URL, which may carry its key: only our own words, about a code that did come.
      console.error('recovery wait not read', `chain ${chainId} provider ${i + 1} of ${urls.length}:`, e instanceof ReadError || answered ? (e as Error).message : 'bad answer')
    }
  }
  return null
}
