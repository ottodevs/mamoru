// otto/mamoru#675: a signer added to the account or removed from it, line by line: the proof of a new one, then one approval on
// each network the account has a Safe on. What is under way lives here, one per account and outside the panel, so closing the
// panel neither stops it nor asks for anything twice; after a reload it is read again from the server and the chains
// (`resumeRun`), with a small record of this browser only for what they cannot tell (a passkey just created, an approval just sent).
// The panel draws it (components/approval-steps.tsx) and calls `press` from its one button. No viem here: `RunDeps.lib` has it.
import type { Address, Hex } from '@mamoru/domain'
import type { EIP1193Provider } from 'viem'
import { useSyncExternalStore } from 'react'
import { ApiRequestError, type ApiClient, type SignerNetworks } from '../api/client.ts'
import type { BackupToSign, CreatedPasskey, PendingPasskey, ReadyAdd, ReadyFollow } from './account-security.ts'
import { errorText } from './owner-flow.ts'
import { passkeyProblemOf } from './passkey-problem.ts'
import type { SecondPasskey } from './second-passkey.ts'
import type { ReadyRemoval } from './signers.ts'

export const BASE = 8453
/** The networks an account can have a Safe on, as the Security screens name them. */
export const networkName = (chainId: number): string => (chainId === 1 ? 'Ethereum' : chainId === 143 ? 'Monad' : 'Base')
/** "Base", "Base and Monad", "Base, Monad and Ethereum". */
export const networkList = (chains: readonly number[]): string => chains.map(networkName).join(', ').replace(/, ([^,]*)$/, ' and $1')

export const runCopy = {
  cancelled: 'The passkey prompt was closed, so nothing was signed.',
  notCreated: 'The passkey prompt was closed, so no passkey was created.',
  others: 'Another passkey of your account can approve too: the next prompt offers it.',
  failed: 'The passkey did not work, so nothing was signed.',
  walletCancelled: 'Cancelled in your wallet.',
  confirmExpired: 'That approval expired. Confirm it again.',
  approveExpired: 'That approval expired. This is a new one.',
  notRecorded: 'The new passkey is on Base, and Mamoru could not save its details.',
  notYet: (network: string) => `${network} has not confirmed it yet.`,
  notThere: (network: string) => `It did not reach ${network}. Approve it again.`,
  notOnBase: 'It did not reach Base. Start this step again.',
  networksUnread: 'Mamoru could not check your other networks just now.',
}

type AccountLib = typeof import('./account-security.ts')
export type RunDeps = {
  api: ApiClient
  lib: AccountLib
  /** Only for a removal. */
  removal?: Pick<typeof import('./signers.ts'), 'prepareOwnerRemoval' | 'approveRemoval'>
  accountKey: string
  home: Address
  /** The passkey this device signed in with. */
  credential: string | undefined
  beta: boolean
  /** The account changed on chain: whoever shows it reads it again. */
  changed: () => void
}

/** What the button of the line does. */
type Work =
  | { do: 'create' }
  | { do: 'wallet'; connect: () => Promise<EIP1193Provider> }
  | { do: 'confirm'; created: CreatedPasskey }
  /** The same new passkey with a proof of its own again. */
  | { do: 'again'; second: SecondPasskey }
  | { do: 'add'; ready: ReadyAdd; redo: Work | null }
  | { do: 'record'; second: PendingPasskey }
  | { do: 'prepare-removal' }
  | { do: 'remove'; ready: ReadyRemoval }
  /** Base may have it: look. `redo`: once it clearly did not arrive. */
  | { do: 'seen'; redo: Work }
  | { do: 'networks' }
  | { do: 'look' }
  | { do: 'follow'; follow: ReadyFollow }
  /** Nothing of it can go on: back to what the step offers. */
  | { do: 'drop' }

