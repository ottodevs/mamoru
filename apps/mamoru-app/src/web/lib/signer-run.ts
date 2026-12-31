// otto/mamoru#675: a signer added to the account or removed from it, line by line: the proof of a new one, then one approval on
// each network the account has a Safe on, given in a row and sent together (spec 024, otto/mamoru#676). What is under way lives here, one per account and outside the panel, so closing the
// panel neither stops it nor asks for anything twice; after a reload it is read again from the server and the chains
// (`resumeRun`), with a small record of this browser only for what they cannot tell (a passkey just created, an approval just sent).
// The panel draws it (components/approval-steps.tsx) and calls `press` from its one button. No viem here: `RunDeps.lib` has it.
import type { Address, Hex, OwnerSignature } from '@mamoru/domain'
import type { EIP1193Provider } from 'viem'
import { useSyncExternalStore } from 'react'
import { ApiRequestError, type ApiClient, type SignerNetworks } from '../api/client.ts'
import type { BackupToSign, CreatedPasskey, FollowStep, Given, NextToSign, PendingPasskey, ReadyAdd, ReadyFollow, SignerChange } from './account-security.ts'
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
  notSent: 'The passkey prompt was closed. Nothing was sent yet.',
  notCreated: 'The passkey prompt was closed, so no passkey was created.',
  others: 'Another passkey of your account can approve too: the next prompt offers it.',
  failed: 'The passkey did not work, so nothing was signed.',
  walletCancelled: 'Cancelled in your wallet.',
  confirmExpired: 'That approval expired. Confirm it again.',
  approveExpired: 'That approval expired. This is a new one.',
  notRecorded: 'The new passkey is on Base, and Mamoru could not save its details.',
  notYet: (network: string) => `${network} has not confirmed it yet.`,
  notThere: (network: string) => `It did not reach ${network}. Approve it again.`,
  changed: (network: string) => `${network} changed since you approved it. This is a new approval.`,
  again: (network: string) => `It did not reach ${network}. Try again.`,
  notOnBase: 'It did not reach Base. Start this step again.',
  noAnswer: 'Mamoru did not answer. Try again.',
  networksUnread: 'Mamoru could not check your other networks just now.',
}

type AccountLib = typeof import('./account-security.ts')
export type RunDeps = {
  api: ApiClient
  lib: AccountLib
  /** Every screen that shows a run can be the one that goes on with a removal. */
  removal: Pick<typeof import('./signers.ts'), 'prepareOwnerRemoval' | 'approveRemoval'>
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
  /** Spec 024: Base's is signed and not sent; the one of another network goes with it. `by`: the passkey that signed. `redo`: that of Base's. */
  | { do: 'next'; next: NextToSign; by: string | undefined; redo: Work }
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
  /** The networks to approve on, Base first; `known` once the account's own were read, `fresh` once they were after its approval on Base (a Safe made in between is one more). */
  chains: number[]
  known: boolean
  fresh?: boolean
  /** Those that said that they have the change. It ends when they are all of them. */
  done: number[]
  /** The networks were asked for and not read. */
  unread?: boolean
  /** Only the networks are listed: a removal, or an earlier signer that another network still waits for. */
  short?: true
  at: RunLine
  /** `tap`: the person's turn. `prompt`: the device or the wallet is asking. `ready`: Mamoru gets the next approval ready. `network`: approved, and the network confirms it. */
  doing: 'tap' | 'prompt' | 'ready' | 'network'
  /** The answer to this line's approval says that the server has it, so it goes on with nobody here. Until the next change. */
  taken?: boolean
  /** The approval of this line went out from here, or is known to have: it stays given until its network needs another one. */
  out?: boolean
  /** That approval went out, and nobody said that it arrived. Until the line is done or approved again. */
  unsure?: boolean
  work: Work
  /** Spec 024: the approvals given together with the one on Base, of the networks that do not have the change yet. */
  given?: Given[]
  /** They are in this browser's record too: gone from there (it ended, or signed out, in another tab), they are gone here. */
  stored?: boolean
  /** The Worker has them too, and sends each one: until then this page only looks. */
  handed?: number
  error?: string
  /** A new passkey whose details Mamoru does not have yet: the add does not end with it. */
  second?: PendingPasskey
  /** When its approval on Base went out. */
  sent?: number
  /** It took the place of a run that was not the account's any more: that is said once, and it is not replaced again by itself. */
  moved?: true
  /** What goes on once this one ends: the add or the removal that had to wait for it. */
  then?: SignerRun
  since: number
  /** The name of its record for a reload. */
  token: string
}

// ---- the runs of this page ------------------------------------------------------------------------------------------------

const runs = new Map<string, SignerRun>()
const listeners = new Set<() => void>()
/** The runs whose panel was closed. */
const left = new Set<string>()
let ids = 0
export const runKey = (accountKey: string, home: string): string => `${accountKey}:${home.toLowerCase()}`
const keyOf = (d: Pick<RunDeps, 'accountKey' | 'home'>) => runKey(d.accountKey, d.home)
export const runOf = (key: string): SignerRun | undefined => runs.get(key)
function put(key: string, run: SignerRun | null): void {
  // One that is left, or that gives its place, does not go on: what was signed for it and not sent goes with it.
  const old = runs.get(key)
  if (old && old.id !== run?.id) turns.delete(old.id)
  if (run) runs.set(key, run)
  else runs.delete(key)
  for (const l of listeners) l()
}
export const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}
export const useSignerRun = (key: string): SignerRun | undefined => useSyncExternalStore(subscribe, () => runs.get(key), () => undefined)

export const isBusy = (run: SignerRun): boolean => run.at !== 'end' && run.doing !== 'tap'
/** It has something to do still: no other change of the signers begins. */
export const unfinished = (run: SignerRun | undefined): run is SignerRun => !!run && run.at !== 'end'
/** Nothing of it is on a network yet, and nobody is asked now. A removal that is only being prepared counts. */
const unsent = (run: SignerRun) => (run.doing === 'tap' && (run.at === 'create' || run.at === 'confirm' || (run.at === BASE && ['add', 'remove', 'again', 'wallet'].includes(run.work.do)) || run.work.do === 'next')) || (run.at === BASE && run.work.do === 'prepare-removal')
/** How long an add that reached no network is kept for a panel that opens again. */
export const KEEP_MS = 10 * 60_000

