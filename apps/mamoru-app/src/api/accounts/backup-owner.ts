import { Hono, type Context } from 'hono'
import { decodeFunctionResult, encodeFunctionData, getAddress, isAddress, isAddressEqual, zeroAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { addOwnerTx, backupOwnerChallenge, BackupOwnerError, followerState, isAddOwnerOnly, ownersAfterAdd, ownersAfterRemove, prevOwnerOf, removeOwnerTx, safeTxHashOf, sameOwners, SENTINEL, verifyBackupProof, type BackupProof, type FollowerState } from '@mamoru/account/backup-owner'
import { isV4RemoteSpec, remoteAccountKey } from '@mamoru/account/remote'
import { passkeyOwner, proofKey } from '@mamoru/account/passkey-owner'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import type { AppEnv } from '../context.ts'
import { liveFunds, operatorUrlFor } from '../env.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { SLEEVE_KEY } from '../onboarding/account.ts'
import { BASE, chainReady, ownedSleeve } from '../sleeves.ts'
import { FUNDING_RPC_TIMEOUT_MS, fundingRpcUrls, ReadError, rpc, rpcQuantity } from './chain-funding.ts'
import { MAX_PROVIDERS, providersIn, type ChainFetch } from './other-chains.ts'
import { ownerRpcUrls } from './safe-owners.ts'
import { answerWithCredentials, approvalsOf, approverNamed, approverOfRemoval, approvingPasskeys, credentialsOn, hintedOwner, ownerThatSigned, prepareFor, removesItself, withCredentials, withoutOwner, type Approvals, type ApproverKey } from './approver.ts'
import { confirmedOwners, ownerSetRow, readSafeOwners, settleOwnerSet } from './owner-set.ts'
import { ownersOf, type AccountRow } from './store.ts'
import { homeNow, preparedRemoveMismatch, recordRemoval, removalOf, settleRemoval } from './owner-removal.ts'
import { heldOf, keeps, keptForRemoval } from './session-owners.ts'
import { statusForRules, waysInThere } from './guardian.ts'
import { heldThere, isChainThere, lastMethodThere, type ChainThere } from './guardian-safes.ts'
import { anotherNonce, nonceRefusal, nonceTwice, NOTHING_CHANGED } from './safe-nonce.ts'
import { keepNamedSigner, recordProvenSigner } from './passkeys.ts'
import { opensWithout, removalVerdict } from '@mamoru/account/security'
import { accountContext, base64url, MAX_BODY_BYTES, OPERATOR_TIMEOUT_MS, operatorSignature, type OperatorFetch } from './operator.ts'

// otto/mamoru#507: a backup owner on the account's Safe (#493), relayed.
//
// 1. challenge: the owner names the backup (a recovery file's address or their own wallet); the Worker issues a nonce,
//    single use, bound to this account and this backup, for BACKUP_CHALLENGE_TTL_MS.
// 2. prepare: the backup's signature over that exact text. The nonce is spent first (whatever the outcome), then the proof
//    is checked; only then is the operator asked to build the add, with the proof (it checks it again). Its answer is
//    rebuilt here: the transaction must be `addOwnerWithThreshold(backup, 1)` from the account's Safe to itself, nothing
//    else, with the hash the passkey will sign.
// 3. submit: the passkey's assertion, passed to the operator with the backup named in step 2 (#539), which sends exactly
//    what it prepared, and only when that prepare is for the named backup. A confirmed add
//    records the account's owner set, in order (account_owner_sets), for the Safes of the account not deployed yet.
//    otto/mamoru#498 (P1-4): only the set the signed add gives (the backup first, then the last recorded set, else the
//    owners the Safe was created with) and only once the Worker's own read of the home Safe shows exactly that set. An
//    operator that reports any other set is refused. A read that disagrees or does not answer records nothing here; the
//    next sibling build check, or the next backup's prepare, reads the home again and records it then; either refuses
//    while the home cannot say (owner-set.ts settleOwnerSet).
//
// Started from the Base home only. A V4 account's Monad remote then moves to the new owner set (#508, owner-move.ts). The
// account's other Safes follow the home with the same add (otto/mamoru#508, `follow` below): its design-C Safe on Monad
// (relayed by the Monad operator) and its Safe on Ethereum (relayed by the Base operator through BridgeOut), each signed
// by the passkey over that chain's own hash. One owner change at a time: a new add on Base is refused while one of those
// Safes is behind or cannot be read. A sibling set up later adds the recorded owner set in its own setup (checked here
// against account_owner_sets, operator.ts checkBuilt).

/** How long an issued challenge can be answered. The operator accepts a proof as old as this, no older. */
export const BACKUP_CHALLENGE_TTL_MS = 10 * 60_000
/** Unspent challenges one account may hold at once. */
export const BACKUP_OPEN_CHALLENGES = 5

type ChallengeRow = { nonce: string; account_key: string; backup: string; kind: 'recovery-file' | 'wallet' | 'passkey'; issued_at: string; expires_at: number; used_at: number | null }

// otto/mamoru#512: a recovery file is a guardian of the 7-day recovery module (accounts/guardian.ts), never an owner.
// otto/mamoru#496: a second passkey is an owner through its SafeWebAuthnSignerProxy (the backup address is the proxy).
const KINDS = ['wallet', 'passkey'] as const

function randomNonce(): string {
  const b = new Uint8Array(32)
  crypto.getRandomValues(b)
  let bin = ''
  for (const x of b) bin += String.fromCharCode(x)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** A backup the account may take: a plain address, not reserved, not the account itself, not the passkey signer. */
function backupAddress(raw: unknown, safe: Address): Address | null {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) return null
  const b = getAddress(raw)
  if ([zeroAddress, SENTINEL, safe, address('SafeWebAuthnSharedSigner', baseRegistry)].some((x) => isAddressEqual(x as Address, b))) return null
  return b
}

/** otto/mamoru#496: the proxy of the account's own passkey, or null when its key cannot be read. Never a backup. */
function ownPasskeyProxy(row: Pick<AccountRow, 'passkey_x' | 'passkey_y'>): Address | null {
  const key = proofKey({ x: row.passkey_x, y: row.passkey_y })
  if (!key) return null
  try {
    return passkeyOwner(key.x, key.y, baseRegistry).address
  } catch {
    return null
  }
}

const hex32 = (v: bigint): Hex => `0x${v.toString(16).padStart(64, '0')}`

/**
 * otto/mamoru#675: whether an approval is of the transaction `hash`: its client data name that hash as what the passkey
 * signed. It says which prepare an approval belongs to, never that it is good: the operator checks the signature.
 */
export function approvesHash(clientDataJSON: unknown, hash: Hex): boolean {
  if (typeof clientDataJSON !== 'string') return false
  try {
    const { challenge } = JSON.parse(atob(clientDataJSON.replace(/-/g, '+').replace(/_/g, '/'))) as { challenge?: unknown }
    const bytes = (hash.slice(2).match(/../g) ?? []).map((b) => String.fromCharCode(Number.parseInt(b, 16)))
    return typeof challenge === 'string' && challenge.replace(/=+$/, '') === btoa(bytes.join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  } catch {
    return false
  }
}

/** otto/mamoru#508: the chains a backup follows the home to. */
export const MONAD = 143
export const ETHEREUM = 1
export const NETWORK: Record<number, string> = { [MONAD]: 'Monad', [ETHEREUM]: 'Ethereum' }

/** otto/mamoru#508: the account's design-C Safe on Monad (its own row, keyed from the home), or null. A V4 remote is not one: its owner move redeploys it with the new owners. */
export async function designCRow(db: AppEnv['Bindings']['DB'], home: Pick<AccountRow, 'account_key' | 'user_id'>): Promise<AccountRow | null> {
  const r = await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND user_id = ? AND chain_id = ?').bind(remoteAccountKey(home.account_key, MONAD), home.user_id, MONAD).first<AccountRow>()
  if (!r?.remote_json) return null
  try {
    return isV4RemoteSpec(JSON.parse(r.remote_json) as { policyId: string }) ? null : r
  } catch {
    return r
  }
}

/** Independent providers that must agree before the Worker trusts what it read on Ethereum. */
export const ETHEREUM_QUORUM = 2

/**
 * otto/mamoru#508: the hold on one of the account's other Safes: the follower nonce an add was prepared at. Active
 * ('prepared', 'sent') until the Worker reads that Safe's nonce past it; 'released' after.
 */
export type FollowHold = { account_key: string; chain_id: number; safe_nonce: string; backup: string; prepare_id: string; state: 'prepared' | 'sent' | 'released'; updated_at: string }

/**
 * otto/mamoru#675: the refusals (5xx) that an operator gives to the submit of an owner change only before it sends anything, or
 * once the chain says that it did not run: the change can be approved again. Each one is in the operator's own submit: the
 * request never got in (OPERATOR_BUSY), it does not write there now (CHAIN_READ_ONLY, DRY_RUN_STOP), it could not read a Safe
 * or who approves (BACKUP_READ_UNAVAILABLE, OWNER_CHECK_UNAVAILABLE), the approving passkey's own contract was not made
 * (SIGNER_CREATE_FAILED, and what stops that send on Ethereum: BRIDGE_GAS_HIGH, BRIDGE_BUDGET, BRIDGE_RELAYER_EMPTY), and
 * BACKUP_SEND_FAILED: never signed by the relayer, or its Safe moved on without it. Any other one may have been sent.
 */
export const NOT_SENT: ReadonlySet<string> = new Set(['OPERATOR_BUSY', 'CHAIN_READ_ONLY', 'DRY_RUN_STOP', 'BACKUP_READ_UNAVAILABLE', 'OWNER_CHECK_UNAVAILABLE', 'SIGNER_CREATE_FAILED', 'BRIDGE_GAS_HIGH', 'BRIDGE_BUDGET', 'BRIDGE_RELAYER_EMPTY', 'BACKUP_SEND_FAILED'])

/** The refusals of an operator that has a change of this account under way there, or that is making one now. */
const IN_FLIGHT: ReadonlySet<string> = new Set(['BACKUP_PENDING', 'BACKUP_BUSY'])

/**
 * otto/mamoru#675: how long a change that was sent and that its Safe has not run is waited for before the same one may be
 * approved again. More than the operator can take to answer: by then it either has it in flight, and refuses, or never had it.
 */
export const FOLLOW_AGAIN_MS = 5 * 60_000

/** Spec 024 (otto/mamoru#676): the change of the home on another Safe of the account, to approve before the home has it. No prepare id: no operator prepared it. */
export type NextApproval = { chainId: number; network: string; prepared: { safe: Address; chainId: number; safeTxHash: Hex; tx: { to: Address; value: '0'; data: Hex; operation: 0; nonce: string }; backup: Address; owners: Address[]; expectedOwners: Address[]; expiresAt: string; op?: 'remove'; prev?: Address; credentialIds?: string[] } }
/** The approval of one, as it comes with the approval of the home's own. */
export type SignedNext = { chainId: number; authenticatorData: string; clientDataJSON: string; signature: string; credentialId?: string }

/** `next` of a submit; null when it is not what the app sends: nothing is sent then. At most one per network. */
export function signedNext(v: unknown): SignedNext[] | null {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 2) return null
  const out: SignedNext[] = []
  for (const n of v as (Record<string, unknown> | null)[]) {
    if (typeof n !== 'object' || n === null) return null
    const { chainId, authenticatorData, clientDataJSON, signature, credentialId } = n
    if ((chainId !== MONAD && chainId !== ETHEREUM) || out.some((o) => o.chainId === chainId)) return null
    if (typeof authenticatorData !== 'string' || typeof clientDataJSON !== 'string' || typeof signature !== 'string' || (credentialId !== undefined && typeof credentialId !== 'string')) return null
    out.push({ chainId, authenticatorData, clientDataJSON, signature, ...(credentialId !== undefined ? { credentialId } : {}) })
  }
  return out
}

/** An operator's answer with the Worker's own `next` beside what it says, and never one that the operator wrote. Anything that is not an object passes as it came. */
function withNext<R extends { text: string }>(r: R, next: readonly unknown[] = []): R {
  try {
    const v = JSON.parse(r.text) as unknown
    if (typeof v !== 'object' || v === null || Array.isArray(v) || (!next.length && !('next' in v))) return r
    return { ...r, text: JSON.stringify({ ...v, next: next.length ? next : undefined }) }
  } catch {
    return r
  }
}

/** What an operator or an error answered with, for a log: a state of these or a code (`BACKUP_BUSY`), and nothing else that it may hold. */
const word = (v: unknown): string | undefined => (typeof v === 'string' && (['sign', 'pending', 'done', 'in-sync', 'none', 'Error', 'TypeError', 'TimeoutError', 'AbortError'].includes(v) || /^(?=.{3,40}$)[A-Z]+(_[A-Z]+)+$/.test(v)) ? v : undefined)

/** A following Safe as the Worker reads it: deployed with these owners and this nonce, no code at the address, or not read. */
export type FollowerRead = { kind: 'safe'; owners: Address[]; nonce: bigint } | { kind: 'none' } | { kind: 'unread' }

/** Blocks under Monad's head a final read is taken at when the provider has no 'finalized' tag (Monad finalizes in ~1 s). */
export const MONAD_SAFE_DEPTH = 10n
/** Independent providers that must agree for a final read on Monad (MONAD_RPC_URLS must name two; one endpoint behind a load balancer such as Lasso counts once). */
export const MONAD_FINAL_QUORUM = 2

/** The block a read is taken at: 'finalized' (else, on Monad, MONAD_SAFE_DEPTH under the head) for a final read, the head otherwise. */
async function readBlock(fetcher: ChainFetch, url: string, chainId: number, final: boolean): Promise<bigint> {
  if (!final) return rpcQuantity(fetcher, url, 'eth_blockNumber', [])
  const res = await fetcher(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['finalized', false] }),
    signal: AbortSignal.timeout(FUNDING_RPC_TIMEOUT_MS),
  }).catch(() => null)
  const body = res?.ok ? ((await res.json().catch(() => null)) as { result?: { number?: unknown } | null; error?: unknown } | null) : null
  const n = body?.result?.number
  if (typeof n === 'string' && /^0x[0-9a-f]+$/i.test(n)) return BigInt(n)
  // Ethereum always has a finalized block: no answer is no read. Monad may not name it: a few blocks under its head.
  if (chainId !== MONAD) throw new Error('no finalized block')
  const head = await rpcQuantity(fetcher, url, 'eth_blockNumber', [])
  if (head <= MONAD_SAFE_DEPTH) throw new Error('chain too short')
  return head - MONAD_SAFE_DEPTH
}