export type RunLine = 'create' | 'confirm' | number | 'end'
export type SignerRun = {
  id: number
  op: 'add' | 'remove'
  kind: 'passkey' | 'wallet'
  /** The owner that is added or removed, once it is known. */
  who?: string
  /** The networks to approve on, Base first; `known` once the account's own were read. */
  chains: number[]
  known: boolean
  /** Only the networks are listed: a removal, or an earlier signer that another network still waits for. */
  short?: true
  at: RunLine
  /** `tap`: the person's turn. `prompt`: the device or the wallet is asking. `ready`: Mamoru gets the next approval ready. `network`: approved, and the network confirms it. */
  doing: 'tap' | 'prompt' | 'ready' | 'network'
  work: Work
  error?: string
  /** What goes on once this one ends: the add or the removal that had to wait for it. */
  then?: SignerRun
  since: number
}

// ---- the runs of this page ------------------------------------------------------------------------------------------------

const runs = new Map<string, SignerRun>()
const listeners = new Set<() => void>()
let ids = 0
export const runKey = (accountKey: string, home: string): string => `${accountKey}:${home.toLowerCase()}`
const keyOf = (d: Pick<RunDeps, 'accountKey' | 'home'>) => runKey(d.accountKey, d.home)
export const runOf = (key: string): SignerRun | undefined => runs.get(key)
function put(key: string, run: SignerRun | null): void {
  if (run) runs.set(key, run)
  else runs.delete(key)
  for (const l of listeners) l()
}
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
export const useSignerRun = (key: string): SignerRun | undefined => useSyncExternalStore(subscribe, () => runs.get(key), () => undefined)

export const isBusy = (run: SignerRun): boolean => run.at !== 'end' && run.doing !== 'tap'
/** Nothing of it is on a network yet, and nobody is asked now. */
const unsent = (run: SignerRun) => run.doing === 'tap' && (run.at === 'create' || run.at === 'confirm' || (run.at === BASE && ['add', 'remove', 'prepare-removal', 'again', 'wallet'].includes(run.work.do)))
/** How long an add that reached no network is kept for a panel that opens again. */
export const KEEP_MS = 10 * 60_000

/** Its screen closed: what ended was seen, and what was not begun is not kept. A removal that was not approved is left alone. `op`: only a run of that kind. */
export function leaveRun(key: string, op?: SignerRun['op']): void {
  const run = runs.get(key)
  if (run && (!op || run.op === op) && (run.at === 'end' || (run.at === 'create' && run.doing === 'tap' && run.work.do !== 'again') || (run.op === 'remove' && unsent(run)))) put(key, null)
}

/** The panel opened: an add that reached no network and was left for long gives its place to the buttons. */
export function openRun(key: string, now = Date.now()): void {
  const run = runs.get(key)
  if (run && unsent(run) && now - run.since > KEEP_MS) put(key, null)
}

/** Changes the run while it is still the one with that id; an error lasts until the next change. */
function set(d: RunDeps, id: number, patch: Partial<SignerRun>): boolean {
  const run = runs.get(keyOf(d))
  if (run?.id !== id) return false
  const { error: _, ...rest } = run
  put(keyOf(d), { ...rest, ...patch })
  return true
}

// ---- the record for a reload ------------------------------------------------------------------------------------------------

/** Public data only: the add's transaction as prepared and the new passkey's public key. */
type Kept = { op: 'add' | 'remove'; kind: 'passkey' | 'wallet'; who: string; since: number; second?: PendingPasskey; prepared?: BackupToSign; sent?: true }
const KEPT = 'mamoru.signerRun.'
/** Past this a sent approval is not waited for any more: the chain has it or it never will. */
const SENT_MS = 30 * 60_000
function keep(accountKey: string, k: Kept | null): void {
  try {
    if (k) localStorage.setItem(KEPT + accountKey, JSON.stringify(k))
    else localStorage.removeItem(KEPT + accountKey)
  } catch {
    // Storage off: it goes on while the page stays open.
  }
}
function kept(accountKey: string, now: number): Kept | null {
  try {
    const k = JSON.parse(localStorage.getItem(KEPT + accountKey) ?? 'null') as Kept | null
    if (!k || typeof k.who !== 'string' || typeof k.since !== 'number') return null
    return now - k.since < (k.sent ? SENT_MS : KEEP_MS) ? k : null
  } catch {
    return null
  }
}
/** This browser sent a removal, and nothing said yet that it is on every network. */
export const removalSent = (accountKey: string): boolean => kept(accountKey, Date.now())?.op === 'remove'
const pendingOf = (s: SecondPasskey): PendingPasskey => ({ credentialId: s.credentialId, x: s.x as Hex, y: s.y as Hex, proxy: s.owner.address })

