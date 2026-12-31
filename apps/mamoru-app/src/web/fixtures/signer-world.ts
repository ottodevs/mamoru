// ?signer=<chains> (dev only, otto/mamoru#675): the account takes and loses signers as the Worker and the chains do it, with the
// passkey prompts of the browser. `<chains>`: the other networks it has a Safe on ("143", "143,1", or nothing). It is kept
// for the tab, so a reload finds the account as it left it. &net=<ms>: how long a network takes to confirm (default 1200). &read=<ms>:
// how long Mamoru takes to look at another network (default 400).
// &apart: the approvals of the other networks do not come with the one on Base (a Worker from before otto/mamoru#676). &cut: the
// Worker is stopped before it sends them. &moved=<chain>: that Safe runs something else while Base confirms.
// &refuse=<chain>: the first approval there is refused. &quiet=<chain>: its first approval gets no answer, and lands later.
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import type { Address } from '@mamoru/domain'
import { ApiRequestError, type ApiClient } from '../api/client.ts'
import type { BackupToSign, SentWithBase } from '../lib/account-security.ts'
import { FIXTURE_ADDRESS } from './empty-account.ts'

const BASE = 8453
const KEY = 'mamoru.fixture.signer'
const MONAD_SAFE = '0x5a7e666666666666666666666666666666666666'
const FIRST = '0x94a4f6affbd8975951142c3999aeab7ecee555c2'
const NETWORK: Record<number, string> = { 143: 'Monad', 1: 'Ethereum' }

type World = {
  safes: Record<number, { owners: string[]; nonce: number; open?: string; sending?: string }>
  signer: { address: string; kind: 'wallet' | 'passkey' } | null
  removed: string | null
  /** The credentials of the second passkeys the Worker has recorded, by owner. */
  recorded: Record<string, string>
  kinds: Record<string, 'wallet' | 'passkey'>
  prepares: number
  /** What the next approval on a chain gets instead of an answer. */
  refuse: number
  quiet: number
}

const query = () => new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
export const signerWorldOn = (): boolean => query().has('signer')

function load(): World {
  const kept = sessionStorage.getItem(KEY)
  if (kept) return JSON.parse(kept) as World
  const chains = (query().get('signer') ?? '').split(',').filter(Boolean).map(Number)
  // &wallet: the account has a wallet as its second signer already.
  const owners = query().has('wallet') ? ['0x70997970c51812dc3a010c7d01b50e0d17dc79c8', FIRST] : [FIRST]
  const safe = () => ({ owners: [...owners], nonce: 7 })
  return { safes: Object.fromEntries([BASE, ...chains].map((c) => [c, safe()])), signer: null, removed: null, recorded: {}, kinds: owners.length > 1 ? { [owners[0]!]: 'wallet' } : {}, prepares: 0, refuse: Number(query().get('refuse')), quiet: Number(query().get('quiet')) }
}
function change<T>(f: (w: World) => T): T {
  const w = load()
  const out = f(w)
  sessionStorage.setItem(KEY, JSON.stringify(w))
  return out
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const same = (a: readonly string[], b: readonly string[]) => a.join() === b.join()
/** Every call this page made, for the browser checks. */
const note = (call: string) => ((globalThis as { signerCalls?: string[] }).signerCalls ??= []).push(call)

type Stands = { state: 'none' } | { state: 'in-sync' } | { state: 'behind'; adds: string } | { state: 'behind-remove'; removes: string }

async function prepare(chainId: number, owner: string, op: 'add' | 'remove'): Promise<BackupToSign> {
  const [{ addOwnerTx, ownersAfterAdd, ownersAfterRemove, prevOwnerOf, removeOwnerTx, safeTxHashOf }, { getAddress }] = await Promise.all([import('@mamoru/account/backup-owner'), import('viem')])
  const safeOn = (c: number) => getAddress(c === 143 ? MONAD_SAFE : FIXTURE_ADDRESS.toLowerCase()) as Address
  const who = getAddress(owner) as Address
  const build = (w: World, chainId: number): BackupToSign => {
    const at = safeOn(chainId)
    const s = w.safes[chainId]!
    const owners = s.owners.map((o) => getAddress(o) as Address)
    const prev = prevOwnerOf(owners, who)
    const tx = op === 'add' ? addOwnerTx(at, who, BigInt(s.nonce)) : removeOwnerTx(at, prev!, who, BigInt(s.nonce))
    s.open = `p${++w.prepares}`
    return {
      prepareId: s.open,
      safe: at,
      chainId,
      safeTxHash: safeTxHashOf(at, chainId, tx),
      tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: String(s.nonce) },
      backup: who,
      owners,
      expectedOwners: op === 'add' ? ownersAfterAdd(owners, who) : ownersAfterRemove(owners, who),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      ...(op === 'remove' ? { op, prev: prev! } : {}),
    }
  }
  return change((w) => {
    const p = build(w, chainId)
    if (chainId !== BASE || query().has('apart')) return p
    const next = othersOf(w).map((c) => {
      const { prepareId: _, ...prepared } = build(w, c)
      return { chainId: c, network: NETWORK[c]!, prepared }
    })
    return next.length ? { ...p, next } : p
  })
}
const othersOf = (w: World): number[] => Object.keys(w.safes).map(Number).filter((c) => c !== BASE).sort((a, b) => b - a)

