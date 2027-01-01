// otto/mamoru#642 (spec 018 RC-20): before a recovery file signs, the page asks three public nodes of each network, and two have to say the
// same. When one of them falls nobody at Mamoru sees it: it is the browser of the person that asks. So the operator of the home asks them too,
// seldom, as the page does and about a Safe of an account that can recover: it has to let our page read it, its newest block has to be one of
// now, and what it says of that Safe has to be what another one says. Only an alert comes of it. Nothing here decides anything of an account.
import { decodeFunctionResult, encodeFunctionData, multicall3Abi, type Hex } from 'viem'
import { address, registryFor, safeAbi } from '@mamoru/registry'
import type { Address } from '@mamoru/domain'
import { recoveryModules, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { SAFE_NETWORKS, type SafeChainId } from '@mamoru/account/guardian/every-safe'
import { PAGE_NODES } from '@mamoru/account/guardian/page-nodes'
import { isLoopback } from './rpc-proxy.ts'
import { logErr } from './metrics.ts'

export const PAGE_NODES_READ_MS = 30 * 60_000
/** As long as the page waits for one. */
const ANSWER_MS = 10_000
/** A node whose newest block is older than this does not show what was changed a moment ago. Ethereum has one each 12 seconds. */
export const PAGE_NODE_OLD_MS = 10 * 60_000

/** One Safe to ask about, on a network where somebody can recover. */
export type PageSafe = { chainId: SafeChainId; safe: Address }
/** What one of them said of that Safe, by what was asked; or why it is of no use to the page. */
type Said = { of: Map<string, string> } | { no: string }

export class PageNodes {
  /** Of each one, by its address: how many times in a row it was of no use, and whether that was told. */
  private readonly bad = new Map<string, { times: number; told: boolean }>()
  private running: Promise<void> | null = null

  constructor(
    /** The page that asks: a node that does not let it read the answer is of no use. */
    private readonly origin: string,
    /** One Safe for each network where somebody can recover now. */
    private readonly safes: () => PageSafe[],
    private readonly alert: (text: string) => void = (text) => logErr('[alert]', text),
    private readonly now: () => number = Date.now,
  ) {}

  /** One pass, and never two at once. It never fails. */
  read(): Promise<void> {
    return (this.running ??= this.pass()
      .catch((e) => logErr('[page-nodes] a pass did not end:', e))
      .finally(() => void (this.running = null)))
  }

  private async pass(): Promise<void> {
    const safes = this.safes()
    // Of a network where nobody can recover any more nothing is known, nor told.
    const asked = new Set(safes.flatMap((s) => PAGE_NODES[s.chainId]))
    for (const url of this.bad.keys()) if (!asked.has(url)) this.bad.delete(url)
    await Promise.all(safes.map((s) => this.network(s)))
  }

  private async network(s: PageSafe): Promise<void> {
    const urls = PAGE_NODES[s.chainId]
    const said = await Promise.all(urls.map((url) => this.ask(url, s)))
    const wrong = said.map((one, i) => ('no' in one ? one.no : otherwise(one.of, said.filter((_, j) => j !== i))))
    const well = wrong.filter((w) => !w).length
    for (const [i, url] of urls.entries()) {
      const was = this.bad.get(url)
      // A line of the log is cut at 160 characters, so this one is short.
      const name = `recovery page, ${SAFE_NETWORKS[s.chainId]}: ${new URL(url).host}`
      if (!wrong[i]) {
        if (was?.told) this.alert(`${name} is well again, ${well} of 3 are`)
        this.bad.delete(url)
        continue
      }
      const times = (was?.times ?? 0) + 1
      // Once can be one request that was lost, or a change between two answers.
      if (times > 1 && !was?.told) this.alert(`${name} ${wrong[i]}: ${well} of 3 are well${well < 2 ? ', no recovery starts there' : ''}`)
      this.bad.set(url, { times, told: times > 1 })
    }
  }

  /** As a browser does: it asks first whether our page may, and then it asks. Nothing of what a node writes goes in the log. */
  private async ask(url: string, { chainId, safe }: PageSafe): Promise<Said> {
    const signal = AbortSignal.timeout(ANSWER_MS)
    const lets = (r: Response) => [this.origin, '*'].includes(r.headers.get('access-control-allow-origin') ?? '')
    try {
      const may = await fetch(url, { method: 'OPTIONS', signal, headers: { origin: this.origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
      const headers = (may.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map((h) => h.trim())
      if (!may.ok || !lets(may) || !(headers.includes('content-type') || headers.includes('*'))) return { no: `does not let our page ask (${may.status})` }
      const registry = registryFor(chainId)!
      const calls = callsOf(chainId, safe)
      const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [calls.map(({ target, callData }) => ({ target, callData, allowFailure: true }))] })
      const r = await fetch(url, {
        method: 'POST',
        signal,
        headers: { origin: this.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: address('Multicall3', registry), data }, 'latest'] }),
      })
      if (!r.ok) return { no: `answers ${r.status}` }
      if (!lets(r)) return { no: 'does not let our page read its answer' }
      const { result } = (await r.json()) as { result?: Hex }
      if (!result) return { no: 'answers with an error' }
      const [time, ...of] = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data: result })
      const old = this.now() - Number(BigInt(time!.returnData)) * 1000
      if (of.length !== calls.length - 1) return { no: 'answers with less than it was asked' }
      if (!(old < PAGE_NODE_OLD_MS)) return { no: `is ${Math.round(old / 60_000)} minutes behind` }
      return { of: new Map(of.map((x, i) => [calls[i + 1]!.name, `${x.success} ${x.returnData}`])) }
    } catch {
      return { no: signal.aborted ? `does not answer in ${ANSWER_MS / 1000} s` : 'does not answer, or with something else' }
    }
  }
}