/**
 * Its screen closed: what ended was seen, and what was not begun is not kept. The signers list leaves its removals only, and one
 * that was not approved is left alone; the Security panel leaves a removal as it is.
 */
export function leaveRun(key: string, from: 'panel' | 'signers'): void {
  if (from === 'panel') left.add(key)
  const run = runs.get(key)
  if (!run) return
  if (from === 'panel') {
    if (run.at === 'end' || (run.at === 'create' && run.doing === 'tap' && !run.second)) put(key, null)
  } else if (run.op === 'remove' && (run.at === 'end' || unsent(run))) put(key, null)
  // The earlier change goes on; the removal that waited for it was not approved.
  else if (run.then?.op === 'remove') {
    const { then: _, ...rest } = run
    put(key, rest)
  }
}

/** A screen of it opened: an add that reached no network and was left for long gives its place to the buttons. */
export function openRun(key: string, now = Date.now()): void {
  left.delete(key)
  const run = runs.get(key)
  if (run && unsent(run) && now - run.since > KEEP_MS) put(key, null)
}

const current = (d: Pick<RunDeps, 'accountKey' | 'home'>, id: number): SignerRun | undefined => {
  const run = runs.get(keyOf(d))
  return run?.id === id ? run : undefined
}
/** Changes the run while it is still the one with that id; an error, and what the server had, last until the next change. An approval that is out stays so while its line is only looked at. */
function set(d: Pick<RunDeps, 'accountKey' | 'home'>, id: number, patch: Partial<SignerRun>): boolean {
  const run = current(d, id)
  if (!run) return false
  const { error: _, taken: __, ...rest } = run
  const next = { ...rest, ...patch }
  put(keyOf(d), { ...next, out: next.doing === 'network' || (patch.out ?? (!!run.out && next.at === run.at && (next.work.do === 'look' || next.work.do === 'seen'))) })
  return true
}

// ---- the record for a reload ------------------------------------------------------------------------------------------------

/**
 * Public data: the add's transaction as prepared and the new passkey's public key. `page`: the page that wrote it. `next` (spec 024
 * AR-11): approvals sent with Base's that their networks do not have yet. Each is good for this change on that Safe only; it goes
 * from here when it is there, when Base did not take the change, before another change is approved, and when its time is over.
 */
type Kept = { op: 'add' | 'remove'; kind: 'passkey' | 'wallet'; who: string; since: number; page: string; second?: PendingPasskey; prepared?: BackupToSign; sent?: true; next?: Given[] }
const KEPT = 'mamoru.signerRun.'
/** One entry per run, so two tabs of the same account never write over each other's. */
const recordKey = (accountKey: string, token: string) => `${KEPT}${accountKey}.${token}`
const newToken = () => Math.random().toString(36).slice(2, 12)
const PAGE = newToken()
/** Past this a sent approval is not waited for any more: the chain has it or it never will. */
const SENT_MS = 30 * 60_000
const alive = (k: Kept, now: number) => now - k.since < (k.sent ? SENT_MS : KEEP_MS)
function read(key: string): Kept | null {
  try {
    const k = JSON.parse(localStorage.getItem(key) ?? 'null') as Kept | null
    return k && typeof k.who === 'string' && typeof k.since === 'number' ? k : null
  } catch {
    return null
  }
}
const recordKeys = (): string[] => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((k): k is string => !!k?.startsWith(KEPT))
/** The account's records, the last one first. Any that is past its time is deleted, whichever account it is of. */
function records(accountKey: string, now: number): (Kept & { token: string })[] {
  try {
    const own = recordKey(accountKey, '')
    return recordKeys()
      .flatMap((key) => {
        const k = read(key)
        if (!k || !alive(k, now)) return (localStorage.removeItem(key), [])
        return key.startsWith(own) ? [{ ...k, token: key.slice(own.length) }] : []
      })
      .sort((a, b) => b.since - a.since)
  } catch {
    // Storage off: it goes on while the page stays open.
    return []
  }
}
/** Writes the record of `token`, or deletes it. One that another tab sent since is that tab's: only the end of the change takes it (`over`). */
function record(accountKey: string, token: string, k: Omit<Kept, 'page'> | null, over = false): boolean {
  const key = recordKey(accountKey, token)
  const had = read(key)
  if (!over && had?.sent && had.page !== PAGE && alive(had, Date.now())) return true
  return write(key, k && { ...k, page: PAGE })
}
/** Whether this browser keeps it. */
function write(key: string, k: Kept | null): boolean {
  try {
    if (k) localStorage.setItem(key, JSON.stringify(k))
    else localStorage.removeItem(key)
    return true
  } catch {
    // Storage off: it goes on while the page stays open.
    return false
  }
}
/** What a reload needs of the run as it is now. */
function keep(d: RunDeps, id: number, more: Pick<Kept, 'prepared' | 'sent'> = {}): boolean {
  const run = current(d, id)
  return !!run?.who && record(d.accountKey, run.token, { op: run.op, kind: run.kind, who: run.who, since: more.sent ? Date.now() : run.since, ...(run.second ? { second: run.second } : {}), ...(more.sent && run.given?.length ? { next: run.given } : {}), ...more })
}
/** The approval of `chain` is not needed any more, or is not good: it goes, here and in the record. */
function forget(d: RunDeps, id: number, chain: number): void {
  const run = current(d, id)
  if (!run?.given) return
  const others = (gs: readonly Given[]) => gs.filter((g) => g.chainId !== chain)
  put(keyOf(d), { ...run, given: others(run.given) })
  // Out of what is there now: another tab of the same run may have deleted more.
  const had = read(recordKey(d.accountKey, run.token))
  if (had?.next?.some((g) => g.chainId === chain)) write(recordKey(d.accountKey, run.token), { ...had, next: others(had.next) })
}
/** The approval of `chain`, while it may still be used: in its time, however long the page slept, and not deleted by another tab. */
function usable(d: RunDeps, id: number, chain: number): Given | 'over' | undefined {
  const run = current(d, id)
  const mine = givenFor(run, chain)
  if (!run || !mine) return undefined
  const there = !run.stored || !!read(recordKey(d.accountKey, run.token))?.next?.some((g) => g.chainId === chain)
  return there && Date.now() - (run.sent ?? 0) < SENT_MS ? mine : 'over'
}
/** Before another change of the account is approved: no approval of an earlier one stays in this browser. */
function forgetOthers(accountKey: string, token: string): void {
  for (const { token: t, ...k } of records(accountKey, Date.now())) if (t !== token && k.next) write(recordKey(accountKey, t), { ...k, next: [] })
}
/** This browser has a change of this account that it did not see end. */
export const runKept = (accountKey: string): boolean => records(accountKey, Date.now()).length > 0
/** Signed out: nothing of any account goes on here, and nothing of it stays in this browser. */
export function forgetRuns(): void {
  runs.clear()
  left.clear()
  turns.clear()
  for (const l of listeners) l()
  try {
    for (const key of recordKeys()) localStorage.removeItem(key)
  } catch {
    // Storage off: nothing was kept.
  }
}
const pendingOf = (s: SecondPasskey): PendingPasskey => ({ credentialId: s.credentialId, x: s.x as Hex, y: s.y as Hex, proxy: s.owner.address })