// ---- start and resume --------------------------------------------------------------------------------------------------------

const chainsOf = (n: SignerNetworks | undefined): Pick<SignerRun, 'chains' | 'known'> => ({ chains: [BASE, ...(n?.networks.map((x) => x.chainId) ?? [])], known: !!n })

/** The list with its first line to do. Nothing is asked until its button is pressed. */
export function startAdd(d: Pick<RunDeps, 'accountKey' | 'home'>, how: 'passkey' | (() => Promise<EIP1193Provider>), networks: SignerNetworks | undefined): void {
  const run = runs.get(keyOf(d))
  if (run && isBusy(run)) return
  keep(d.accountKey, null)
  put(keyOf(d), { id: ++ids, op: 'add', kind: how === 'passkey' ? 'passkey' : 'wallet', ...chainsOf(networks), at: 'create', doing: 'tap', work: how === 'passkey' ? { do: 'create' } : { do: 'wallet', connect: how }, since: Date.now() })
}

/** A removal the owner confirmed: it is prepared at once, and its first approval is the first line. */
export function startRemoval(d: RunDeps, owner: string, kind: SignerRun['kind'], networks: SignerNetworks | undefined): void {
  const run = runs.get(keyOf(d))
  if (run && isBusy(run)) return
  put(keyOf(d), { id: ++ids, op: 'remove', kind, who: owner, ...chainsOf(networks), short: true, at: BASE, doing: 'tap', work: { do: 'prepare-removal' }, since: Date.now() })
  press(d)
}

/** The account's networks were read after the run began: its lines say so before their turn comes. */
export function knowNetworks(key: string, networks: SignerNetworks): void {
  const run = runs.get(key)
  if (run && !run.known && run.at !== 'end') put(key, { ...run, ...chainsOf(networks) })
}

/**
 * What an account left half way, from what the server and the chains say of it now. `stranded`: a passkey of this browser that is
 * on the account and that Mamoru has no details of. Answers whether there was anything.
 */
export function resumeRun(d: RunDeps, networks: SignerNetworks, stranded: PendingPasskey | null, now = Date.now()): boolean {
  if (runs.has(keyOf(d))) return false
  const k = kept(d.accountKey, now)
  const { signer } = networks
  const left = networks.networks.find((n) => ['behind', 'behind-remove', 'pending'].includes(n.state))
  const begin = (run: Pick<SignerRun, 'op' | 'kind' | 'at' | 'work'> & Partial<SignerRun>, go: boolean) => {
    put(keyOf(d), { id: ++ids, ...chainsOf(networks), doing: 'tap', since: k?.since ?? now, ...run })
    if (go) press(d)
    return true
  }
  const onBase = !!k && !!signer?.onBase && signer.address.toLowerCase() === k.who.toLowerCase()
  if (k?.sent && (k.op === 'remove' ? !left : !onBase && !stranded)) return begin({ op: k.op, kind: k.kind, who: k.who, at: BASE, work: { do: 'seen', redo: { do: 'drop' } }, ...(k.op === 'remove' ? { short: true as const } : {}) }, true)
  // Its details first, before any other network. The owners may have been read just before Base had it: this browser's own list
  // of what it did not save, against the signer the networks were read with, says it too.
  const unsaved = stranded ?? (signer?.onBase ? d.lib.pendingPasskeys(d.accountKey).find((p) => p.proxy.toLowerCase() === signer.address.toLowerCase()) : undefined)
  if (unsaved) return begin({ op: 'add', kind: 'passkey', who: unsaved.proxy, at: BASE, work: { do: 'record', second: unsaved } }, true)
  if (left) {
    const removing = left.removes ?? (left.state === 'pending' && k?.op === 'remove' ? k.who : undefined)
    const run = removing ? { op: 'remove' as const, kind: 'wallet' as const, who: removing, short: true as const } : { op: 'add' as const, kind: signer?.kind ?? 'wallet', ...(signer ? { who: signer.address } : {}) }
    return begin({ ...run, at: left.chainId, work: { do: 'look' } }, true)
  }
  if (!k || onBase || k.sent || k.op === 'remove') {
    if (k) keep(d.accountKey, null)
    return false
  }
  const second = k.second && d.lib.keptPasskey(k.second)
  if (k.prepared && !d.lib.expired(k.prepared.expiresAt, now)) return begin({ op: 'add', kind: k.kind, who: k.who, at: BASE, work: { do: 'add', ready: { kind: k.kind, backup: k.who as Address, prepared: k.prepared, ...(second ? { second } : {}) }, redo: second ? { do: 'again', second } : null } }, false)
  return second ? begin({ op: 'add', kind: 'passkey', who: k.who, at: 'confirm', work: { do: 'again', second } }, true) : false
}