/**
 * otto/mamoru#508: a following Safe's owners and nonce, read by the Worker itself. A provider that answers must say it is
 * `chainId` (eth_chainId) and answer every read, all of them taken at one block number per provider (owners and nonce of
 * the same block); a provider that does not answer (down, refusing, timing out) is left out, logged with why
 * (otto/mamoru#594: one provider of three down failed every add on beta, 10 Dec). At least `quorum` of them must answer
 * (by default two, or the one provider configured; two addresses of one provider count once, otto/mamoru#670), and all that
 * answer must agree (no code everywhere, or the same owners in the same order and the same nonce). A provider on another
 * chain still refuses the read: it is misconfigured, not down. `final`: that block is the finalized one (a reorg cannot undo what it shows).
 * Anything else, any error included, is `unread`: the caller refuses. `known`: D1 knows a Safe of the account there, so
 * "no code" cannot be right and is `unread` too.
 */
export async function readFollowerOwners(fetcher: ChainFetch, urls: readonly string[], safe: Address, o: { chainId: number; quorum?: number; known?: boolean; final?: boolean }): Promise<FollowerRead> {
  const ownersCall = encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' })
  const nonceCall = encodeFunctionData({ abi: safeAbi, functionName: 'nonce' })
  const pool = urls.slice(0, MAX_PROVIDERS)
  const quorum = o.quorum ?? Math.min(2, providersIn(pool))
  if (!pool.length || providersIn(pool) < quorum) return { kind: 'unread' }
  // otto/mamoru#675: every provider at once, and what one is asked at once too: a slow or refusing one holds up no other.
  const one = async (url: string, i: number): Promise<FollowerRead | 'elsewhere' | null> => {
    try {
      const [id, block] = await Promise.all([rpcQuantity(fetcher, url, 'eth_chainId', []), readBlock(fetcher, url, o.chainId, !!o.final).catch((e: unknown) => ({ failed: e }))])
      if (id !== BigInt(o.chainId)) {
        console.error('backup-owner follower read: provider on another chain', `provider ${i + 1} of ${pool.length}`)
        return 'elsewhere'
      }
      if (typeof block !== 'bigint') throw block.failed
      const at = `0x${block.toString(16)}`
      const [code, owners, nonce] = await Promise.allSettled([rpc(fetcher, url, 'eth_getCode', [safe, at]), rpc(fetcher, url, 'eth_call', [{ to: safe, data: ownersCall }, at]), rpc(fetcher, url, 'eth_call', [{ to: safe, data: nonceCall }, at])])
      const said = (r: PromiseSettledResult<string>): Hex => {
        if (r.status === 'rejected') throw r.reason
        return r.value as Hex
      }
      const there = said(code)
      if (!there || there === '0x') return { kind: 'none' }
      const list = decodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', data: said(owners) }) as readonly string[]
      return { kind: 'safe', owners: list.map((x) => getAddress(x)), nonce: decodeFunctionResult({ abi: safeAbi, functionName: 'nonce', data: said(nonce) }) as bigint }
    } catch (e) {
      // The reason only (an RPC status, a timeout): never the provider's URL, which may carry its key.
      console.error('backup-owner follower read failed', `chain ${o.chainId} provider ${i + 1} of ${pool.length}:`, e instanceof ReadError ? e.message : 'bad answer')
      return null
    }
  }
  const all = await Promise.all(pool.map(one))
  // One on another chain, or a Safe with no owners: nothing of this read is believed.
  if (all.some((r) => r === 'elsewhere' || (r !== null && r.kind === 'safe' && !r.owners.length))) return { kind: 'unread' }
  const reads = all.filter((r): r is FollowerRead => r !== null)
  const heard = providersIn(pool.filter((_, i) => all[i] !== null))
  if (heard < quorum) {
    console.error('backup-owner follower read: too few providers answered', `chain ${o.chainId}: ${heard} of ${providersIn(pool)}, ${quorum} needed`)
    return { kind: 'unread' }
  }
  const first = reads[0]!
  const agree = reads.every((r) => r.kind === first.kind && (r.kind !== 'safe' || (first.kind === 'safe' && sameOwners(r.owners, first.owners) && r.nonce === first.nonce)))
  if (!agree) {
    console.error('backup-owner follower read: providers disagree')
    return { kind: 'unread' }
  }
  if (first.kind === 'none' && o.known) return { kind: 'unread' }
  return first
}

/** One of the account's other Safes: its row, what the Worker read there, and how that stands against the home. */
type Follower = { chainId: number; row: AccountRow; read: FollowerRead; state: FollowerState }

export function followerOfRead(read: FollowerRead, home: readonly Address[]): FollowerState {
  if (read.kind === 'none') return { state: 'not-deployed' }
  return followerOf(read.kind === 'safe' ? read.owners : null, home)
}

/** otto/mamoru#508: a following Safe's owners (null: not read) against the home's set. */
export function followerOf(owners: readonly Address[] | null, home: readonly Address[]): FollowerState {
  if (!owners) return { state: 'unread', error: 'not read' }
  return followerState({ kind: 'safe', owners: [...owners], threshold: 1n, nonce: 0n, modules: [], moreModules: false, guard: zeroAddress }, home)
}

/** What the operator's prepare must be, rebuilt here. Null when it is exactly that; otherwise why not. */
export function preparedMismatch(row: Pick<AccountRow, 'address' | 'chain_id'>, backup: Address, body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return 'no body'
  const b = body as { safe?: unknown; chainId?: unknown; safeTxHash?: unknown; backup?: unknown; owners?: unknown; expectedOwners?: unknown; tx?: { to?: unknown; value?: unknown; data?: unknown; operation?: unknown; nonce?: unknown } }
  if (typeof b.safe !== 'string' || !isAddress(b.safe, { strict: false }) || !isAddressEqual(b.safe, row.address)) return 'another Safe'
  if (b.chainId !== row.chain_id) return 'another chain'
  if (typeof b.backup !== 'string' || !isAddress(b.backup, { strict: false }) || !isAddressEqual(b.backup, backup)) return 'another backup'
  const t = b.tx
  if (!t || typeof t.to !== 'string' || !isAddress(t.to, { strict: false }) || t.value !== '0' || t.operation !== 0 || typeof t.data !== 'string' || typeof t.nonce !== 'string' || !/^[0-9]{1,30}$/.test(t.nonce)) return 'malformed tx'
  const tx = { to: getAddress(t.to), value: 0n, data: t.data as Hex, operation: 0 as const, nonce: BigInt(t.nonce) }
  if (!isAddOwnerOnly(tx, row.address, backup)) return 'not the add alone'
  if (typeof b.safeTxHash !== 'string' || safeTxHashOf(row.address, row.chain_id, tx).toLowerCase() !== b.safeTxHash.toLowerCase()) return 'safeTxHash'
  const list = (v: unknown) => (Array.isArray(v) && v.every((o) => typeof o === 'string' && isAddress(o, { strict: false })) ? (v as string[]).map((o) => getAddress(o)) : null)
  const owners = list(b.owners)
  const expected = list(b.expectedOwners)
  if (!owners || !expected || !sameOwners(expected, ownersAfterAdd(owners, backup))) return 'owner set'
  return null
}