/** The change on Base, and then the Worker: what was approved with it goes to each network, and the page only looks. */
async function onwards(next: SentWithBase[] | undefined, owner: string, op: 'add' | 'remove') {
  const moved = Number(query().get('moved'))
  if (moved) change((w) => w.safes[moved]!.nonce++)
  const done = await run(BASE, owner, op)
  if (!next?.length) return done
  if (query().has('cut') || moved) return { ...done, next: next.map((n) => n.chainId) }
  for (const { chainId } of next) {
    void wait(Number(query().get('read') ?? 400)).then(() => {
      change((w) => (w.safes[chainId]!.sending = owner.toLowerCase()))
      return run(chainId, owner, op).finally(() => change((w) => delete w.safes[chainId]!.sending))
    }).catch(() => {})
  }
  return { ...done, next: next.map((n) => n.chainId) }
}

/** An approved change of owners runs on `chainId` once the network confirmed it. */
async function run(chainId: number, owner: string, op: 'add' | 'remove') {
  const held = change((w) => {
    const [refuse, quiet] = [w.refuse === chainId, w.quiet === chainId]
    if (refuse) w.refuse = 0
    if (quiet) w.quiet = 0
    return { refuse, quiet }
  })
  const land = () =>
    change((w) => {
      const s = w.safes[chainId]!
      s.owners = op === 'add' ? [owner.toLowerCase(), ...s.owners] : s.owners.filter((o) => o !== owner.toLowerCase())
      s.nonce++
      return [...s.owners] as Address[]
    })
  const net = Number(query().get('net') ?? 1200)
  if (held.refuse) {
    await wait(300)
    throw new ApiRequestError(503, { error: `${NETWORK[chainId] ?? 'Base'} did not take it. Nothing was sent.`, code: 'OPERATOR_UNAVAILABLE' })
  }
  if (held.quiet) {
    await wait(net)
    setTimeout(land, net)
    throw new ApiRequestError(503, { error: 'Mamoru did not hear back in time.', code: 'BACKUP_PENDING', unsure: true })
  }
  // On chain first, and answered once it is deep enough.
  await wait(net / 2)
  const owners = land()
  await wait(net / 2)
  return { state: 'done' as const, chainId, safe: FIXTURE_ADDRESS as Address, backup: owner as Address, owners }
}

/** What a chain needs to be as Base is. */
function stands(w: World, chainId: number): Stands {
  const s = w.safes[chainId]
  if (!s) return { state: 'none' }
  const home = w.safes[BASE]!.owners
  if (same(s.owners, home)) return { state: 'in-sync' }
  const extra = s.owners.find((o) => !home.includes(o))
  return extra ? { state: 'behind-remove', removes: extra } : { state: 'behind', adds: home.find((o) => !s.owners.includes(o))! }
}

export function signerStatus(base: GuardianStatusJson): GuardianStatusJson {
  if (base.state !== 'deployed') return base
  const w = load()
  const owners = w.safes[BASE]!.owners
  const passkeys = owners.filter((o) => w.kinds[o] === 'passkey')
  const on = (chain: number) => ({ chainId: chain, passkeys: [{ owner: FIRST, credentialId: 'Zml4dHVyZQ' }, ...w.safes[chain]!.owners.flatMap((o) => (w.recorded[o] ? [{ owner: o, credentialId: w.recorded[o] }] : []))] })
  const ready = (o: string) => !!w.recorded[o] && Object.values(w.safes).every((s) => s.owners.includes(o))
  return { ...base, owners, methods: { signing: owners.length, recovery: base.guardians?.length ?? 0, ok: owners.length > 1 || !!base.guardians?.length }, ownerKinds: w.kinds, unusableOwners: passkeys.filter((o) => !ready(o)), ...(Object.keys(w.recorded).length ? { passkeysOn: Object.keys(w.safes).map(Number).sort((a, b) => b - a).map(on) } : {}) } as GuardianStatusJson
}