// ---- the network, with a limit ------------------------------------------------------------------------------------------------

/**
 * How often a network that was asked is looked at again, and for how long before the person is told and can ask by hand. `handed`:
 * how long the Worker has to send an approval that went with Base's, once Base has the change, before this page sends it.
 */
export const wait = { every: 4_000, times: 30, handed: 25_000 }
/**
 * How long an answer of the server is waited for. A read or a prepare without one failed, with its way on; an approval without one
 * may have been sent (the server itself waits up to 90 s for it), so the chain is asked. A prompt of the device has no limit.
 */
export const limits = { read: 45_000, send: 150_000 }
const SENDS = ['backupOwner', 'signerRemove', 'backupOwnerFollowSubmit']
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
function inTime<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([p, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error(runCopy.noAnswer)), ms)))]).finally(() => clearTimeout(t))
}
/** The same API, where no call is waited for without end: a run outlives its screen, and one that hangs would hold the account's next change. */
const limited = (api: ApiClient): ApiClient =>
  new Proxy(api, {
    get: (all, name: keyof ApiClient & string) => {
      const call = all[name] as unknown
      return typeof call === 'function' ? (...a: unknown[]) => inTime(Promise.resolve((call as (...b: unknown[]) => Promise<unknown>).apply(all, a)), SENDS.includes(name) ? limits.send : limits.read) : call
    },
  })
const readNetworks = (d: RunDeps): Promise<SignerNetworks | null> => limited(d.api).signerNetworks(d.accountKey).catch(() => null)

// ---- start and resume --------------------------------------------------------------------------------------------------------

const chainsOf = (n: SignerNetworks | undefined): Pick<SignerRun, 'chains' | 'known'> => ({ chains: [BASE, ...(n?.networks.map((x) => x.chainId) ?? [])], known: !!n })
/** The networks as they were read, with those that this run already has: a read can leave one out, and only the network itself says that it needs none. */
function withLines(run: SignerRun, n: SignerNetworks): Pick<SignerRun, 'chains' | 'known'> {
  const { chains, known } = chainsOf(n)
  return { chains: [...new Set([...chains, ...run.chains, ...(run.given ?? []).map((g) => g.chainId)])], known }
}
/** The networks as they are after Base has the change: which of them have it, and the first one that does not say so. */
const standOf = (n: SignerNetworks): Pick<SignerRun, 'chains' | 'known' | 'fresh' | 'done'> => ({ ...chainsOf(n), fresh: true, done: [BASE, ...n.networks.filter((x) => x.state === 'in-sync').map((x) => x.chainId)] })
/** A network that still needs the last change, or that is running it: the change is half way. */
const halfWay = (n: SignerNetworks) => n.networks.find((x) => x.state === 'behind' || x.state === 'behind-remove' || x.state === 'pending')
/** Its approval went there before this page: nothing is asked for it until the network says what it needs. */
const sentTo = (n: SignerNetworks, chain: number) => n.networks.some((x) => x.chainId === chain && x.state === 'pending')
const nextOf = (run: Pick<SignerRun, 'chains' | 'done'>): number | undefined => run.chains.find((c) => !run.done.includes(c))
const isIt = (a: string | undefined, b: string | undefined) => !!a && a.toLowerCase() === b?.toLowerCase()

/** The list with its first line to do. Nothing of the change is asked until its button is pressed. False: another one is not finished. */
export function startAdd(d: RunDeps, how: 'passkey' | (() => Promise<EIP1193Provider>), networks: SignerNetworks | undefined): boolean {
  if (unfinished(runs.get(keyOf(d)))) return false
  const id = ++ids
  put(keyOf(d), { id, op: 'add', kind: how === 'passkey' ? 'passkey' : 'wallet', ...chainsOf(networks), done: [], at: 'create', doing: 'tap', work: how === 'passkey' ? { do: 'create' } : { do: 'wallet', connect: how }, since: Date.now(), token: newToken() })
  // An account with one signer has nothing to ask its networks until now.
  if (!networks) void readNetworks(d).then((n) => (n ? knowNetworks(keyOf(d), n) : missed(d, id)))
  return true
}
function missed(d: RunDeps, id: number): void {
  const run = current(d, id)
  if (run && !run.known) put(keyOf(d), { ...run, unread: true })
}