// ---- one press ----------------------------------------------------------------------------------------------------------------

/** How often a network that was asked is looked at again, and for how long before the person is told and can ask by hand. */
export const wait = { every: 4_000, times: 30 }
/** No answer by then is a failed read, with its way on: a line does not wait for ever. */
const ANSWER_MS = 30_000
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
function inTime<T>(p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error('Mamoru did not answer.')), ANSWER_MS)))]).finally(() => clearTimeout(t))
}

/** The approval went out and no answer says what became of it (the phone slept, the connection fell, the server timed out). */
const lost = (e: unknown) => !(e instanceof ApiRequestError) || e.code === 'BACKUP_PENDING' || (e.status >= 500 && !e.code)
const behind = (e: unknown): e is ApiRequestError => e instanceof ApiRequestError && (e.code === 'BACKUP_FOLLOWERS_BEHIND' || e.code === 'BACKUP_FOLLOW_PENDING')
/** Refused before it went anywhere, and the same approval can be sent when that passes. */
const later = (e: unknown) => e instanceof ApiRequestError && (e.status === 503 || e.status === 429)

function says(e: unknown, creating = false): string {
  const p = passkeyProblemOf(e)
  if (p?.kind === 'cancelled' && creating) return runCopy.notCreated
  if (p) return [p.kind === 'cancelled' ? runCopy.cancelled : p.plain ? p.message : runCopy.failed, ...(p.others ? [runCopy.others] : [])].join(' ')
  const w = e as { code?: unknown; cause?: { code?: unknown }; message?: string }
  // A wallet's refusal: EIP-1193's 4001, or WalletConnect's 5000 "User rejected".
  if (w?.code === 4001 || w?.cause?.code === 4001 || w?.code === 5000 || (!(e instanceof ApiRequestError) && /user rejected/i.test(w?.message ?? ''))) return runCopy.walletCancelled
  return errorText(e)
}

/** The one button. Runs with no await before the prompt of the device, which has to start from the tap (WebKit). */
export function press(d: RunDeps): void {
  const run = runs.get(keyOf(d))
  if (!run || run.at === 'end' || run.doing !== 'tap') return
  const { id, work } = run
  void go(d, run).catch((e: unknown) => {
    // Nothing was approved: the same line again, from the same button. One that expired is asked for again right away.
    const redo: Work | null = work.do === 'confirm' ? { do: 'again', second: work.created.second } : work.do === 'add' ? (work.redo ?? { do: 'drop' }) : work.do === 'follow' ? { do: 'look' } : work.do === 'remove' ? { do: 'prepare-removal' } : null
    if (redo && e instanceof Error && e.message === d.lib.EXPIRED) {
      if (!set(d, id, { doing: 'tap', work: redo })) return
      // A wallet is not opened without a tap.
      if (redo.do === 'wallet' || redo.do === 'drop') return void set(d, id, { ...(redo.do === 'wallet' ? { at: 'confirm' as const } : {}), error: runCopy.confirmExpired })
      return void go(d, runs.get(keyOf(d))!, redo.do === 'again' ? runCopy.confirmExpired : runCopy.approveExpired).catch((e2: unknown) => set(d, id, { doing: 'tap', error: says(e2) }))
    }
    set(d, id, { doing: 'tap', error: says(e, work.do === 'create') })
  })
}

