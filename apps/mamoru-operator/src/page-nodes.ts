// otto/mamoru#642 (spec 018 RC-20): before a recovery file signs, the page asks three public nodes of each network, and two have to say the
// same. When one of them falls nobody at Mamoru sees it: it is the browser of the person that asks. So the operator of the home asks them too,
// seldom and as the page does, about a contract that is nobody's and whose state never changes: it has to let our page read it, its newest block
// has to be one of now, and its answers have to be the ones that are known. Only an alert comes of it. Nothing here decides anything of an account.
import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult, multicall3Abi, parseAbi, type Abi, type Hex } from 'viem'
import { address, registryFor, safeAbi } from '@mamoru/registry'
import type { Address } from '@mamoru/domain'
import { recoveryModules, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { SAFE_NETWORKS, type SafeChainId } from '@mamoru/account/guardian/every-safe'
import { PAGE_NODES } from '@mamoru/account/guardian/page-nodes'
import { boundedText } from './admission.ts'
import { isLoopback } from './rpc-proxy.ts'
import { logErr } from './metrics.ts'

export const PAGE_NODES_READ_MS = 30 * 60_000
/** What is known is in memory, so the first one is soon after a start. */
export const PAGE_NODES_FIRST_MS = 2 * 60_000
/** As long as the page waits for one. */
const ANSWER_MS = 10_000
/** A node whose newest block is older than this does not show what was changed a moment ago. Ethereum has one each 12 seconds. */
export const PAGE_NODE_OLD_MS = 10 * 60_000
/** For all of them: each request has its own end, and one that did not take it would leave nobody watching from then on. */
export const PAGE_NODES_PASS_MS = 60_000
/** How far the clock of this machine can be behind the one of a network. */
export const PAGE_NODE_AHEAD_MS = 60_000
/** Of one answer, which has less than 12 KB: this process moves money, and what a node sends is read no further. Not packed either, for a few KB can be many MB once they are open. */
export const PAGE_NODE_MOST_BYTES = 64 * 1024

/** Of a node or of a network: in which of the last three passes it was bad, why the last time, and what ops was told of it and is still so. */
type Seen = { bad: boolean[]; why: string | null; told: string | null }
/** Why a node is of no use to the page. */
class NoUse extends Error {}

export class PageNodes {
  /** By the address of the node, or by the network. */
  private readonly seen = new Map<string, Seen>()
  private running: Promise<void> | null = null
  private passes = 0

  constructor(
    /** The page that asks: a node that does not let it read the answer is of no use. */
    private readonly origin: string,
    /** The networks that the page would ask about now. */
    private readonly networks: () => readonly SafeChainId[],
    /** An error of ours, without the secrets of a provider. */
    private readonly scrub: (text: string) => string,
    private readonly alert: (text: string) => void = (text) => logErr('[alert]', text),
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    setTimeout(() => void this.read(), PAGE_NODES_FIRST_MS).unref?.()
    setInterval(() => void this.read(), PAGE_NODES_READ_MS).unref?.()
  }

  /** One pass, and never two at once. It never fails, and it always ends. */
  read(): Promise<void> {
    return (this.running ??= this.once())
  }

  private async once(): Promise<void> {
    let late: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([this.pass(++this.passes), new Promise((_, no) => (late = setTimeout(() => no(new Error(`it took more than ${PAGE_NODES_PASS_MS / 1000} s`)), PAGE_NODES_PASS_MS)))])
    } catch (e) {
      logErr('[page-nodes] a pass did not end:', this.scrub(e instanceof Error ? e.message : String(e)))
    } finally {
      clearTimeout(late)
      this.running = null
    }
  }

  private async pass(n: number): Promise<void> {
    const on = this.networks()
    for (const chainId of [8453, 1, 143] as const) {
      if (on.includes(chainId)) continue
      const of = [String(chainId), ...PAGE_NODES[chainId]]
      if (of.some((key) => this.seen.get(key)?.told)) this.alert(`recovery page, ${SAFE_NETWORKS[chainId]}: nobody can recover there now, so its nodes are not asked any more`)
      for (const key of of) this.seen.delete(key)
    }
    await Promise.all(on.map((chainId) => this.network(chainId, n)))
  }

  private async network(chainId: SafeChainId, n: number): Promise<void> {
    const urls = PAGE_NODES[chainId]
    const said = await Promise.all(urls.map((url) => this.ask(url, chainId)))
    const why = said.filter((w) => w !== undefined)
    // Nobody can recover there since it was asked, so the next pass ends it; or that one runs already.
    if (why.length < urls.length || !this.networks().includes(chainId) || n !== this.passes) return
    const hosts = urls.map((url) => new URL(url).host)
    const bad = hosts.filter((_, i) => why[i] !== null)
    const well = urls.length - bad.length
    // What a person would see is of the network: two nodes that fail by turns leave one, and neither has to be down for long. So only its line speaks of
    // a start. A line of the log is cut at 160 characters.
    const net = this.turn(String(chainId), well < 2 ? 'less than two' : null)
    if (net === 'bad') this.alert(`recovery page: no recovery starts on ${SAFE_NETWORKS[chainId]}, ${well} of 3 nodes are well: not ${bad.join(', ')}`)
    if (net === 'well') this.alert(`recovery page: recoveries start on ${SAFE_NETWORKS[chainId]} again, ${well} of 3 nodes are well`)
    for (const [i, url] of urls.entries()) {
      const turn = this.turn(url, why[i]!)
      if (turn) this.alert(`recovery page, ${SAFE_NETWORKS[chainId]}: ${hosts[i]} ${turn === 'well' ? 'is well again' : why[i]}: ${well} of 3 are well`)
    }
  }

  /**
   * What ops has to hear of it after this pass. Bad in two of the last three, and not once: that can be one request that was lost. So one that
   * comes and goes is told too. Well when it was so twice in a row. Another reason is told when it was the one of two passes in a row.
   */
  private turn(key: string, why: string | null): 'bad' | 'well' | null {
    const was = this.seen.get(key) ?? { bad: [], why: null, told: null }
    const bad = [...was.bad, why !== null].slice(-3)
    const open = why !== null && (was.told === null ? bad.filter(Boolean).length > 1 : why !== was.told && why === was.why)
    const close = was.told !== null && !bad.slice(-2).includes(true)
    this.seen.set(key, { bad, why, told: open ? why : close ? null : was.told })
    return open ? 'bad' : close ? 'well' : null
  }

  /**
   * Why it is of no use to the page, or null. As a browser does: it asks first whether our page may, and then it asks. Nothing of what a node writes
   * goes in the log. Undefined: it was not asked, for nobody can recover there any more.
   */
  private async ask(url: string, chainId: SafeChainId): Promise<string | null | undefined> {
    const late = AbortSignal.timeout(ANSWER_MS)
    const over = new AbortController()
    // To no other address than the one of the list, and what is not read of an answer is dropped at the end.
    const send = async (method: 'OPTIONS' | 'POST', headers: Record<string, string>, body?: string) => {
      const r = await fetch(url, { method, redirect: 'error', decompress: false, signal: AbortSignal.any([late, over.signal]), headers: { origin: this.origin, 'accept-encoding': 'identity', ...headers }, ...(body ? { body } : {}) })
      // Of what is before the node, and one thing: which of them comes can change each time.
      if ([502, 503, 504].includes(r.status)) throw new NoUse('answers 502, 503 or 504')
      return r
    }
    const lets = (r: Response) => [this.origin, '*'].includes(r.headers.get('access-control-allow-origin') ?? '')
    const post = async (method: 'eth_call' | 'eth_getCode', params: unknown[]): Promise<Hex> => {
      const r = await send('POST', { 'content-type': 'application/json' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
      if (!r.ok) throw new NoUse(`answers ${r.status}`)
      if (!lets(r)) throw new NoUse('does not let our page read its answer')
      const text = await boundedText(r, PAGE_NODE_MOST_BYTES, ANSWER_MS)
      if (text === null) throw new NoUse('answers with more than it was asked')
      const { result } = JSON.parse(text) as { result?: Hex }
      if (!result) throw new NoUse('answers with an error')
      return result
    }
    try {
      const may = await send('OPTIONS', { 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' })
      const headers = (may.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map((h) => h.trim())
      if (!may.ok || !lets(may) || !(headers.includes('content-type') || headers.includes('*'))) return `does not let our page ask (${may.status})`
      if (!this.networks().includes(chainId)) return undefined
      const multicall = address('Multicall3', registryFor(chainId)!)
      const calls = callsOf(chainId)
      const time = { target: multicall, callData: encodeFunctionData({ abi: multicall3Abi, functionName: 'getCurrentBlockTimestamp' }) }
      const args = [[time, ...calls].map(({ target, callData }) => ({ target, callData, allowFailure: false }))] as const
      const [data, code] = await Promise.all([post('eth_call', [{ to: multicall, data: encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args }) }, 'latest']), post('eth_getCode', [multicall, 'latest'])])
      const [at, ...of] = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data })
      const old = this.now() - Number(BigInt(at!.returnData)) * 1000
      if (old >= PAGE_NODE_OLD_MS) return `is ${PAGE_NODE_OLD_MS / 60_000} minutes behind or more`
      if (old < -PAGE_NODE_AHEAD_MS) return 'has a block of the future'
      const wrong = calls.flatMap(({ name, is }, i) => (of[i]?.success && of[i].returnData === is ? [] : [name])).concat(code.length > 2 ? [] : 'code')
      return wrong.length ? `is wrong about ${[...new Set(wrong)].join(', ')}` : null
    } catch (e) {
      if (e instanceof NoUse) return e.message
      return late.aborted ? `does not answer in ${ANSWER_MS / 1000} s` : 'does not answer, or with something else'
    } finally {
      over.abort()
    }
  }
}

/**
 * What the page asks of a Safe there, of Safe's own contract that every Safe runs (`SafeL2_141`), and what each answer has to be. It is a Safe with no
 * owner, so nobody can change it: a threshold of one, which a node that lost the state does not have, no module and no guardian.
 */
function callsOf(chainId: SafeChainId): { name: string; target: Address; callData: Hex; is: Hex }[] {
  const registry = registryFor(chainId)!
  const [safe, multicall] = [address('SafeL2_141', registry), address('Multicall3', registry)]
  const call = (name: string, target: Address, abi: Abi, functionName: string, args: readonly unknown[], result: unknown) => ({ name, target, callData: encodeFunctionData({ abi, functionName, args }), is: encodeFunctionResult({ abi, functionName, result }) })
  return [
    call('network', multicall, parseAbi(['function getChainId() view returns (uint256)']), 'getChainId', [], BigInt(chainId)),
    call('Safe', safe, safeAbi, 'getThreshold', [], 1n),
    ...recoveryModules(registry).flatMap(({ address: module }) => [
      call('Safe', safe, safeAbi, 'isModuleEnabled', [module], false),
      call('guardians', module, socialRecoveryModuleAbi, 'getGuardians', [safe], []),
      call('guardians', module, socialRecoveryModuleAbi, 'threshold', [safe], 0n),
      call('guardians', module, socialRecoveryModuleAbi, 'isGuardian', [safe, multicall], false),
      call('nonce', module, socialRecoveryModuleAbi, 'nonce', [safe], 0n),
    ]),
  ]
}

/** In the operator of the home, where the flags come from the app, and never in a shadow or on a fork: those nodes are of the real networks. */
export function pageNodesFor(o: { home: boolean; live: boolean; shadow: boolean; forked: boolean; settingsUrl?: string }, networks: () => readonly SafeChainId[], scrub: (text: string) => string): PageNodes | null {
  return o.home && o.live && !o.shadow && !o.forked && o.settingsUrl && !isLoopback(o.settingsUrl) ? new PageNodes(new URL(o.settingsUrl).origin, networks, scrub) : null
}