export const signerWorld: Partial<ApiClient> = {
  backupOwnerChallenge: async (_, { address }) => {
    note('challenge')
    const { backupOwnerChallenge } = await import('@mamoru/account/backup-owner')
    const [nonce, issuedAt] = [crypto.randomUUID(), new Date().toISOString()]
    return { backup: address as Address, nonce, issuedAt, expiresAt: new Date(Date.now() + 600_000).toISOString(), message: backupOwnerChallenge({ account: FIXTURE_ADDRESS, backup: address as Address, nonce, issuedAt }) }
  },
  backupOwnerPrepare: async (_, { proof }) => {
    note('prepare')
    await wait(400)
    change((w) => {
      w.signer = { address: proof.address.toLowerCase(), kind: proof.kind === 'passkey' ? 'passkey' : 'wallet' }
      w.kinds[w.signer.address] = w.signer.kind
    })
    return prepare(BASE, proof.address, 'add')
  },
  backupOwner: async (_, { next }) => {
    note(['approve 8453', ...(next ?? []).map((n) => n.chainId)].join(' + '))
    const { address } = load().signer!
    return onwards(next, address, 'add')
  },
  recordSecondPasskey: async (_, { credentialId }) => {
    note('record')
    await wait(150)
    const { address } = load().signer!
    change((w) => (w.recorded[address] = credentialId))
    return { ok: true, proxy: address }
  },
  signerNetworks: async () => {
    note('networks')
    await wait(200)
    const w = load()
    const networks = othersOf(w)
    return {
      signer: w.signer && { ...w.signer, onBase: w.safes[BASE]!.owners.includes(w.signer.address) },
      owners: [...w.safes[BASE]!.owners],
      networks: networks.map((chainId) => {
        const s = stands(w, chainId)
        if (w.safes[chainId]!.sending) return { chainId, state: 'pending' }
        return { chainId, state: s.state === 'none' ? 'unread' : s.state, ...('removes' in s ? { removes: s.removes } : 'adds' in s ? { adds: s.adds } : {}) }
      }),
    }
  },
  backupOwnerFollow: async (_, { chainId }) => {
    note(`follow ${chainId}`)
    await wait(Number(query().get('read') ?? 400))
    const s = stands(load(), chainId)
    if (load().safes[chainId]?.sending) return { state: 'pending', chainId }
    if (s.state === 'none') return { state: 'none', chainId }
    if (s.state === 'in-sync') return { state: 'in-sync', chainId, owners: load().safes[chainId]!.owners as Address[] }
    const prepared = s.state === 'behind-remove' ? await prepare(chainId, s.removes, 'remove') : await prepare(chainId, s.adds, 'add')
    return { state: 'sign', chainId, network: NETWORK[chainId]!, prepared }
  },
  backupOwnerFollowSubmit: async (_, { chainId, prepareId }) => {
    note(`approve ${chainId}`)
    if (query().has('strict') && load().safes[chainId]!.open !== prepareId) throw new ApiRequestError(409, { error: 'That approval is not known. Nothing was sent. Start again.', code: 'BACKUP_NOT_NAMED' })
    const s = stands(load(), chainId)
    const sent = s.state === 'behind-remove' ? run(chainId, s.removes, 'remove') : run(chainId, s.state === 'behind' ? s.adds : load().safes[BASE]!.owners[0]!, 'add')
    return sent.catch((e: unknown) => {
      if (e instanceof ApiRequestError && e.unsure) return { state: 'pending' as const, chainId, unsure: true }
      throw e
    })
  },
  signerRemovePrepare: async (_, { owner }) => {
    note('prepare')
    await wait(400)
    change((w) => (w.removed = owner.toLowerCase()))
    return prepare(BASE, owner, 'remove')
  },
  signerRemove: async (_, { next }) => {
    note(['approve 8453', ...(next ?? []).map((n) => n.chainId)].join(' + '))
    const removed = load().removed!
    return onwards(next, removed, 'remove')
  },
}