/** Throws what stopped it before anything was approved; what fails after that is said here, on its line. `note`: what the person reads beside a new approval. */
async function go(d: RunDeps, run: SignerRun, note?: string): Promise<void> {
  const { api, lib, accountKey, home, credential } = d
  const { id, work } = run
  const to = (patch: Partial<SignerRun>) => set(d, id, patch)
  const since = run.since
  switch (work.do) {
    case 'create': {
      to({ doing: 'prompt' })
      let made: SecondPasskey | undefined
      try {
        const created = await lib.createSecondPasskey(api, accountKey, home, d.beta, (second) => {
          made = second
          to({ doing: 'ready', who: second.owner.address })
        })
        keep(accountKey, { op: 'add', kind: 'passkey', who: created.second.owner.address, since, second: pendingOf(created.second) })
        to({ at: 'confirm', doing: 'tap', work: { do: 'confirm', created } })
      } catch (e) {
        if (!made) throw e
        // The passkey exists: it is not created twice.
        to({ doing: 'tap', work: { do: 'again', second: made }, error: says(e) })
      }
      return
    }
    case 'again': {
      to({ doing: 'ready' })
      const created = await inTime(lib.challengeAgain(api, accountKey, work.second))
      keep(accountKey, { op: 'add', kind: 'passkey', who: work.second.owner.address, since, second: pendingOf(work.second) })
      to({ at: 'confirm', doing: 'tap', work: { do: 'confirm', created }, ...(note ? { error: note } : {}) })
      return
    }
    case 'confirm': {
      to({ doing: 'prompt' })
      const { second } = work.created
      const redo: Work = { do: 'again', second }
      let proved = false
      let ready: ReadyAdd
      try {
        ready = await lib.prepareSecondPasskeyAdd(api, accountKey, home, work.created, () => {
          proved = true
          to({ doing: 'ready' })
        })
      } catch (e) {
        if (behind(e)) return earlier(d, run, redo, e)
        if (!proved) throw e
        // Its challenge was used: the next try has one of its own.
        return void to({ doing: 'tap', work: redo, error: says(e) })
      }
      keep(accountKey, { op: 'add', kind: 'passkey', who: ready.backup, since, second: pendingOf(second), prepared: ready.prepared })
      to({ at: BASE, doing: 'tap', work: { do: 'add', ready, redo } })
      return
    }
    case 'wallet': {
      to({ at: 'create', doing: 'prompt' })
      const provider = await work.connect()
      // Connected: the next try goes straight to it.
      const redo: Work = { do: 'wallet', connect: () => Promise.resolve(provider) }
      let ready: ReadyAdd
      try {
        ready = await lib.prepareWalletAdd(api, accountKey, home, provider, (what) => to(what === 'connected' ? { at: 'confirm', doing: 'prompt' } : { doing: 'ready' }))
      } catch (e) {
        if (behind(e)) return earlier(d, run, redo, e)
        return void to({ doing: 'tap', work: redo, error: says(e) })
      }
      keep(accountKey, { op: 'add', kind: 'wallet', who: ready.backup, since, prepared: ready.prepared })
      to({ at: BASE, doing: 'tap', who: ready.backup, work: { do: 'add', ready, redo } })
      return
    }
    case 'add':
    case 'remove': {
      to({ doing: 'prompt' })
      const redo: Work = work.do === 'add' ? (work.redo ?? { do: 'drop' }) : { do: 'prepare-removal' }
      const who = work.do === 'add' ? work.ready.backup : (run.who as string)
      const before = kept(accountKey, Date.now())
      let signed = false
      const onSigned = () => {
        signed = true
        keep(accountKey, { op: run.op, kind: run.kind, who, since: Date.now(), sent: true, ...(before?.second ? { second: before.second } : {}) })
        to({ doing: 'network' })
      }
      try {
        if (work.do === 'add') await lib.approveAdd(api, accountKey, home, work.ready, credential, undefined, onSigned)
        else await d.removal!.approveRemoval(api, accountKey, home, work.ready, credential, undefined, undefined, onSigned)
      } catch (e) {
        if (!signed) throw e
        if (lost(e)) return watch(d, id, redo)
        keep(accountKey, before)
        d.changed()
        if (behind(e)) return earlier(d, run, redo, e)
        return void to({ doing: 'tap', work: later(e) ? work : redo, error: says(e) })
      }
      return onBase(d, id)
    }
    case 'prepare-removal': {
      to({ doing: 'ready' })
      try {
        const ready = await d.removal!.prepareOwnerRemoval(api, accountKey, home, run.who as Address)
        to({ doing: 'tap', work: { do: 'remove', ready }, ...(note ? { error: note } : {}) })
      } catch (e) {
        if (behind(e)) return earlier(d, run, work, e)
        throw e
      }
      return
    }
    case 'drop':
      keep(accountKey, null)
      return put(keyOf(d), null)
    case 'seen':
      return watch(d, id, work.redo)
    case 'record':
      to({ doing: 'network' })
      return record(d, id, work.second)
    case 'networks':
      to({ doing: 'ready' })
      return nextNetwork(d, id, BASE)
    case 'look':
      return look(d, id, run.at as number, note)
    case 'follow': {
      const chain = work.follow.chainId
      to({ doing: 'prompt' })
      let signed = false
      try {
        const done = await lib.approveFollow(api, accountKey, home, work.follow, credential, undefined, () => {
          signed = true
          to({ doing: 'network' })
        })
        if (done.state === 'done') return nextNetwork(d, id, chain)
      } catch (e) {
        if (!signed) throw e
        // Refused: the next one is prepared from what that network has now.
        if (!lost(e)) return void to({ doing: 'tap', work: { do: 'look' }, error: says(e) })
      }
      return look(d, id, chain, runCopy.notThere(networkName(chain)), true)
    }
  }
}