/** A removal the owner confirmed: it is prepared at once, and its first approval is the first line. False: another change is not finished. */
export function startRemoval(d: RunDeps, owner: string, kind: SignerRun['kind'], networks: SignerNetworks | undefined): boolean {
  if (unfinished(runs.get(keyOf(d)))) return false
  put(keyOf(d), { id: ++ids, op: 'remove', kind, who: owner, ...chainsOf(networks), done: [], short: true, at: BASE, doing: 'tap', work: { do: 'prepare-removal' }, since: Date.now(), token: newToken() })
  press(d)
  return true
}

/** The account's networks were read after the run began: its lines say so before their turn comes. */
export function knowNetworks(key: string, networks: SignerNetworks): void {
  const run = runs.get(key)
  if (!run || run.known || run.at === 'end') return
  put(key, { ...run, ...withLines(run, networks), unread: false })
}

/**
 * What an account left half way, from what the server and the chains say of it now. `stranded`: a passkey of this browser that is
 * on the account and that Mamoru has no details of. Answers whether there was anything.
 */
export function resumeRun(d: RunDeps, networks: SignerNetworks, stranded: PendingPasskey | null, now = Date.now()): boolean {
  if (runs.has(keyOf(d))) return false
  // The sent ones first: they are what has approvals to finish.
  const all = records(d.accountKey, now).sort((a, b) => Number(!!b.sent) - Number(!!a.sent))
  const { signer } = networks
  const left = halfWay(networks)
  const has = (who: string) => !!signer?.onBase && isIt(who, signer.address)
  const begin = (run: Pick<SignerRun, 'op' | 'kind' | 'at' | 'work'> & Partial<SignerRun>, k: (Kept & { token: string }) | undefined, go: boolean) => {
    const next: SignerRun = { id: ++ids, ...chainsOf(networks), done: [], doing: 'tap', since: k?.since ?? now, token: k?.token ?? newToken(), ...(k?.second ? { second: k.second } : {}), ...(k?.sent && k.next?.length ? { given: k.next, sent: k.since, stored: true } : {}), ...run }
    put(keyOf(d), { ...next, ...withLines(next, networks) })
    // Its record is of this page from here on; one that was sent stays of the page that waits for its answer.
    if (k && !k.sent) record(d.accountKey, k.token, k)
    if (go) press(d)
    return true
  }
  const sent = all.find((k) => k.sent && (k.op === 'remove' ? !left : !has(k.who) && !stranded))
  if (sent) return begin({ op: sent.op, kind: sent.kind, who: sent.who, at: BASE, sent: sent.since, work: { do: 'seen', redo: { do: 'drop' } }, ...(sent.op === 'remove' ? { short: true as const } : {}) }, sent, true)
  // Its details first, before any other network. The owners may have been read just before Base had it: this browser's own list
  // of what it did not save, against the signer the networks were read with, says it too.
  const unsaved = stranded ?? (signer?.onBase ? d.lib.pendingPasskeys(d.accountKey).find((p) => isIt(p.proxy, signer.address)) : undefined)
  // Networks read just before Base had it are in step without it: none is done here, and they are read again after the save.
  if (unsaved) return begin({ op: 'add', kind: 'passkey', who: unsaved.proxy, at: BASE, work: { do: 'record', second: unsaved }, second: unsaved }, all.find((k) => k.op === 'add' && isIt(k.who, unsaved.proxy)), true)
  if (left) {
    const op = left.removes ? 'remove' : 'add'
    const who = left.removes ?? left.adds ?? signer?.address
    const stand = standOf(networks)
    const at = nextOf(stand) ?? left.chainId
    return begin({ op, kind: op === 'add' && isIt(who, signer?.address) ? signer!.kind : 'wallet', ...(who ? { who } : {}), ...(op === 'remove' ? { short: true as const } : {}), ...stand, at, out: sentTo(networks, at), work: { do: 'look' } }, all.find((k) => k.op === op && isIt(k.who, who)), true)
  }
  // None that was read needs it, and one that it was approved for could not be read, or is not in the list: that one is asked.
  const unsure = (g: Given) => !networks.networks.some((n) => n.chainId === g.chainId && n.state === 'in-sync')
  const owed = all.find((k) => k.op === 'add' && k.sent && has(k.who) && k.next?.some(unsure))
  if (owed) return begin({ op: 'add', kind: owed.kind, who: owed.who, ...standOf(networks), at: owed.next!.find(unsure)!.chainId, work: { do: 'look' } }, owed, true)
  const k = all.find((x) => x.op === 'add' && !x.sent && !has(x.who))
  // The rest was seen on the account since: nothing of it is left to do.
  for (const x of all) if (x.op === 'remove' || has(x.who)) record(d.accountKey, x.token, null, true)
  if (!k) return false
  const second = k.second && d.lib.keptPasskey(k.second)
  if (k.prepared && !d.lib.expired(k.prepared.expiresAt, now)) return begin({ op: 'add', kind: k.kind, who: k.who, at: BASE, work: { do: 'add', ready: { kind: k.kind, backup: k.who as Address, prepared: k.prepared, ...(second ? { second } : {}) }, redo: second ? { do: 'again', second } : null } }, k, false)
  if (second) return begin({ op: 'add', kind: 'passkey', who: k.who, at: 'confirm', work: { do: 'again', second } }, k, true)
  record(d.accountKey, k.token, null)
  return false
}

// ---- one press ----------------------------------------------------------------------------------------------------------------

/** The approval went out and no answer says what became of it (the phone slept, the connection fell, the server timed out). */
const lost = (e: unknown) => !(e instanceof ApiRequestError) || e.code === 'BACKUP_PENDING' || (e.status >= 500 && !e.code)
const behind = (e: unknown): e is ApiRequestError => e instanceof ApiRequestError && (e.code === 'BACKUP_FOLLOWERS_BEHIND' || e.code === 'BACKUP_FOLLOW_PENDING')
/** Refused before it reached the operator, and the same approval can be sent when that passes. After any other refusal the operator has dropped what it prepared. */
const later = (e: unknown) => e instanceof ApiRequestError && e.status === 429
const signedOut = (e: unknown) => e instanceof ApiRequestError && e.status === 401
/** What is known of an approval that `lost`: the server has it, or nobody said so. */
const heard = (e: unknown): 'taken' | 'sent' => (e instanceof ApiRequestError && e.code === 'BACKUP_PENDING' && !e.unsure ? 'taken' : 'sent')
/** Where the person goes back to with that work: a wallet, to its first line, where another one can be chosen. */
const back = (work: Work): Partial<SignerRun> => ({ doing: 'tap', work, ...(work.do === 'wallet' ? { at: 'create' as const, who: undefined } : {}) })