/**
 * otto/mamoru#498: what a confirmed add may be recorded as, or why not. `reported`: the operator's owners; `signed`: the set
 * the passkey's add gives on the Safe as created; `chain`: the Worker's own read of the home Safe (null: no answer).
 */
export function confirmedOwnerSet(reported: readonly Address[] | null, signed: readonly Address[], chain: readonly Address[] | null): { record: Address[] } | { refuse: string } | { skip: string } {
  if (!reported || !sameOwners(reported, signed)) return { refuse: `the operator reported ${reported?.join(',') ?? 'no list'}, the signed add gives ${signed.join(',')}` }
  if (!chain) return { skip: 'the home Safe could not be read' }
  if (!sameOwners(chain, signed)) return { skip: `the home Safe holds ${chain.join(',')}` }
  return { record: [...signed] }
}

/** The nonce of a prepare that was rebuilt already. */
const nonceIn = (prepared: unknown): unknown => (prepared as { tx: { nonce: unknown } }).tx.nonce

export function backupOwnerRoutes(operatorFetch: OperatorFetch, chainFetch: ChainFetch = (input, init) => fetch(input, init)) {
  const routes = new Hono<AppEnv>()

  /** The signed-in owner's Base home row for the path's key, or a response that says why not. */
  const homeRow = async (c: Context<AppEnv>): Promise<AccountRow | Response> => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
    const accountKey = c.req.param('accountKey') ?? ''
    if (!SLEEVE_KEY.test(accountKey)) return accountNotFound(c)
    const row = await ownedSleeve(c, session.userId, accountKey)
    if (!row) return accountNotFound(c)
    c.set('accountKey', row.account_key)
    if (row.chain_id !== BASE || row.remote_json) return apiError(c, 409, 'Add the backup from your account on Base.', 'BACKUP_NOT_OFFERED')
    return row
  }

  const readJson = async (c: Context<AppEnv>): Promise<Record<string, unknown> | Response> => {
    const declared = Number(c.req.header('content-length') ?? '0')
    if (declared > MAX_BODY_BYTES) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    const text = await c.req.text()
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    try {
      const v = JSON.parse(text || '{}') as unknown
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    } catch {
      return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    }
  }

  const GATEWAY_GAVE_UP = new Set([502, 504, 520, 521, 522, 523, 524])
  /** The code of an operator's refusal, or null when the answer is not one. */
  const operatorCode = (text: string): string | null => {
    try {
      const v = JSON.parse(text) as unknown
      // The operator's refusals are { error, code } with a code of its catalog (upper snake case); a gateway's JSON is not.
      const o = v as { error?: unknown; code?: unknown }
      return typeof v === 'object' && v !== null && typeof o.error === 'string' && typeof o.code === 'string' && /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(o.code) ? o.code : null
    } catch {
      return null
    }
  }

  /**
   * A signed POST of `/api/accounts/<key>/<what>` at the operator of the row's chain. `lost` answers a call that was
   * started and got no answer (a timeout, a dropped connection, a gateway that gave up): by then the request may have reached the operator, so
   * only a call that never started says "Nothing was sent" for the caller. `approver`: the key of the passkey that
   * approves, when it is not the creation one (approver.ts).
   */
  const operatorPost = async (c: Context<AppEnv>, row: AccountRow, what: string, body: string, lost?: () => Promise<Response>, approver?: ApproverKey): Promise<{ status: number; text: string; type: string } | Response> => {
    const env = c.env
    const operatorUrl = operatorUrlFor(env, row.chain_id)
    if (!liveFunds(env) || !env.OPERATOR_SECRET || !operatorUrl) return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    const path = `/api/accounts/${row.account_key}/${what}`
    const header = base64url(JSON.stringify(accountContext(row, approver)))
    const ts = Math.floor(Date.now() / 1000).toString()
    const sig = await operatorSignature(env.OPERATOR_SECRET, 'POST', path, header, body, ts)
    try {
      const res = await operatorFetch(operatorUrl + path, {
        method: 'POST',
        headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, accept: 'application/json', 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(OPERATOR_TIMEOUT_MS),
      })
      const text = await res.text()
      // A gateway in front of the operator that gave up waiting (502/504, Cloudflare 520-524) answers without a code of
      // the operator's: as unknown as no answer at all.
      if (lost && GATEWAY_GAVE_UP.has(res.status) && !operatorCode(text)) {
        console.error(`operator call answered ${res.status} by a gateway`)
        return lost()
      }
      return { status: res.status, text, type: res.headers.get('content-type') ?? 'application/json' }
    } catch (e) {
      console.error('operator unreachable', e instanceof Error ? e.message : String(e))
      if (lost) return lost()
      return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    }
  }

  /** otto/mamoru#675: the operator gave no answer to an owner change on Base. The code is its own for one that it has; `unsure` says that this one may not have arrived. */
  const unheard = (c: Context<AppEnv>, error: string): Response => c.json({ error, code: 'BACKUP_PENDING', unsure: true }, 503)

  /** otto/mamoru#613 (spec 018 RC-02, RC-07): an owner-change prepare for the passkey that will approve it (approver.ts prepareFor). `owners`: the Safe's, as just read from its chain. */
  const operatorPrepare = async (c: Context<AppEnv>, a: Approvals | null, row: AccountRow, body: string, owners?: readonly Address[]) => prepareFor(a, (approver) => operatorPost(c, row, 'backup-owner/prepare', body, undefined, approver), owners)

  const pass = (r: { status: number; text: string; type: string }) => new Response(r.text, { status: r.status, headers: { 'content-type': r.type, 'cache-control': 'no-store' } })

  /** otto/mamoru#508: the RPC pool the Worker reads a following Safe from: Monad's, Ethereum's (secret pool, else ETH_RPC_URL). */
  const followerUrls = (c: Context<AppEnv>, chainId: number): string[] => ownerRpcUrls(c.env, chainId)

  /**
   * otto/mamoru#508: a Safe of the account on another chain, read by the Worker itself. Ethereum needs ETHEREUM_QUORUM
   * providers that agree; "no code" there is believed only while D1 records no follower add of the account on Ethereum.
   * The design-C Safe on Monad has its own row, so "no code" there is never believed. Also reads the nonce (the holds).
   */
  const readFollower = async (c: Context<AppEnv>, home: AccountRow, chainId: number, safe: Address, final = false): Promise<FollowerRead> => {
    if (chainId === MONAD) return readFollowerOwners(chainFetch, followerUrls(c, MONAD), safe, { chainId: MONAD, known: true, ...(final ? { final, quorum: MONAD_FINAL_QUORUM } : {}) })
    const known = await c.env.DB.prepare('SELECT 1 AS k FROM backup_follow_holds WHERE account_key = ? AND chain_id = ?').bind(home.account_key, ETHEREUM).first<{ k: number }>()
    return readFollowerOwners(chainFetch, followerUrls(c, ETHEREUM), safe, { chainId: ETHEREUM, quorum: ETHEREUM_QUORUM, known: !!known, final })
  }

  /**
   * otto/mamoru#508: the account's other Safes against the home's set `owners`: the design-C Safe on Monad (its own row)
   * and the Safe at the home's address on Ethereum. Each read by the Worker, the two at once; a Safe not deployed is left out.
   */
  const followers = async (c: Context<AppEnv>, home: AccountRow, owners: readonly Address[]): Promise<Follower[]> =>
    (await Promise.all([followerOn(c, home, MONAD, owners), followerOn(c, home, ETHEREUM, owners)])).filter((f) => f !== null)

  /** otto/mamoru#508: the one Safe of the account on `chainId` that follows the home, as the Worker reads it now. No other chain is asked. */
  const followerOn = async (c: Context<AppEnv>, home: AccountRow, chainId: number, owners: readonly Address[]): Promise<Follower | null> => {
    const row = await followerSafe(c, home, chainId)
    if (!row) return null
    const read: FollowerRead = chainId !== MONAD || (await chainReady(c, MONAD)) ? await readFollower(c, home, chainId, row.address as Address) : { kind: 'unread' }
    return { chainId, row, read, state: followerOfRead(read, owners) }
  }

  /** The follower Safe of the account on `chainId`, or null when it has none there. */
  const followerSafe = async (c: Context<AppEnv>, home: AccountRow, chainId: number): Promise<AccountRow | null> => (chainId === MONAD ? designCRow(c.env.DB, home) : home)

  const holdOf = (c: Context<AppEnv>, home: AccountRow, chainId: number) => c.env.DB.prepare('SELECT * FROM backup_follow_holds WHERE account_key = ? AND chain_id = ?').bind(home.account_key, chainId).first<FollowHold>()

  /** Whether a final read (a block that a reorg cannot take back, from independent providers that agree) shows the nonce of the Safe `there` past the hold: its approval can never run again. */
  const ranFinally = async (c: Context<AppEnv>, home: AccountRow, there: Pick<AccountRow, 'address'>, h: FollowHold): Promise<boolean> => {
    const read = await readFollower(c, home, h.chain_id, there.address as Address, true)
    return read.kind === 'safe' && read.nonce > BigInt(h.safe_nonce)
  }

  const releaseHold = (c: Context<AppEnv>, home: AccountRow, h: FollowHold) =>
    c.env.DB.prepare("UPDATE backup_follow_holds SET state = 'released', updated_at = ? WHERE account_key = ? AND chain_id = ? AND safe_nonce = ? AND state != 'released'").bind(c.var.now().toISOString(), home.account_key, h.chain_id, h.safe_nonce).run()

  /**
   * otto/mamoru#508: the holds of the account still active. A hold is released only here (or where the same read is made):
   * when the Worker's own read of that Safe shows its nonce past the one the add was prepared at, so that approval can
   * never run again. A read that fails keeps it.
   */
  const activeHolds = async (c: Context<AppEnv>, home: AccountRow): Promise<FollowHold[]> => {
    const { results } = await c.env.DB.prepare("SELECT * FROM backup_follow_holds WHERE account_key = ? AND state != 'released'").bind(home.account_key).all<FollowHold>()
    const kept = await Promise.all(
      (results ?? []).map(async (h) => {
        const safe = await followerSafe(c, home, h.chain_id)
        if (!safe || !(await ranFinally(c, home, safe, h))) return h
        await releaseHold(c, home, h)
        return null
      }),
    )
    return kept.filter((h) => h !== null)
  }

  /**
   * otto/mamoru#508: one owner change at a time. A refusal while a follower hold is active, or while one of the
   * account's other Safes is behind the home, holds other owners, or cannot be read (fail closed).
   */
  const followersBlock = async (c: Context<AppEnv>, home: AccountRow, owners: readonly Address[]): Promise<Response | null> => {
    const synced = await followersInSync(c, home, owners)
    return synced instanceof Response ? synced : null
  }

  /** The same rule (followersBlock), answering the account's other Safes as they were read: every one of them holds the home's set now. */
  const followersInSync = async (c: Context<AppEnv>, home: AccountRow, owners: readonly Address[]): Promise<Follower[] | Response> => {
    const open = await activeHolds(c, home)
    if (open.length) return apiError(c, 409, `Finish adding your last signer on ${NETWORK[open[0]!.chain_id] ?? 'your other network'} first.`, 'BACKUP_FOLLOW_PENDING')
    const synced: Follower[] = []
    for (const f of await followers(c, home, owners)) {
      if (f.state.state === 'in-sync') synced.push(f)
      if (f.state.state === 'in-sync' || f.state.state === 'not-deployed') continue
      if (f.state.state === 'behind') return apiError(c, 409, `Finish adding your last signer on ${NETWORK[f.chainId]} first.`, 'BACKUP_FOLLOWERS_BEHIND')
      if (f.state.state === 'behind-remove') return apiError(c, 409, `Finish removing your last signer on ${NETWORK[f.chainId]} first.`, 'BACKUP_FOLLOWERS_BEHIND')
      if (f.state.state === 'diverged') {
        console.error(`[alert] backup-owner ${home.account_key}: the Safe on ${NETWORK[f.chainId]} holds owners the home does not follow`)
        return apiError(c, 409, `Your Safe on ${NETWORK[f.chainId]} has other signers than your Safe on Base. Nothing was prepared. Contact support.`, 'BACKUP_FOLLOWER_DIVERGED')
      }
      return apiError(c, 503, `Mamoru could not read your account on ${NETWORK[f.chainId]} just now. Nothing was prepared. Try again in a minute.`, 'BACKUP_FOLLOWER_UNAVAILABLE')
    }
    return synced
  }

  /**
   * Spec 024 (otto/mamoru#676): the same change on each of the account's other Safes, to be approved right after the one on
   * Base and before Base has it. Built here from the Worker's own read of that Safe (`synced`: it holds the home's set, so it
   * ends with the home's next one): no operator is asked and no hold is taken. A Safe with nobody to approve is left out, and
   * so is one that was not read twice now (otto/mamoru#670, #671; `goes`: of a removal, what `goesThere` said of each), and all of them when
   * this fails: they are then approved after Base, one by one, as without this.
   */
  const nextApprovals = async (c: Context<AppEnv>, home: AccountRow, change: { op: 'add' | 'remove'; owner: Address }, synced: readonly Follower[], expiresAt: unknown, goes?: ReadonlyMap<number, boolean | null>): Promise<NextApproval[]> => {
    const { op, owner } = change
    const one = async ({ chainId, row, read }: Follower): Promise<NextApproval | null> => {
      if (read.kind !== 'safe' || typeof expiresAt !== 'string') return null
      const safe = getAddress(row.address) as Address
      const prev = op === 'remove' ? prevOwnerOf(read.owners, owner) : null
      if (op === 'remove' && !prev) return null
      const tx = prev ? removeOwnerTx(safe, prev, owner, read.nonce) : addOwnerTx(safe, owner, read.nonce)
      const every = await approvalsOf(c, row, 'owner')
      const a = op === 'remove' ? withoutOwner(every, read.owners, owner) : every
      const credentialIds = a ? await credentialsOn(c, a, chainId, safe) : undefined
      if (credentialIds && !credentialIds.length) return null
      // As when it is approved after Base: not of a later nonce, and no removal that would leave that Safe with one way in.
      if (op === 'remove' ? !goes?.get(chainId) : (await nonceTwice(c, { chainId, safe })) !== read.nonce) return null
      return {
        chainId,
        network: NETWORK[chainId]!,
        prepared: {
          safe,
          chainId,
          safeTxHash: safeTxHashOf(safe, chainId, tx),
          tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: tx.nonce.toString() },
          backup: owner,
          owners: [...read.owners],
          expectedOwners: prev ? ownersAfterRemove(read.owners, owner) : ownersAfterAdd(read.owners, owner),
          expiresAt,
          ...(prev ? { op: 'remove' as const, prev } : {}),
          ...(credentialIds ? { credentialIds } : {}),
        },
      }
    }
    try {
      return (await Promise.all(synced.map(one))).filter((n) => n !== null)
    } catch (e) {
      console.error(`backup-owner next approvals for ${change.op} not built: ${e instanceof Error ? e.message : String(e)}`)
      return []
    }
  }

  /**
   * Spec 024: the change is on Base by the Worker's own read, so the approvals that came with it go on, each by the same steps
   * as one given now (`follow`, then `followSubmit`), and only when what is prepared now is what was signed. After the answer:
   * what does not end here is ended by the browser, which has its own copy, or is asked for again.
   */
  const goOn = (c: Context<AppEnv>, row: AccountRow, next: readonly SignedNext[]): void => {
    const one = async (n: SignedNext): Promise<void> => {
      const said = (what: string) => console.log(`[backup-owner] ${row.account_key}: the approval given for ${n.chainId} with the one on Base: ${what}`)
      try {
        const r = await follow(c, row, n.chainId)
        const f = (await r.json()) as { state?: string; code?: string; prepared?: { prepareId: string; safeTxHash: Hex } }
        if (f.state !== 'sign' || !f.prepared) return said(`not sent, ${word(f.state) ?? word(f.code) ?? r.status}`)
        if (!approvesHash(n.clientDataJSON, f.prepared.safeTxHash)) return said('not sent, that Safe has another transaction to approve now')
        const s = await followApproved(c, row, n.chainId, { ...n, prepareId: f.prepared.prepareId })
        const done = (await s.json()) as { state?: string; code?: string; unsure?: boolean }
        said(done.unsure ? 'sent, and the operator did not answer' : (word(done.state) ?? word(done.code) ?? String(s.status)))
      } catch (e) {
        said(`failed, ${(e instanceof Error && word(e.name)) || 'error'}`)
      }
    }
    goesOn(c, Promise.all(next.map(one)))
  }

  /** `work` goes on when the person leaves: a phone that locks while Base confirms cuts the request, and what follows with it. */
  const goesOn = <T>(c: Context<AppEnv>, work: Promise<T>): Promise<T> => {
    try {
      c.executionCtx.waitUntil(work.then(() => {}, () => {}))
    } catch {
      // No ExecutionContext in this runtime (e.g. tests): it runs detached.
    }
    return work
  }

  /**
   * The home's owner set now, which the other Safes follow: settled in D1 (a pending add or removal settled first) and the
   * Worker's own read agreeing. `backup`: the signer that D1 names as the last one added. `sends`: an approval goes out on it, so
   * the order of the providers decides; a prepare is checked again, and takes the confirmed set from any of them.
   */
  const homeSet = async (c: Context<AppEnv>, row: AccountRow, sends = false): Promise<{ owners: Address[]; backup: Address | null } | Response> => {
    const settled = await settleOwnerSet(c.env, chainFetch, row, c.var.now().toISOString())
    const unsettled = () => apiError(c, 503, 'Mamoru could not confirm the signers of your account just now. Nothing was prepared. Try again in a minute.', 'BACKUP_OWNERS_UNSETTLED')
    if (settled.state === 'unsettled') {
      console.error(`signer change for ${row.account_key} held: ${settled.why}`)
      return unsettled()
    }
    const owners = (settled.owners ?? ownersOf(row)).map((o) => getAddress(o) as Address)
    const chain = await readSafeOwners(chainFetch, fundingRpcUrls(c.env, row.chain_id), row.address as Address, sends ? undefined : owners)
    if (!chain || !sameOwners(chain, owners)) {
      console.error(`signer change for ${row.account_key} held: the home holds ${chain?.join(',') ?? 'no answer'}`)
      return unsettled()
    }
    return { owners, backup: settled.backup }
  }

  /**
   * otto/mamoru#508, #594: the one owner change that brings the Safe `f` to the home's set: the add of the signer that the home
   * took last, or the removal that the home made. Null: it holds that set. A response when it needs anything else: nothing is
   * prepared or sent there.
   */
  const followChange = async (c: Context<AppEnv>, row: AccountRow, f: Follower, home: { backup: Address | null }): Promise<{ op: 'add' | 'remove'; owner: Address } | null | Response> => {
    if (f.state.state === 'in-sync') return null
    if (f.state.state === 'behind') {
      if (home.backup && isAddressEqual(f.state.add, home.backup)) return { op: 'add', owner: f.state.add }
      console.error(`backup-owner follow for ${row.account_key} held: the home's first owner is not the signer it took last`)
      return apiError(c, 503, 'Mamoru could not confirm the signers of your account just now. Nothing was prepared. Try again in a minute.', 'BACKUP_OWNERS_UNSETTLED')
    }
    if (f.state.state === 'behind-remove') {
      const removal = await removalOf(c.env.DB, row.account_key)
      return removal?.state === 'done' && isAddressEqual(f.state.remove, removal.owner) ? { op: 'remove', owner: removal.owner } : followRefusal(c, f.chainId, { state: 'diverged' })
    }
    return followRefusal(c, f.chainId, f.state)
  }

  const followRefusal = (c: Context<AppEnv>, chainId: number, state: FollowerState): Response => {
    if (state.state === 'diverged') return apiError(c, 409, `Your Safe on ${NETWORK[chainId]} has other signers than your Safe on Base. Nothing was prepared. Contact support.`, 'BACKUP_FOLLOWER_DIVERGED')
    return apiError(c, 503, `Mamoru could not read your account on ${NETWORK[chainId]} just now. Nothing was changed. Try again in a minute.`, 'BACKUP_FOLLOWER_UNAVAILABLE')
  }

  const followChain = (v: unknown): number | null => (v === MONAD || v === ETHEREUM ? v : null)

  routes.post('/:accountKey/backup-owner/challenge', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const backup = backupAddress(body.address, row.address)
    const kind = KINDS.find((k) => k === body.kind)
    if (!backup || !kind) return apiError(c, 400, 'That address cannot be a backup of this account.', 'BAD_REQUEST')
    // otto/mamoru#496: the account's own passkey behind a proxy is the same method twice.
    const own = ownPasskeyProxy(row)
    if (!own || isAddressEqual(own, backup)) return apiError(c, 400, 'That address cannot be a backup of this account.', 'BAD_REQUEST')
    const now = c.var.now().getTime()
    const db = c.env.DB
    await db.prepare('DELETE FROM backup_owner_challenges WHERE account_key = ? AND expires_at < ?').bind(row.account_key, now - BACKUP_CHALLENGE_TTL_MS).run()
    const open = await db.prepare('SELECT COUNT(*) AS n FROM backup_owner_challenges WHERE account_key = ? AND used_at IS NULL AND expires_at >= ?').bind(row.account_key, now).first<{ n: number }>()
    if ((open?.n ?? 0) >= BACKUP_OPEN_CHALLENGES) return apiError(c, 429, 'Too many backups waiting to be signed. Wait a few minutes.', 'BACKUP_RATE_LIMITED')
    const nonce = randomNonce()
    const issuedAt = new Date(now).toISOString()
    const expiresAt = now + BACKUP_CHALLENGE_TTL_MS
    await db.prepare('INSERT INTO backup_owner_challenges (nonce, account_key, backup, kind, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').bind(nonce, row.account_key, backup, kind, issuedAt, expiresAt).run()
    return c.json({ nonce, issuedAt, expiresAt: new Date(expiresAt).toISOString(), backup, message: backupOwnerChallenge({ account: row.address, backup, nonce, issuedAt }) }, 200, { 'cache-control': 'no-store' })
  })

  routes.post('/:accountKey/backup-owner/prepare', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const nonce = typeof body.nonce === 'string' ? body.nonce : ''
    const proof = body.proof as BackupProof | undefined
    if (!nonce || !proof || typeof proof !== 'object') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const now = c.var.now().getTime()
    const db = c.env.DB
    // Spent before anything else is looked at: one answer per nonce, right or wrong. Bound to this account: another
    // account's nonce is not found (and stays unspent for its own account).
    const ch = await db
      .prepare('UPDATE backup_owner_challenges SET used_at = ? WHERE nonce = ? AND account_key = ? AND used_at IS NULL RETURNING *')
      .bind(now, nonce, row.account_key)
      .first<ChallengeRow>()
    if (!ch) return apiError(c, 404, 'That request is not known or was already used. Start again.', 'BACKUP_CHALLENGE_NOT_FOUND')
    if (ch.expires_at < now) return apiError(c, 410, 'That request expired. Start again.', 'BACKUP_CHALLENGE_EXPIRED')
    // otto/mamoru#512: a recovery file's challenge (issued for a guardian) never adds an owner.
    if (ch.kind !== 'wallet' && ch.kind !== 'passkey') return apiError(c, 400, 'A recovery file is set up as a guardian, not as an owner.', 'BACKUP_PROOF_REFUSED')
    const backup = getAddress(ch.backup)
    if (typeof proof.address !== 'string' || !isAddress(proof.address, { strict: false }) || !isAddressEqual(proof.address, backup) || proof.kind !== ch.kind) {
      return apiError(c, 400, 'The signature is not from the backup you named.', 'BACKUP_PROOF_REFUSED')
    }
    // otto/mamoru#496: the second passkey must be another key. The account's own passkey behind a proxy is the same method
    // twice, and the account would still have one way to sign. That its key is the one behind `backup` is checked by
    // verifyBackupProof (the proxy is recomputed from the key).
    const key = proof.kind === 'passkey' ? proofKey(proof.passkey) : null
    const own = proofKey({ x: row.passkey_x, y: row.passkey_y })
    if (proof.kind === 'passkey' && (!key || !own || (key.x === own.x && key.y === own.y))) {
      return apiError(c, 400, 'The second passkey must be another passkey than the one that signs in.', 'BACKUP_PROOF_REFUSED')
    }
    try {
      await verifyBackupProof(proof, { account: row.address, nonce: ch.nonce, issuedAt: ch.issued_at, now, maxAgeMs: BACKUP_CHALLENGE_TTL_MS })
    } catch (e) {
      const why = e instanceof BackupOwnerError ? e.message : 'The signature does not check out.'
      return apiError(c, 400, why, 'BACKUP_PROOF_REFUSED')
    }
    const at = new Date(now).toISOString()
    // otto/mamoru#498: the row names one backup; a proven backup whose add is not recorded yet is settled against the home
    // first, or this one would replace it and an add of it that did land could never be recorded.
    const settled = await settleOwnerSet(c.env, chainFetch, row, at)
    if (settled.state === 'unsettled') {
      console.error(`backup-owner prepare for ${row.account_key} held: ${settled.why}`)
      return apiError(c, 503, 'Mamoru could not confirm the owners of your account just now. Nothing was prepared. Try again in a minute.', 'BACKUP_OWNERS_UNSETTLED')
    }
    // otto/mamoru#508: never a new owner on Base while the Safe on Monad is behind it (the operator checks Ethereum itself).
    const synced = await followersInSync(c, row, settled.owners ?? ownersOf(row))
    if (synced instanceof Response) return synced
    const forwarded = JSON.stringify({
      backup,
      proof: { kind: proof.kind, address: backup, message: proof.message, signature: proof.signature, ...(key ? { passkey: { x: hex32(key.x), y: hex32(key.y) } } : {}) },
      nonce: ch.nonce,
      issuedAt: ch.issued_at,
    })
    const a = await approvalsOf(c, row, 'owner')
    const { r, by } = await operatorPrepare(c, a, row, forwarded)
    if (r instanceof Response) return r
    let next: NextApproval[] = []
    if (r.status === 200) {
      let parsed: unknown
      try {
        parsed = JSON.parse(r.text)
      } catch {
        parsed = null
      }
      const why = preparedMismatch(row, backup, parsed)
      if (why) {
        console.error(`backup-owner prepare refused for ${row.account_key}: ${why}`)
        return apiError(c, 502, 'Mamoru could not confirm what you are about to approve. Nothing was signed.', 'BUILD_MISMATCH')
      }
      const later = await nonceRefusal(c, { chainId: BASE, safe: row.address as Address }, nonceIn(parsed), `backup-owner prepare for ${row.account_key}`)
      if (later) return later
      // The operator built on the Safe as it read it then: it must be the set settled above, or an earlier backup landed
      // in between (#498 round 2) and naming this one would leave that one unrecorded. Asked again, it settles first.
      const base = settled.owners ?? ownersOf(row)
      const prepared = (parsed as { owners: string[] }).owners.map((o) => getAddress(o))
      if (!sameOwners(prepared, base)) {
        console.error(`backup-owner prepare for ${row.account_key} held: the operator read ${prepared.join(',')}, the settled set is ${base.join(',')}`)
        return apiError(c, 409, 'Your account changed just now. Nothing was prepared. Try again.', 'BACKUP_OWNERS_UNSETTLED')
      }
      // Named only once there is an add of it to sign (a refused prepare leaves the last proven backup in place), and only
      // over the backup that was settled (a concurrent prepare that named another one first wins; this one is refused).
      await keepNamedSigner(db, row.account_key)
      const named = await db
        .prepare(
          `INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(account_key) DO UPDATE SET backup = excluded.backup, backup_kind = excluded.backup_kind, verified_at = excluded.verified_at, updated_at = excluded.updated_at
           WHERE account_owner_sets.backup = ?
           RETURNING backup`,
        )
        .bind(row.account_key, backup, ch.kind, at, at, settled.backup ?? '')
        .first<{ backup: string }>()
      if (!named) {
        console.error(`backup-owner prepare for ${row.account_key} held: another backup was named meanwhile`)
        return apiError(c, 409, 'Your account changed just now. Nothing was prepared. Try again.', 'BACKUP_OWNERS_UNSETTLED')
      }
      await recordProvenSigner(db, row.account_key, backup, ch.kind, at)
      next = await nextApprovals(c, row, { op: 'add', owner: backup }, synced, (parsed as { expiresAt?: unknown }).expiresAt)
    }
    return pass(withNext(await answerWithCredentials(c, a, by, r), next))
  })

  routes.post('/:accountKey/backup-owner', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const next = signedNext(body.next)
    if (!next) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    return goesOn(c, addOnHome(c, row, body, next))
  })

  /** The approved add on Base, recorded once the Worker reads it there, and then the approvals that came with it (`next`). */
  const addOnHome = async (c: Context<AppEnv>, row: AccountRow, body: Record<string, unknown>, next: readonly SignedNext[]): Promise<Response> => {
    // otto/mamoru#539: the operator sends only the add of the backup named here (the last prepare this Worker named). A
    // prepare it refused to name stays held at the operator; its add is not sent. The caller's own field is never trusted.
    const named = await ownerSetRow(c.env.DB, row)
    if (!named) return apiError(c, 409, 'This backup is not the one your account is adding now. Nothing was sent. Start again.', 'BACKUP_NOT_NAMED')
    // otto/mamoru#508: asked again right before the send (Monad may have become unreadable, or behind, since the prepare).
    const behind = await followersBlock(c, row, named.recorded ?? ownersOf(row))
    if (behind) return behind
    // otto/mamoru#540: the operator's submit can outlast OPERATOR_TIMEOUT_MS (the relayer's receipt wait, then the
    // confirmation depth), and the add it sent may land. No answer is not "nothing was sent": it reads as pending, like
    // the operator's own BACKUP_PENDING. The operator keeps the add in flight and holds owner changes until the chain
    // settles it (docs/backup-owner-in-flight.md); the home is read here once in case it already landed, and otherwise the
    // next prepare or sibling build check records it (settleOwnerSet).
    const lost = async () => {
      console.error(`[backup-owner] ${row.account_key}: submit of ${named.backup} got no answer from the operator; reported pending`)
      try {
        const s = await settleOwnerSet(c.env, chainFetch, row, c.var.now().toISOString())
        if (s.state === 'unsettled') console.error(`backup-owner owner set not recorded for ${row.account_key}: ${s.why}`)
      } catch (e) {
        console.error(`backup-owner owner set not recorded for ${row.account_key}: ${e instanceof Error ? e.message : String(e)}`)
      }
      return unheard(c, 'Mamoru did not hear back in time. Adding your backup may have been sent and is not confirmed yet. Nothing else changes on your account until it is; check again in a few minutes.')
    }
    const approver = approverNamed(c, await approvalsOf(c, row, 'owner'), body.credentialId)
    if (approver instanceof Response) return approver
    const r = await operatorPost(c, row, 'backup-owner', JSON.stringify({ ...body, next: undefined, namedRemove: undefined, namedBackup: named.backup }), lost, approver)
    if (r instanceof Response) return r
    // Spec 024: the approvals for the other networks go on only once the Worker itself read the change on Base and recorded it.
    let onBase = false
    if (r.status === 200) {
      try {
        const done = JSON.parse(r.text) as { state?: unknown; safe?: unknown; backup?: unknown; owners?: unknown; txHash?: unknown }
        const owners = Array.isArray(done.owners) && done.owners.every((o) => typeof o === 'string' && isAddress(o, { strict: false })) ? (done.owners as string[]).map((o) => getAddress(o)) : null
        if (done.state === 'done' && typeof done.safe === 'string' && isAddressEqual(done.safe as Address, row.address) && typeof done.backup === 'string' && isAddress(done.backup, { strict: false })) {
          // otto/mamoru#498 (P1-4): the backup whose proof checked (the row the prepare wrote), added to the last recorded
          // set (else the Safe as created): the only set the passkey's add can give. Never the operator's list as it came.
          const set = await ownerSetRow(c.env.DB, row)
          if (!set || !isAddressEqual(set.backup, done.backup as Address)) {
            console.error(`[alert] backup-owner ${row.account_key}: the operator confirmed backup ${done.backup}, the proven one is ${set?.backup ?? 'none'}`)
            return apiError(c, 502, 'Mamoru could not confirm the owners of your account after this change. Contact support before you change anything else.', 'BACKUP_OWNERS_MISMATCH')
          }
          const chain = await readSafeOwners(chainFetch, fundingRpcUrls(c.env, row.chain_id), row.address as Address)
          const verdict = confirmedOwnerSet(owners, set.signed, chain)
          if ('refuse' in verdict) {
            console.error(`[alert] backup-owner ${row.account_key}: owner set not recorded: ${verdict.refuse}`)
            return apiError(c, 502, 'Mamoru could not confirm the owners of your account after this change. Contact support before you change anything else.', 'BACKUP_OWNERS_MISMATCH')
          }
          if ('skip' in verdict) {
            console.error(`backup-owner owner set not recorded for ${row.account_key}: ${verdict.skip}`)
          } else {
            const at = c.var.now().toISOString()
            await c.env.DB.prepare('UPDATE account_owner_sets SET owners_json = ?, home_tx = COALESCE(?, home_tx), updated_at = ? WHERE account_key = ? AND backup = ?')
              .bind(JSON.stringify(verdict.record), typeof done.txHash === 'string' ? done.txHash : null, at, row.account_key, set.backup)
              .run()
            onBase = true
          }
        }
      } catch (e) {
        // A record, not a gate: the add is on chain either way, and the chain is what every reader trusts.
        console.error(`backup-owner owner set not recorded for ${row.account_key}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (!onBase || !next.length) return pass(withNext(r))
    goOn(c, row, next)
    return pass(withNext(r, next.map((n) => n.chainId)))
  }

  /**
   * otto/mamoru#675: where the last signer change of the account stands, for the steps the app shows of it: the other
   * networks it has a Safe on, and which still need that change (`adds`, `removes`: of whom). `pending`: one was sent there, or
   * the head shows its nonce spent, and only a final read says that it ran, as for `follow`. A hold that is `prepared` again (after
   * a refusal, or no answer) can still have its first approval land. Read from the chains; it prepares nothing and takes no hold.
   */
  routes.get('/:accountKey/backup-owner/networks', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const db = c.env.DB
    const [home, others, set, holds] = await Promise.all([
      confirmedOwners(db, row).then((owners) => readSafeOwners(chainFetch, fundingRpcUrls(c.env, row.chain_id), row.address as Address, owners)),
      followers(c, row, []),
      db.prepare('SELECT backup, backup_kind FROM account_owner_sets WHERE account_key = ?').bind(row.account_key).first<{ backup: string | null; backup_kind: string }>(),
      db.prepare("SELECT * FROM backup_follow_holds WHERE account_key = ? AND state != 'released'").bind(row.account_key).all<FollowHold>(),
    ])
    if (!home) return apiError(c, 503, 'Mamoru could not read your account just now. Try again in a minute.', 'BACKUP_OWNERS_UNSETTLED')
    const onBase = (o: string) => home.some((h) => isAddressEqual(h, o as Address))
    const networks = await Promise.all(
      others.map(async ({ chainId, row: there, read }) => {
        const s = followerOfRead(read, home)
        if (s.state === 'not-deployed') return []
        const hold = read.kind === 'safe' ? (holds.results ?? []).find((h) => h.chain_id === chainId) : undefined
        const spent = !!hold && read.kind === 'safe' && read.nonce > BigInt(hold.safe_nonce)
        if (hold && (spent ? !(await ranFinally(c, row, there, hold)) : hold.state === 'sent')) {
          const who = getAddress(hold.backup)
          return [{ chainId, state: 'pending' as const, ...(onBase(who) ? { adds: who } : { removes: who }) }]
        }
        return [{ chainId, state: s.state, ...(s.state === 'behind' ? { adds: s.add } : s.state === 'behind-remove' ? { removes: s.remove } : {}) }]
      }),
    )
    const signer = set?.backup ? { address: getAddress(set.backup), kind: set.backup_kind === 'passkey' ? ('passkey' as const) : ('wallet' as const), onBase: onBase(set.backup) } : null
    return c.json({ signer, owners: home, networks: networks.flat() }, 200, { 'cache-control': 'no-store' })
  })

  const addresses = (v: unknown): Address[] => (Array.isArray(v) && v.every((o) => typeof o === 'string' && isAddress(o, { strict: false })) ? (v as string[]).map((o) => getAddress(o)) : [])

  /** What names a prepare of an operator: a short string. */
  const isPrepareId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64

  /**
   * otto/mamoru#508, #594: the last signer change of the home on one of the account's other Safes, the add or the removal.
   * Answers `none` only when there is no Safe there (its setup adds the owners itself), `in-sync` with the owners it holds,
   * `pending` (one was sent there, and no final read shows that it ran), or `sign` with the prepared change, checked here:
   * exactly `addOwnerWithThreshold(owner, 1)` or `removeOwner(prev, owner, 1)` on that Safe on that chain, at the nonce and
   * from the owners the Worker read there itself, ending with the home's set in order.
   */
  routes.post('/:accountKey/backup-owner/follow', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const chainId = followChain(body.chainId)
    return chainId ? follow(c, row, chainId) : apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
  })

  const follow = async (c: Context<AppEnv>, row: AccountRow, chainId: number): Promise<Response> => {
    const home = await homeSet(c, row)
    if (home instanceof Response) return home
    const answer = (state: 'none' | 'pending') => c.json({ state, chainId }, 200, { 'cache-control': 'no-store' })
    const f = await followerOn(c, row, chainId, home.owners)
    if (!f || f.state.state === 'not-deployed') return answer('none')
    if (f.read.kind !== 'safe') return followRefusal(c, chainId, f.state)
    const { nonce, owners } = f.read
    // The hold before anything else: a change that was sent there is under way until a final read shows that it ran, whatever
    // the head shows of it.
    let hold = await holdOf(c, row, chainId)
    if (hold && hold.state !== 'released' && nonce > BigInt(hold.safe_nonce) && (await ranFinally(c, row, f.row, hold))) {
      await releaseHold(c, row, hold)
      hold = null
    }
    const active = hold && hold.state !== 'released' ? hold : null
    const change = await followChange(c, row, f, home)
    if (change instanceof Response) return change
    if (!change) return active ? answer('pending') : c.json({ state: 'in-sync', chainId, owners }, 200, { 'cache-control': 'no-store' })
    // Under a hold only the same change again: the same nonce and the same owner, so the same transaction.
    const same = !!active && BigInt(active.safe_nonce) === nonce && isAddressEqual(active.backup as Address, change.owner)
    if (active && !same) return answer('pending')
    // otto/mamoru#675: one that was sent, and that its Safe has not run in FOLLOW_AGAIN_MS: it may never have reached the
    // operator, and nothing else would ever end that hold. Of the two approvals only one can run, and the operator refuses
    // while it has the first one in flight.
    const again = active?.state === 'sent'
    if (again && c.var.now().getTime() - Date.parse(active.updated_at) < FOLLOW_AGAIN_MS) return answer('pending')
    const every = await approvalsOf(c, f.row, 'owner')
    const a = change.op === 'remove' ? withoutOwner(every, owners, change.owner) : every
    // Its removal on Base was another passkey's: here only the one that goes may approve, or owns this Safe.
    if (change.op === 'remove' && a?.passkeys.length === 0) return apiError(c, 409, `None of your other passkeys can approve on ${NETWORK[chainId]} yet, so this signer stays there. Nothing was sent.`, 'SIGNER_NOT_OWNER')
    const last = change.op === 'remove' && (await removalThere(c, row, { chainId, safe: f.row.address as Address }, change.owner, nonce))
    if (last) return last
    const forwarded = JSON.stringify({ ...(change.op === 'add' ? { backup: change.owner } : { remove: change.owner }), intendedOwners: home.owners, ...(chainId === ETHEREUM ? { chainId } : {}) })
    const { r, by } = await operatorPrepare(c, a, f.row, forwarded, owners)
    if (r instanceof Response) return r
    if (again && r.status >= 400 && IN_FLIGHT.has(operatorCode(r.text) ?? '')) return answer('pending')
    if (r.status !== 200) return pass(r)
    let parsed: unknown
    try {
      parsed = JSON.parse(r.text)
    } catch {
      parsed = null
    }
    const p = parsed as { owners?: unknown; expectedOwners?: unknown; prepareId?: unknown; tx?: { nonce?: unknown } } | null
    const why =
      (change.op === 'add' ? preparedMismatch : preparedRemoveMismatch)({ address: f.row.address, chain_id: chainId }, change.owner, parsed) ??
      (sameOwners(addresses(p?.expectedOwners), home.owners) ? null : 'not the home set') ??
      // The operator's starting owners must be the ones the Worker read on that chain itself.
      (sameOwners(addresses(p?.owners), owners) ? null : `the operator started from ${String(p?.owners)}, the chain holds ${owners.join(',')}`) ??
      (isPrepareId(p?.prepareId) ? null : 'no prepare id')
    const what = `backup-owner follow on ${chainId} for ${row.account_key}`
    if (why) {
      console.error(`${what} refused: ${why}`)
      return apiError(c, 502, 'Mamoru could not confirm what you are about to approve. Nothing was changed.', 'BUILD_MISMATCH')
    }
    // And the nonce: the one the hold is for, and, as that read is of one provider where only one is configured, what two of them say.
    if (nonceIn(parsed) !== nonce.toString()) return anotherNonce(c, what, nonceIn(parsed), nonce)
    const later = await nonceRefusal(c, { chainId, safe: f.row.address as Address }, nonceIn(parsed), what)
    if (later) return later
    // The hold: taken (or, for the same change, kept with the new prepare id). Over one that was sent only as it was read
    // above: sent again meanwhile, it stays.
    const at = c.var.now().toISOString()
    const took = await c.env.DB.prepare(
      `INSERT INTO backup_follow_holds (account_key, chain_id, safe_nonce, backup, prepare_id, state, updated_at) VALUES (?, ?, ?, ?, ?, 'prepared', ?)
       ON CONFLICT(account_key, chain_id) DO UPDATE SET safe_nonce = excluded.safe_nonce, backup = excluded.backup, prepare_id = excluded.prepare_id, state = 'prepared', updated_at = excluded.updated_at
       WHERE backup_follow_holds.state = 'released'
         OR ((backup_follow_holds.state = 'prepared' OR (backup_follow_holds.state = 'sent' AND backup_follow_holds.updated_at = ?)) AND backup_follow_holds.safe_nonce = excluded.safe_nonce AND lower(backup_follow_holds.backup) = lower(excluded.backup))
       RETURNING prepare_id`,
    )
      .bind(row.account_key, chainId, nonce.toString(), change.owner, p!.prepareId as string, at, again ? active.updated_at : '')
      .first<{ prepare_id: string }>()
    if (!took) return answer('pending')
    return c.json({ state: 'sign', chainId, network: NETWORK[chainId], prepared: await withCredentials(c, a, by, parsed) }, 200, { 'cache-control': 'no-store' })
  }

  /**
   * otto/mamoru#508, #594: the passkey's approval of a follower change, sent by the operator of that chain, for the signer that
   * the home took or removed. Answers `done` only once the Worker's own read shows that Safe's nonce past the hold and the
   * home's set there; otherwise `pending` (never the operator's word alone).
   */
  routes.post('/:accountKey/backup-owner/follow/submit', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const chainId = followChain(body.chainId)
    return chainId ? followApproved(c, row, chainId, body) : apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
  })

  /**
   * Spec 024 AR-14: two prepares of the same change that cross on their way (the panel and the Worker, or two panels) can leave
   * here the id of one that the operator no longer has. It then says so before it sends anything, and what was signed is the
   * transaction, not that id: the same one is prepared again and sent, once, with the approval that was given.
   */
  const followApproved = async (c: Context<AppEnv>, row: AccountRow, chainId: number, body: Record<string, unknown>): Promise<Response> => {
    const first = await followSubmit(c, row, chainId, body)
    if (first.status !== 404 || ((await first.clone().json().catch(() => null)) as { code?: unknown } | null)?.code !== 'PREPARE_NOT_FOUND') return first
    const again = (await (await follow(c, row, chainId)).json().catch(() => null)) as { state?: string; code?: string; prepared?: { prepareId: string; safeTxHash: Hex } } | null
    // The operator does not have it because it took it and sent it: that is waited for, not refused, and nothing is sent again.
    // Only its own word that it has this one says that it was taken.
    const there = again?.state === 'in-sync' || again?.code === 'BACKUP_PENDING'
    if (there || again?.state === 'pending' || IN_FLIGHT.has(again?.code ?? '')) return c.json({ state: 'pending', chainId, ...(there ? {} : { unsure: true }) }, 200, { 'cache-control': 'no-store' })
    const p = again?.prepared
    return p && approvesHash(body.clientDataJSON, p.safeTxHash) ? followSubmit(c, row, chainId, { ...body, prepareId: p.prepareId }) : first
  }

  const followSubmit = async (c: Context<AppEnv>, row: AccountRow, chainId: number, body: Record<string, unknown>): Promise<Response> => {
    // The approval is for the hold the Worker took at its prepare, and that Safe is still at that nonce, one change behind.
    const hold = await holdOf(c, row, chainId)
    if (!hold || hold.state !== 'prepared' || !isPrepareId(body.prepareId)) return unknownApproval(c)
    // The home must still hold that set now: a signer removed on Base since the prepare is not added anywhere else.
    const home = await homeSet(c, row, true)
    if (home instanceof Response) return home
    const f = await followerOn(c, row, chainId, home.owners)
    if (!f || f.state.state === 'not-deployed') return apiError(c, 409, 'There is nothing to change on that network. Nothing was sent.', 'BACKUP_NOT_NAMED')
    const change = await followChange(c, row, f, home)
    if (change instanceof Response) return change
    if (f.read.kind !== 'safe') return followRefusal(c, chainId, f.state)
    const { nonce, owners } = f.read
    if (!change || nonce !== BigInt(hold.safe_nonce)) return apiError(c, 409, 'Your Safe on that network changed. Nothing was sent. Start again.', 'BACKUP_NOT_NAMED')
    if (!isAddressEqual(hold.backup as Address, change.owner)) return unknownApproval(c)
    // otto/mamoru#675: what the passkey signed is what tells which change it approves, never the id it comes with. The same one
    // prepared twice (a panel opened again) is one transaction with two prepare ids, of which the hold has the last: an
    // approval of the first is good for it. An approval of any other transaction does not reach the operator, which would
    // spend its prepare on it.
    const prev = prevOwnerOf(owners, change.owner)
    const tx = change.op === 'add' ? addOwnerTx(f.row.address, change.owner, nonce) : prev && removeOwnerTx(f.row.address, prev, change.owner, nonce)
    const { authenticatorData, clientDataJSON, signature } = body
    if (!tx || !approvesHash(clientDataJSON, safeTxHashOf(f.row.address, chainId, tx))) return unknownApproval(c)
    const all = await approvalsOf(c, f.row, 'owner')
    const approver = change.op === 'add' ? approverNamed(c, all, body.credentialId) : approverOfRemoval(c, all, owners, change.owner, body.credentialId)
    if (approver instanceof Response) return approver
    const last = change.op === 'remove' && (await removalThere(c, row, { chainId, safe: f.row.address as Address }, change.owner, nonce))
    if (last) return last
    const forwarded = { authenticatorData, clientDataJSON, signature, ...(change.op === 'add' ? { namedBackup: change.owner } : { namedRemove: change.owner }), ...(chainId === ETHEREUM ? { chainId } : {}) }
    return sendFollow(c, row, chainId, hold, f.row, forwarded, home.owners, change.owner, approver)
  }

  const unknownApproval = (c: Context<AppEnv>): Response => apiError(c, 409, 'That approval is not known. Nothing was sent. Start again.', 'BACKUP_NOT_NAMED')

  /**
   * otto/mamoru#508, #594: sends a follower's approved owner change (the hold taken at its prepare) through that chain's
   * operator. Done only by the Worker's own final read: that Safe's nonce past the hold, and the home's set there, in order.
   * `unsure` with `pending`: the operator did not say that it has it.
   */
  const sendFollow = async (c: Context<AppEnv>, row: AccountRow, chainId: number, hold: FollowHold, target: AccountRow, forwarded: Record<string, unknown>, want: readonly Address[], owner: Address, approver: ApproverKey | undefined): Promise<Response> => {
    // From here on it may land: the hold stays until the nonce moves, whatever the operator answers. Taken atomically: of
    // two submits of one approval, only one goes on. The prepare sent is the one the hold has at that moment (the operator
    // keeps the last one only): with the same nonce and the same owner it is the transaction that was approved.
    const took = await c.env.DB.prepare("UPDATE backup_follow_holds SET state = 'sent', updated_at = ? WHERE account_key = ? AND chain_id = ? AND safe_nonce = ? AND lower(backup) = lower(?) AND state = 'prepared' RETURNING prepare_id")
      .bind(c.var.now().toISOString(), row.account_key, chainId, hold.safe_nonce, hold.backup)
      .first<{ prepare_id: string }>()
    if (!took) return unknownApproval(c)
    const pending = (unsure = false) => c.json({ state: 'pending', chainId, ...(unsure ? { unsure } : {}) }, 200, { 'cache-control': 'no-store' })
    // Nothing of this request was sent: the same change may be prepared again (same nonce, same transaction); the hold stays.
    const notSent = async (r: Response): Promise<Response> => {
      await c.env.DB.prepare("UPDATE backup_follow_holds SET state = 'prepared', updated_at = ? WHERE account_key = ? AND chain_id = ? AND safe_nonce = ? AND prepare_id = ? AND state = 'sent'").bind(c.var.now().toISOString(), row.account_key, chainId, hold.safe_nonce, took.prepare_id).run()
      return r
    }
    let unanswered = false
    const lost = async () => {
      unanswered = true
      console.error(`[backup-owner] ${row.account_key}: follow submit on ${chainId} got no answer from the operator; reported pending`)
      return pending(true)
    }
    const r = await operatorPost(c, target, 'backup-owner', JSON.stringify({ ...forwarded, prepareId: took.prepare_id }), lost, approver)
    if (r instanceof Response) return unanswered ? r : notSent(r)
    const code = operatorCode(r.text)
    // It has one of this account in flight there, which can be this same change from before.
    if (r.status >= 400 && code === 'BACKUP_PENDING') return pending()
    if ((r.status >= 400 && r.status < 500) || (r.status >= 500 && NOT_SENT.has(code ?? ''))) return notSent(pass(r))
    if (r.status !== 200) return pending(true)
    const after = await readFollower(c, row, chainId, target.address as Address, true)
    if (after.kind !== 'safe' || after.nonce <= BigInt(hold.safe_nonce)) return pending()
    await releaseHold(c, row, hold)
    if (!sameOwners(after.owners, want)) {
      console.error(`[alert] backup-owner ${row.account_key}: the Safe on ${chainId} moved past the change without the home's set: ${after.owners.join(',')}`)
      return apiError(c, 502, 'Mamoru could not confirm the signers of your account after this change. Contact support before you change anything else.', 'BACKUP_OWNERS_MISMATCH')
    }
    return c.json({ state: 'done', chainId, safe: target.address, backup: owner, owners: after.owners }, 200, { 'cache-control': 'no-store' })
  }

  // ---- otto/mamoru#594: removing a signer ------------------------------------------------------------------------------

  /** A signed GET of `/api/accounts/<key>/<what>` at the operator of the row's chain. */
  const operatorGet = async (c: Context<AppEnv>, row: AccountRow, what: string): Promise<{ status: number; text: string; type: string } | Response> => {
    const env = c.env
    const operatorUrl = operatorUrlFor(env, row.chain_id)
    if (!env.OPERATOR_SECRET || !operatorUrl) return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    const path = `/api/accounts/${row.account_key}/${what}`
    const header = base64url(JSON.stringify(accountContext(row)))
    const ts = Math.floor(Date.now() / 1000).toString()
    const sig = await operatorSignature(env.OPERATOR_SECRET, 'GET', path, header, '', ts)
    try {
      const res = await operatorFetch(operatorUrl + path, { method: 'GET', headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, accept: 'application/json' }, signal: AbortSignal.timeout(OPERATOR_TIMEOUT_MS) })
      return { status: res.status, text: await res.text(), type: res.headers.get('content-type') ?? 'application/json' }
    } catch (e) {
      console.error('operator unreachable', e instanceof Error ? e.message : String(e))
      return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    }
  }

  /** The account has, or may have, a Safe on another network: a Monad row of its own, or a Safe at its address on Ethereum. */
  const hasOtherSafes = async (c: Context<AppEnv>, row: AccountRow, owners: readonly Address[]): Promise<boolean> => {
    const remote = await c.env.DB.prepare('SELECT 1 AS k FROM accounts WHERE account_key = ? AND user_id = ?').bind(remoteAccountKey(row.account_key, MONAD), row.user_id).first<{ k: number }>()
    if (remote) return true
    return (await followers(c, row, owners)).some((f) => f.read.kind !== 'none')
  }

  /**
   * otto/mamoru#594: the passkey removes a signer from the Base home. Refused, with the reason, when the account rule would
   * not hold after it (removalVerdict over the operator's chain read), for the passkey that signs, while another owner
   * change is on its way anywhere, and for an owner the account was created with while it has Safes on other networks
   * (those are checked against the set they were created with). The operator builds `removeOwner(prev, owner, 1)` and
   * checks the Safe's own rule again; its answer is rebuilt here; the owner is named (account_owner_removals) only then.
   */
  routes.post('/:accountKey/signers/remove/prepare', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    if (typeof body.owner !== 'string' || !isAddress(body.owner, { strict: false })) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const owner = getAddress(body.owner) as Address
    const shared = address('SafeWebAuthnSharedSigner', baseRegistry)
    const every = await approvalsOf(c, row, 'owner')
    if (!every && isAddressEqual(owner, shared)) return removesItself(c)
    const settled = await homeSet(c, row)
    if (settled instanceof Response) return settled
    const base = settled.owners
    // otto/mamoru#613: what cannot go is the passkey that approves it, whichever that is; and, for now, the one the account
    // was created with (removalVerdict says why).
    const signer = hintedOwner(every, base) ?? shared
    const a = withoutOwner(every, base, owner)
    if (isAddressEqual(owner, signer) || a?.passkeys.length === 0) return removesItself(c)
    const synced = await followersInSync(c, row, base)
    if (synced instanceof Response) return synced
    const st = await operatorGet(c, row, 'guardian')
    if (st instanceof Response) return st
    const status = await statusForRules(c.env, row, st, (await approvingPasskeys(c, row))?.counted)
    if (!status || status.state !== 'deployed' || !sameOwners(status.owners.map((o) => getAddress(o)), base)) return apiError(c, 503, 'Mamoru could not read your account just now. Nothing was prepared. Try again in a minute.', 'BACKUP_OWNERS_UNSETTLED')
    const others = await hasOtherSafes(c, row, base)
    const verdict = removalVerdict(status, signer, { kind: 'owner', address: owner }, others)
    if (!verdict.ok) return apiError(c, 409, verdict.message, verdict.code)
    if (others && ownersOf(row).some((o) => isAddressEqual(o, owner))) return apiError(c, 409, 'This signer was set up with your account, which has Safes on other networks. It cannot be removed here yet.', 'SIGNER_OTHER_NETWORKS')
    // otto/mamoru#671: each other Safe says now, before anything is signed, whether this signer can go from it too. Once Base let it go, one
    // that says no would stay behind, and nothing would go on or off at home any more. One that is not read is asked again after Base.
    const goes = new Map(await Promise.all(synced.map(async ({ chainId, row: at, read }) => [chainId, read.kind === 'safe' ? await goesThere(c, row, { chainId, safe: getAddress(at.address) as Address }, owner, read.nonce) : null] as const)))
    const last = [...goes].find(([, can]) => can === false)?.[0]
    if (last) return apiError(c, 409, lastMethodThere(last as ChainThere), 'SIGNER_LAST_METHOD')
    const { r, by } = await operatorPrepare(c, a, row, JSON.stringify({ remove: owner }), base)
    if (r instanceof Response) return r
    if (r.status !== 200) return pass(withNext(r))
    let parsed: unknown
    try {
      parsed = JSON.parse(r.text)
    } catch {
      parsed = null
    }
    const why = preparedRemoveMismatch(row, owner, parsed) ?? (sameOwners(((parsed as { owners: string[] }).owners ?? []).map((o) => getAddress(o)), base) ? null : 'not the settled set')
    if (why) {
      console.error(`signer removal prepare refused for ${row.account_key}: ${why}`)
      return apiError(c, 502, 'Mamoru could not confirm what you are about to approve. Nothing was signed.', 'BUILD_MISMATCH')
    }
    const later = await nonceRefusal(c, { chainId: BASE, safe: row.address as Address }, nonceIn(parsed), `signer removal prepare for ${row.account_key}`)
    if (later) return later
    const at = c.var.now().toISOString()
    const kept = await keptForRemoval(c.env.DB, row, owner)
    const name = c.env.DB.prepare(
      `INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, ?, 'named', ?, ?)
       ON CONFLICT(account_key) DO UPDATE SET owner = excluded.owner, owners_before = excluded.owners_before, state = 'named', home_tx = NULL, named_at = excluded.named_at, updated_at = excluded.updated_at`,
    ).bind(row.account_key, owner, JSON.stringify(base), at, at)
    await (kept.length ? c.env.DB.batch([name, ...kept]) : name.run())
    const next = await nextApprovals(c, row, { op: 'remove', owner }, synced, (parsed as { expiresAt?: unknown }).expiresAt, goes)
    return pass(withNext(await answerWithCredentials(c, a, by, r), next))
  })

  /** otto/mamoru#594: the passkey's approval of the named removal; recorded once the Worker's own read of the home shows it. */
  routes.post('/:accountKey/signers/remove', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    const next = signedNext(body.next)
    if (!next) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    return goesOn(c, removeOnHome(c, row, body, next))
  })

  /** The approved removal on Base, recorded once the Worker reads it there, and then the approvals that came with it (`next`). */
  const removeOnHome = async (c: Context<AppEnv>, row: AccountRow, body: Record<string, unknown>, next: readonly SignedNext[]): Promise<Response> => {
    const named = await removalOf(c.env.DB, row.account_key)
    if (!named || named.state !== 'named') return apiError(c, 409, 'This removal is not the one your account is making now. Nothing was sent. Start again.', 'BACKUP_NOT_NAMED')
    const behind = await followersBlock(c, row, named.before)
    if (behind) return behind
    const lost = async () => {
      console.error(`[signer-remove] ${row.account_key}: submit got no answer from the operator; reported pending`)
      await settleRemoval(c.env, chainFetch, row, c.var.now().toISOString()).catch(() => undefined)
      return unheard(c, 'Mamoru did not hear back in time. Removing your signer may have been sent and is not confirmed yet. Nothing else changes on your account until it is; check again in a few minutes.')
    }
    const { prepareId, authenticatorData, clientDataJSON, signature } = body
    const approvals = await approvalsOf(c, row, 'owner')
    const approver = approverOfRemoval(c, approvals, named.before, named.owner, body.credentialId)
    if (approver instanceof Response) return approver
    const r = await operatorPost(c, row, 'backup-owner', JSON.stringify({ prepareId, authenticatorData, clientDataJSON, signature, namedRemove: named.owner }), lost, approver)
    if (r instanceof Response) return r
    let onBase = false
    if (r.status === 200) {
      const home = await homeNow(c.env, chainFetch, row).catch((e) => {
        console.error('home owners not read', e instanceof Error ? e.message : String(e))
        return null
      })
      if (home && sameOwners(home.owners, named.after)) {
        let txHash: string | null = null
        try {
          const d = JSON.parse(r.text) as { txHash?: unknown }
          txHash = typeof d.txHash === 'string' ? d.txHash : null
        } catch {
          txHash = null
        }
        try {
          const { epoch } = await recordRemoval(c.env.DB, row, named.owner, { owners: named.after, block: home.block }, c.var.now().toISOString(), txHash)
          onBase = true
          // otto/mamoru#613 (spec 018 RC-09): every other device signs in again; the one whose approval the operator just
          // checked goes on, at the epoch this removal raised and no later one. When another request saw the owner gone and
          // ended the sessions first, only while the passkey that approved is still an owner by what that request left.
          if (epoch !== null) c.var.auth.keep(row.user_id, epoch)
          else if (approvals) {
            const left = await heldOf(c.env.DB, row.account_key)
            const by = ownerThatSigned(approvals, named.before, body.credentialId)
            if (left && by && keeps(left, by)) c.var.auth.keep(row.user_id, left.epoch)
          }
        } catch (e) {
          // It ran on chain: a record that failed is no answer to the owner. Still named, so the next reader settles it.
          console.error(`signer removal of ${row.account_key} not recorded yet: ${e instanceof Error ? e.message : String(e)}`)
        }
      } else console.error(`signer removal of ${row.account_key} not recorded yet: the home holds ${home?.owners.join(',') ?? 'no answer'}`)
    }
    if (!onBase || !next.length) return pass(withNext(r))
    goOn(c, row, next)
    return pass(withNext(r, next.map((n) => n.chainId)))
  }

  /**
   * otto/mamoru#671: whether `owner` can go from the account's Safe on `chainId` too: not while that Safe would be left with one way in, and
   * what the home does not hold any more is none, the team's Safe too (`waysInThere`, as for a recovery method). `nonce`: the one its
   * removal spends, which two providers have to say as well (otto/mamoru#670). `letGo`: the home removed it already. Null: not read.
   */
  const goesThere = async (c: Context<AppEnv>, row: AccountRow, at: { chainId: number; safe: Address }, owner: Address, nonce: bigint, letGo = false): Promise<boolean | null> => {
    let why = 'the ways in there could not be read'
    try {
      const read = isChainThere(at.chainId) ? await waysInThere(c, row, { chainId: at.chainId, safe: at.safe }, { letGo }) : null
      const opens = read && read.there.nonce === nonce ? opensWithout(read.status, owner) : null
      if (opens !== null) return opens
      if (read) why = read.there.nonce === nonce ? 'what is left there could not be told' : `it spends nonce ${nonce}, the Safe is at ${read.there.nonce}`
    } catch (e) {
      why = e instanceof Error ? e.message : String(e)
    }
    console.error(`signer removal on ${at.chainId} for ${row.account_key} held: ${why}`)
    return null
  }

  /** The same for a signer that the home let go already, as the answer to its owner. Null: it can go. */
  const removalThere = async (c: Context<AppEnv>, row: AccountRow, at: { chainId: number; safe: Address }, owner: Address, nonce: bigint): Promise<Response | null> => {
    const goes = await goesThere(c, row, at, owner, nonce, true)
    if (goes) return null
    if (goes === null) return apiError(c, 503, NOTHING_CHANGED, 'SIGNER_NOT_READ')
    // The home asked this Safe before it let the signer go: it was not read then, or it changed since.
    console.error(`[alert] signer removal on ${at.chainId} for ${row.account_key} refused: the last way in there, and not on Base`)
    return apiError(c, 409, heldThere(at.chainId as ChainThere), 'SIGNER_LAST_METHOD')
  }

  return routes
}