/** The change is on Base: the details of a new passkey are recorded, then the other networks, one by one. */
async function onBase(d: RunDeps, id: number): Promise<void> {
  const run = runs.get(keyOf(d))
  const who = run?.who?.toLowerCase()
  const mine = d.lib.pendingPasskeys(d.accountKey).find((p) => p.proxy.toLowerCase() === who)
  if (run?.op === 'add' && mine) return record(d, id, mine)
  keep(d.accountKey, null)
  d.changed()
  return nextNetwork(d, id, BASE)
}

async function record(d: RunDeps, id: number, second: PendingPasskey): Promise<void> {
  try {
    await d.lib.recordSecondPasskey(d.api, d.accountKey, second)
  } catch {
    d.changed()
    return void set(d, id, { at: BASE, doing: 'tap', work: { do: 'record', second }, error: runCopy.notRecorded })
  }
  keep(d.accountKey, null)
  d.changed()
  return nextNetwork(d, id, BASE)
}

/** No answer says whether Base took it: its owners do. */
async function watch(d: RunDeps, id: number, redo: Work): Promise<void> {
  set(d, id, { at: BASE, doing: 'network' })
  for (let i = 0; i < wait.times; i++) {
    await sleep(wait.every)
    const run = runs.get(keyOf(d))
    if (run?.id !== id) return
    const s = await inTime(d.api.guardianStatus(d.accountKey)).catch(() => null)
    if (s?.state === 'deployed' && s.owners.some((o) => o.toLowerCase() === run.who?.toLowerCase()) === (run.op === 'add')) return onBase(d, id)
  }
  // Kept for as long as it may still land; after that the change starts again from its proof.
  if (!kept(d.accountKey, Date.now())?.sent) set(d, id, { doing: 'tap', work: redo, error: runCopy.notOnBase })
  else set(d, id, { doing: 'tap', work: { do: 'seen', redo }, error: runCopy.notYet(networkName(BASE)) })
}