function says(e: unknown, work?: Work['do']): string {
  const p = passkeyProblemOf(e)
  if (p?.kind === 'cancelled' && work === 'create') return runCopy.notCreated
  // Base's was signed before it.
  if (p?.kind === 'cancelled' && work === 'next') return [runCopy.notSent, ...(p.others ? [runCopy.others] : [])].join(' ')
  if (p) return [p.kind === 'cancelled' ? runCopy.cancelled : p.plain ? p.message : runCopy.failed, ...(p.others ? [runCopy.others] : [])].join(' ')
  const w = e as { code?: unknown; cause?: { code?: unknown }; message?: string }
  // A wallet's refusal: EIP-1193's 4001, or WalletConnect's 5000 "User rejected".
  if (w?.code === 4001 || w?.cause?.code === 4001 || w?.code === 5000 || (!(e instanceof ApiRequestError) && /user rejected/i.test(w?.message ?? ''))) return runCopy.walletCancelled
  return errorText(e)
}

/** The one button. Runs with no await before the prompt of the device, which has to start from the tap (WebKit). */
export function press(on: RunDeps): void {
  const d = { ...on, api: limited(on.api) }
  const run = runs.get(keyOf(d))
  if (!run || run.at === 'end' || run.doing !== 'tap') return
  const { id, work } = run
  if (run.moved) {
    const { moved: _, ...rest } = run
    put(keyOf(d), rest)
  }
  void go(d, run).catch((e: unknown) => {
    if (e instanceof Error && e.message === d.lib.OTHER_CHANGE) return void movedOn(d, id)
    // Nothing was approved: the same line again, from the same button. One that expired is asked for again right away.
    const redo: Work | null = work.do === 'confirm' ? { do: 'again', second: work.created.second } : work.do === 'add' ? (work.redo ?? { do: 'drop' }) : work.do === 'next' ? work.redo : work.do === 'follow' ? { do: 'look' } : work.do === 'remove' ? { do: 'prepare-removal' } : null
    if (redo && e instanceof Error && e.message === d.lib.EXPIRED) {
      if (!set(d, id, { ...(work.do === 'follow' ? {} : onlyBase(run)), ...back(redo) })) return
      // A wallet is not opened without a tap.
      if (redo.do === 'wallet' || redo.do === 'drop') return void set(d, id, { error: runCopy.confirmExpired })
      return void go(d, current(d, id)!, redo.do === 'again' ? runCopy.confirmExpired : runCopy.approveExpired).catch((e2: unknown) => set(d, id, { doing: 'tap', error: says(e2) }))
    }
    // The panel closed under the prompt or the wallet, which ends it: nothing was begun, so it opens on its buttons again.
    if (set(d, id, { ...back(work), error: says(e, work.do) }) && left.has(keyOf(d))) leaveRun(keyOf(d), 'panel')
  })
}