/** What the page asks of a Safe there, with the time of the block first, all of one block. */
function callsOf(chainId: SafeChainId, safe: Address): { name: string; target: Address; callData: Hex }[] {
  const registry = registryFor(chainId)!
  const module = (functionName: 'getGuardians' | 'threshold' | 'nonce') => encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName, args: [safe] })
  return [
    { name: 'time', target: address('Multicall3', registry), callData: encodeFunctionData({ abi: multicall3Abi, functionName: 'getCurrentBlockTimestamp' }) },
    ...recoveryModules(registry).flatMap(({ address: target }, i) => [
      { name: `module ${i + 1}`, target: safe, callData: encodeFunctionData({ abi: safeAbi, functionName: 'isModuleEnabled', args: [target] }) },
      { name: `guardians ${i + 1}`, target, callData: module('getGuardians') },
      { name: `threshold ${i + 1}`, target, callData: module('threshold') },
      { name: `nonce ${i + 1}`, target, callData: module('nonce') },
    ]),
  ]
}

/** On what it differs from each of the others that answered, or null: another one says the same, or there is none to compare it with. */
function otherwise(of: Map<string, string>, others: readonly Said[]): string | null {
  const differs = others.flatMap((o) => ('of' in o ? [[...of.keys()].filter((k) => o.of.get(k) !== of.get(k))] : []))
  if (!differs.length || differs.some((d) => !d.length)) return null
  // The kind is enough to look there, and not of which module.
  return `differs on ${[...new Set(differs.flat().map((k) => k.split(' ')[0]))].join(', ')}`
}

/** In the operator of the home, where the flags come from the app, and never in a shadow or on a fork: those nodes are of the real networks. */
export function pageNodesFor(o: { home: boolean; live: boolean; shadow: boolean; forked: boolean; settingsUrl?: string }, safes: () => PageSafe[]): PageNodes | null {
  return o.home && o.live && !o.shadow && !o.forked && o.settingsUrl && !isLoopback(o.settingsUrl) ? new PageNodes(new URL(o.settingsUrl).origin, safes) : null
}