/** The network after `chain`, or the end. */
async function nextNetwork(d: RunDeps, id: number, chain: number): Promise<void> {
  let run = runs.get(keyOf(d))
  if (run?.id !== id) return
  if (!run.known) {
    const networks = await inTime(d.api.signerNetworks(d.accountKey)).catch(() => null)
    if (!networks) return void set(d, id, { doing: 'tap', work: { do: 'networks' }, error: runCopy.networksUnread })
    set(d, id, chainsOf(networks))
    run = runs.get(keyOf(d))
    if (run?.id !== id) return
  }
  const next = run.chains[run.chains.indexOf(chain) + 1]
  if (next !== undefined) return look(d, id, next)
  d.changed()
  const { then } = run
  if (!then) return void set(d, id, { at: 'end', doing: 'tap' })
  put(keyOf(d), { ...then, id: ++ids })
  // Back to what had to wait; a wallet is not opened without a tap.
  if (then.work.do !== 'wallet') press(d)
}

/** What `chain` still needs. `sent`: an approval went there, so it is waited for; `note`: said beside a new approval. */
async function look(d: RunDeps, id: number, chain: number, note?: string, sent = false): Promise<void> {
  set(d, id, { at: chain, doing: sent ? 'network' : 'ready' })
  for (let i = 0; i <= wait.times; i++) {
    if (sent || i) await sleep(wait.every)
    if (runs.get(keyOf(d))?.id !== id) return
    let follow: ReadyFollow | null
    try {
      follow = await inTime(d.lib.nextFollow(d.api, d.accountKey, d.home, [chain]))
    } catch (e) {
      const pending = e instanceof Error && e.message === d.lib.FOLLOW_PENDING
      if (!pending && !sent) return void set(d, id, { doing: 'tap', work: { do: 'look' }, error: says(e) })
      if (pending) set(d, id, { doing: 'network' })
      continue
    }
    if (!follow) return nextNetwork(d, id, chain)
    return void set(d, id, { doing: 'tap', work: { do: 'follow', follow }, ...(note ? { error: note } : {}) })
  }
  set(d, id, { doing: 'tap', work: { do: 'look' }, error: runCopy.notYet(networkName(chain)) })
}

/** Refused because another network still waits for an earlier signer change: that one first, then `run` again from `redo`. */
async function earlier(d: RunDeps, run: SignerRun, redo: Work, e: ApiRequestError): Promise<void> {
  d.changed()
  const networks = await inTime(d.api.signerNetworks(d.accountKey)).catch(() => null)
  const left = networks?.networks.find((n) => ['behind', 'behind-remove', 'pending'].includes(n.state))
  if (!networks || !left) return void set(d, run.id, { doing: 'tap', work: redo, error: says(e) })
  if (runs.get(keyOf(d))?.id !== run.id) return
  const { error: _, ...paused } = run
  const id = ++ids
  put(keyOf(d), {
    id,
    op: left.removes ? 'remove' : 'add',
    kind: networks.signer?.kind ?? 'wallet',
    ...(left.removes ? { who: left.removes } : networks.signer ? { who: networks.signer.address } : {}),
    ...chainsOf(networks),
    short: true,
    at: left.chainId,
    doing: 'ready',
    work: { do: 'look' },
    since: Date.now(),
    then: { ...paused, ...chainsOf(networks), at: run.op === 'remove' ? BASE : redo.do === 'wallet' ? 'create' : 'confirm', doing: 'tap', work: redo },
  })
  return look(d, id, left.chainId, says(e))
}