/** Throws what stopped it before anything was approved; what fails after that is said here, on its line. `note`: what the person reads beside a new approval. */
async function go(d: RunDeps, run: SignerRun, note?: string): Promise<void> {
  const { api, lib, accountKey, home, credential } = d
  const { id, work } = run
  const to = (patch: Partial<SignerRun>) => set(d, id, patch)
  switch (work.do) {
    case 'create': {
      to({ doing: 'prompt' })
      let made: SecondPasskey | undefined
      try {
        const created = await lib.createSecondPasskey(api, accountKey, home, d.beta, (second) => {
          made = second
          to({ doing: 'ready', who: second.owner.address, second: pendingOf(second) })
          keep(d, id)
        })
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
      const created = await lib.challengeAgain(api, accountKey, work.second)
      to({ at: 'confirm', doing: 'tap', work: { do: 'confirm', created }, ...(note ? { error: note } : {}) })
      return
    }
    case 'confirm': {
      to({ doing: 'prompt' })
      const redo: Work = { do: 'again', second: work.created.second }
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
      to({ at: BASE, doing: 'tap', work: { do: 'add', ready, redo }, ...lines(d, id, ready.prepared) })
      return void keep(d, id, { prepared: ready.prepared })
    }
    case 'wallet': {
      to({ at: 'create', doing: 'prompt' })
      const provider = await work.connect()
      let ready: ReadyAdd
      try {
        ready = await lib.prepareWalletAdd(api, accountKey, home, provider, (what) => to(what === 'connected' ? { at: 'confirm', doing: 'prompt' } : { doing: 'ready' }))
      } catch (e) {
        if (behind(e)) return earlier(d, run, work, e)
        throw e
      }
      to({ at: BASE, doing: 'tap', who: ready.backup, work: { do: 'add', ready, redo: work }, ...lines(d, id, ready.prepared) })
      return void keep(d, id, { prepared: ready.prepared })
    }
    case 'add':
    case 'remove': {
      to({ doing: 'prompt' })
      const redo: Work = work.do === 'add' ? (work.redo ?? { do: 'drop' }) : { do: 'prepare-removal' }
      forgetOthers(accountKey, run.token)
      let signed = false
      let given: Given[] = []
      const rest = async (sig: OwnerSignature) => {
        const by = sig.credentialId ?? credential
        const { ready } = work
        if ('guardian' in ready) return given
        for (const next of lib.nextFor(ready.prepared, by)) given = [...given, await askNext(d, id, { do: 'next', next, by, redo }, given)]
        // One time for all of them: a prompt that stayed open past it ends the row as one that opens past it does.
        if (lib.expired(ready.prepared.expiresAt)) throw new Error(lib.EXPIRED)
        return given
      }
      const onSigned = () => {
        signed = true
        to({ at: BASE, doing: 'network', work, given, handed: 0, sent: Date.now(), fresh: false, unsure: false })
        to({ stored: keep(d, id, { sent: true }) })
        // Read again while Base confirms, so it costs no wait: another Safe may have been made since the list was read.
        void reread(d, id)
      }
      let named = false
      try {
        const done = work.do === 'add' ? await lib.approveAdd(api, accountKey, home, work.ready, credential, undefined, onSigned, rest) : await d.removal.approveRemoval(api, accountKey, home, work.ready, credential, undefined, undefined, onSigned, rest)
        named = !!done.next?.length
      } catch (e) {
        if (!signed) throw e
        if (lost(e)) return watch(d, id, redo, heard(e))
        d.changed()
        // Base did not take it: nothing given with it is good for anything.
        to({ given: [] })
        // Of what was refused nothing comes back after a reload, but for the same approval, which can still be sent.
        if (later(e) && work.do === 'add') keep(d, id, { prepared: work.ready.prepared })
        else if (current(d, id)?.second) keep(d, id)
        else record(accountKey, run.token, null)
        if (behind(e)) {
          to({ doing: 'ready', out: false })
          return earlier(d, run, redo, e)
        }
        return void to({ ...back(later(e) ? work : redo), error: says(e) })
      }
      return onBase(d, id, named)
    }
    case 'next': {
      to({ doing: 'prompt' })
      const given = await lib.approveNext(home, work.next, changeOf(run), work.by)
      // Base's goes on from there: the next one to ask for, or the send.
      const goOn = turns.get(id)
      turns.delete(id)
      return goOn?.(given)
    }
    case 'prepare-removal': {
      to({ doing: 'ready' })
      try {
        const ready = await d.removal.prepareOwnerRemoval(api, accountKey, home, run.who as Address)
        to({ doing: 'tap', work: { do: 'remove', ready }, ...('guardian' in ready ? {} : lines(d, id, ready.prepared)), ...(note ? { error: note } : {}) })
      } catch (e) {
        if (behind(e)) return earlier(d, run, work, e)
        throw e
      }
      return
    }
    case 'drop':
      record(accountKey, run.token, null)
      return put(keyOf(d), null)
    case 'seen':
      to({ fresh: false })
      void reread(d, id)
      return watch(d, id, work.redo, 'ask')
    case 'record':
      return save(d, id, work.second)
    case 'networks':
      to({ doing: 'ready' })
      return nextNetwork(d, id)
    case 'look':
      return look(d, id, run.at as number, 'ask', note)
    case 'follow': {
      const chain = work.follow.chainId
      to({ doing: 'prompt' })
      let signed = false
      try {
        const done = await lib.approveFollow(api, accountKey, home, work.follow, changeOf(run), credential, undefined, () => {
          signed = true
          to({ doing: 'network' })
        })
        return done.state === 'done' ? hasIt(d, id, chain) : look(d, id, chain, done.unsure ? 'sent' : 'taken')
      } catch (e) {
        if (!signed) throw e
        // Refused: the next one is prepared from what that network has now.
        if (!lost(e)) return void to({ doing: 'tap', work: { do: 'look' }, out: false, error: says(e) })
        return look(d, id, chain, heard(e))
      }
    }
  }
}
const changeOf = (run: SignerRun): SignerChange => ({ op: run.op, owner: run.who ?? '' })

// ---- spec 024 (otto/mamoru#676): the other networks approved in a row, before Base has the change ----------------------------

/** What each run that asks for them waits for: the approval of the line on screen. */
const turns = new Map<number, (g: Given) => void>()
/** One more line to approve, with a tap of its own: the device asks only from one (WebKit). A prompt that was closed leaves it as it is. */
function askNext(d: RunDeps, id: number, work: Extract<Work, { do: 'next' }>, given: Given[]): Promise<Given> {
  return new Promise((ok) => {
    turns.set(id, ok)
    set(d, id, { at: work.next.chainId, doing: 'tap', work, given })
  })
}
/** They expired together: from the approval on Base again (the steps before it stay where they are), and what was signed is not used. */
function onlyBase({ id, at }: SignerRun): Partial<SignerRun> {
  turns.delete(id)
  return { ...(typeof at === 'number' ? { at: BASE } : {}), given: [] }
}
/** The networks that the prepare on Base names have their lines before anything is approved. */
function lines(d: RunDeps, id: number, p: BackupToSign): Partial<SignerRun> {
  const has = current(d, id)?.chains ?? [BASE]
  return { chains: [...has, ...(p.next ?? []).map((n) => n.chainId).filter((c) => !has.includes(c))] }
}

/**
 * Base has the change, and the Worker sends the approval for `chain` that went with it. It is only looked at while the Worker may be
 * at it; after that this browser's own copy goes (`look`), which is what a phone that was closed comes back to.
 */
async function handed(d: RunDeps, id: number, chain: number): Promise<void> {
  set(d, id, { at: chain, doing: 'network', work: { do: 'look' } })
  for (let i = 0; i < wait.times; i++) {
    await sleep(wait.every)
    const n = await readNetworks(d)
    const run = current(d, id)
    if (!run) return
    const state = n?.networks.find((x) => x.chainId === chain)?.state
    // In step with a set that has this change: a read from before it is in step too.
    if (state === 'in-sync' && n!.owners && n!.owners.some((o) => isIt(o, run.who)) === (run.op === 'add')) return hasIt(d, id, chain)
    if (Date.now() < (run.handed ?? 0)) continue
    if (state !== 'pending') return look(d, id, chain, 'ask')
    // Sent, and nobody said here that it arrived.
    if (!run.unsure) set(d, id, { unsure: true })
  }
  set(d, id, { doing: 'tap', work: { do: 'look' }, error: runCopy.notYet(networkName(chain)) })
}

/** That approval goes out from here, with no prompt. Refused, it is not used again: the network is asked what it needs now. */
async function sendMine(d: RunDeps, id: number, follow: ReadyFollow, given: Given): Promise<void> {
  const chain = follow.chainId
  set(d, id, { doing: 'network', unsure: false })
  try {
    const done = await d.lib.sendGiven(d.api, d.accountKey, follow, given)
    return done.state === 'done' ? hasIt(d, id, chain) : look(d, id, chain, done.unsure ? 'sent' : 'taken')
  } catch (e) {
    if (lost(e)) return look(d, id, chain, heard(e))
    // Not looked at, or not now: the same one, when the person asks.
    if (signedOut(e) || later(e) || (e as ApiRequestError).status >= 500) return void set(d, id, { doing: 'tap', work: { do: 'look' }, error: says(e) })
    // The Worker began to send it a moment before: it is waited for, and the copy stays for when that does not arrive.
    if ((e as ApiRequestError).code === 'BACKUP_NOT_NAMED') return look(d, id, chain, 'sent')
    forget(d, id, chain)
    return look(d, id, chain, 'ask', says(e))
  }
}

/** The networks again, once Base was approved: the last read that is on its way, by run. An older one says nothing any more (Base approved again). */
const reads = new Map<number, Promise<void>>()
function reread(d: RunDeps, id: number): Promise<void> {
  const p: Promise<void> = readNetworks(d).then((n) => {
    if (reads.get(id) !== p) return
    reads.delete(id)
    const run = current(d, id)
    if (run && n) put(keyOf(d), { ...run, ...withLines(run, n), fresh: true, unread: false })
  })
  reads.set(id, p)
  return p
}

/** The change is on Base: the details of a new passkey are recorded, then the other networks, one by one. `named`: the Worker goes on with what was given for them, or it may. */
async function onBase(d: RunDeps, id: number, named = true): Promise<void> {
  if (!set(d, id, { handed: named ? Date.now() + wait.handed : 0 })) return
  const run = current(d, id)!
  const second = run.second ?? (run.op === 'add' ? d.lib.pendingPasskeys(d.accountKey).find((p) => isIt(p.proxy, run.who)) : undefined)
  if (second) return save(d, id, second)
  return hasIt(d, id, BASE)
}

async function save(d: RunDeps, id: number, second: PendingPasskey): Promise<void> {
  if (!set(d, id, { at: BASE, doing: 'ready', work: { do: 'record', second }, second })) return
  try {
    await d.lib.recordSecondPasskey(d.api, d.accountKey, second)
  } catch {
    d.changed()
    return void set(d, id, { doing: 'tap', error: runCopy.notRecorded })
  }
  const run = current(d, id)
  if (!run) return
  const { second: _, ...rest } = run
  put(keyOf(d), rest)
  return hasIt(d, id, BASE)
}

/** That network said that it has the change. */
async function hasIt(d: RunDeps, id: number, chain: number): Promise<void> {
  forget(d, id, chain)
  const run = current(d, id)
  if (!run) return
  put(keyOf(d), { ...run, unsure: false, done: run.done.includes(chain) ? run.done : [...run.done, chain] })
  d.changed()
  return nextNetwork(d, id)
}

/** A look that got no answer took the time of many: the waiting ends when it should. */
const looksOf = (e: unknown) => (e instanceof Error && e.message === runCopy.noAnswer ? Math.ceil(limits.read / wait.every) : 0)

/** No answer says whether Base took it: its owners do. `how`: as for `look`. */
async function watch(d: RunDeps, id: number, redo: Work, how: 'ask' | 'sent' | 'taken'): Promise<void> {
  set(d, id, { at: BASE, doing: 'network', taken: how === 'taken', ...(how === 'sent' ? { unsure: true } : {}) })
  for (let i = 0; i < wait.times; i++) {
    await sleep(wait.every)
    const run = current(d, id)
    if (!run) return
    try {
      const s = await d.api.guardianStatus(d.accountKey)
      if (s.state === 'deployed' && s.owners.some((o) => isIt(o, run.who)) === (run.op === 'add')) return onBase(d, id)
    } catch (e) {
      if (signedOut(e)) return void set(d, id, { doing: 'tap', work: { do: 'seen', redo }, error: says(e) })
      i += looksOf(e)
    }
  }
  // Waited for as long as it may still land; after that the change starts again from its proof.
  if (Date.now() - (current(d, id)?.sent ?? 0) > SENT_MS) {
    for (const g of current(d, id)?.given ?? []) forget(d, id, g.chainId)
    set(d, id, { ...back(redo), error: runCopy.notOnBase })
  } else set(d, id, { doing: 'tap', work: { do: 'seen', redo }, error: runCopy.notYet(networkName(BASE)) })
}

/** The first network that did not say that it has the change, or the end: only once every one of them did, and their list was read after Base had it. */
async function nextNetwork(d: RunDeps, id: number): Promise<void> {
  if (!current(d, id)) return
  if (!current(d, id)!.fresh) await (reads.get(id) ?? reread(d, id))
  const run = current(d, id)
  if (!run) return
  const next = run.known ? nextOf(run) : undefined
  if (next !== undefined && next !== BASE) return givenFor(run, next) && Date.now() < (run.handed ?? 0) ? handed(d, id, next) : look(d, id, next, 'ask')
  if (!run.known || !run.fresh) return void set(d, id, { doing: 'tap', work: { do: 'networks' }, error: runCopy.networksUnread, unread: true })
  d.changed()
  // Its end is said here: nothing of it is kept, or a reload would say it again.
  record(d.accountKey, run.token, null, true)
  const { then } = run
  // An add from before a reload has nothing left to go back to.
  if (!then || then.work.do === 'drop') return void set(d, id, { at: 'end', doing: 'tap' })
  put(keyOf(d), { ...then, id: ++ids })
  // Back to what had to wait; a wallet is not opened without a tap.
  if (then.work.do !== 'wallet') press(d)
}

export const givenFor = (run: SignerRun | undefined, chain: number): Given | undefined => run?.given?.find((g) => g.chainId === chain)
/** Nothing is asked of the person for `chain`: its approval was given, whether or not the network has it. */
export const isApproved = (run: SignerRun, chain: number): boolean =>
  run.at === 'end' || run.done.includes(chain) || !!givenFor(run, chain) || (chain === BASE && run.work.do === 'next') || (chain === run.at && (!!run.out || run.work.do === 'record' || run.work.do === 'networks'))

/** What `chain` still needs of this change. `sent`: an approval may have gone there, `taken`: the server has it; both are waited for, and only its own answer says the second. `note`: said beside a new approval. */
async function look(d: RunDeps, id: number, chain: number, how: 'ask' | 'sent' | 'taken', note?: string): Promise<void> {
  const sent = how !== 'ask'
  let say = sent ? runCopy.notThere(networkName(chain)) : note
  let other = false
  set(d, id, { at: chain, doing: sent || givenFor(current(d, id), chain) ? 'network' : 'ready', work: { do: 'look' }, taken: how === 'taken', ...(how === 'sent' ? { unsure: true } : {}) })
  for (let i = 0; i <= wait.times; i++) {
    if (sent || i) await sleep(wait.every)
    const run = current(d, id)
    if (!run) return
    let step: FollowStep
    try {
      step = await d.lib.followOn(d.api, d.accountKey, d.home, chain, changeOf(run))
    } catch (e) {
      const why = e instanceof Error ? e.message : ''
      // Asked once more, for a read that was behind; then this is not the change that the account needs.
      if (why === d.lib.OTHER_CHANGE) {
        if (other) return movedOn(d, id)
        other = true
        continue
      }
      const pending = why === d.lib.FOLLOW_PENDING
      if (signedOut(e) || (!pending && !sent)) return void set(d, id, { doing: 'tap', work: { do: 'look' }, error: says(e) })
      if (pending) {
        // The Worker sent the one given with Base's, and nobody said here that it arrived.
        set(d, id, { doing: 'network', taken: !!run.taken, ...(givenFor(run, chain) && !run.taken ? { unsure: true } : {}) })
        say = runCopy.notThere(networkName(chain))
      }
      i += looksOf(e)
      continue
    }
    if (step.state === 'sign') {
      const mine = usable(d, id, chain)
      // Once by itself; after that only when the person asks, or one that never arrives would go round and round.
      if (mine && mine !== 'over' && d.lib.sameTx(mine, step.follow)) return sent ? void set(d, id, { doing: 'tap', work: { do: 'look' }, unsure: false, error: runCopy.again(networkName(chain)) }) : sendMine(d, id, step.follow, mine)
      if (mine) {
        forget(d, id, chain)
        say = mine === 'over' ? runCopy.approveExpired : runCopy.changed(networkName(chain))
      }
      const now = current(d, id)
      say ??= now?.moved ? d.lib.OTHER_CHANGE : now?.out ? runCopy.notThere(networkName(chain)) : undefined
      return void set(d, id, { doing: 'tap', work: { do: 'follow', follow: step.follow }, unsure: false, ...(say ? { error: say } : {}) })
    }
    if (step.state === 'done') return hasIt(d, id, chain)
    // No Safe there after all: it is not one of its networks.
    forget(d, id, chain)
    const now = current(d, id)
    if (!now) return
    put(keyOf(d), { ...now, chains: now.chains.filter((c) => c !== chain) })
    return nextNetwork(d, id)
  }
  set(d, id, { doing: 'tap', work: { do: 'look' }, error: runCopy.notYet(networkName(chain)) })
}

/** The account is past this change, or has another one (another tab, another phone): this run ends, the account is read again, and what it needs now is shown under its own name. */
async function movedOn(d: RunDeps, id: number): Promise<void> {
  // Never round and round: the second time the person asks for it.
  if (current(d, id)?.moved) return void set(d, id, { doing: 'tap', work: { do: 'look' }, error: runCopy.networksUnread })
  if (!set(d, id, { doing: 'ready' })) return
  d.changed()
  const networks = await readNetworks(d)
  // Not known what the account needs now: this change stays, and its button looks again.
  if (!networks) return void set(d, id, { doing: 'tap', work: { do: 'look' }, error: runCopy.networksUnread })
  const run = current(d, id)
  if (!run) return
  record(d.accountKey, run.token, null, true)
  put(keyOf(d), null)
  const goesOn = resumeRun(d, networks, null)
  const { then } = run
  const real = runs.get(keyOf(d))
  if (goesOn && real) return put(keyOf(d), { ...real, moved: true, ...(then ? { then } : {}) })
  if (!then) return
  put(keyOf(d), { ...then, id: ++ids })
  if (then.work.do !== 'wallet') press(d)
}

/** Refused because another network still waits for an earlier signer change: that one first, then `run` again from `redo`. */
async function earlier(d: RunDeps, run: SignerRun, redo: Work, e: ApiRequestError): Promise<void> {
  d.changed()
  const networks = await readNetworks(d)
  const left = networks && halfWay(networks)
  if (!networks || !left) return void set(d, run.id, { ...back(redo), error: says(e) })
  const paused = current(d, run.id)
  if (!paused) return
  const { error: _, taken: __, sent: ___, out: ____, ...rest } = paused
  const op = left.removes ? 'remove' : 'add'
  const who = left.removes ?? left.adds ?? networks.signer?.address
  const stand = standOf(networks)
  const at = nextOf(stand) ?? left.chainId
  const id = ++ids
  put(keyOf(d), {
    id,
    op,
    kind: op === 'add' && isIt(who, networks.signer?.address) ? networks.signer!.kind : 'wallet',
    ...(who ? { who } : {}),
    ...stand,
    short: true,
    at,
    out: sentTo(networks, at),
    doing: 'ready',
    work: { do: 'look' },
    since: Date.now(),
    token: newToken(),
    then: { ...rest, ...chainsOf(networks), done: [], at: run.op === 'remove' ? BASE : 'confirm', ...back(redo) },
  })
  return look(d, id, at, 'ask', says(e))
}
