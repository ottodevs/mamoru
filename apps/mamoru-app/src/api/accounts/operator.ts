import { Hono, type Context } from 'hono'
import { readApproval, type AccountContext, type Address, type MigrateV4Input, type MonadSellInput, type RemoteSpec, type ReturnHomeInput, type StopInput } from '@mamoru/domain'
import { buildMigrateV4 } from '@mamoru/account/one-auth'
import { ownerAddsFor } from '@mamoru/account/backup-owner'
import { GuardianError, guardianFollow, guardiansHeld, sameFollow, type GuardianFollow, type SafeKnown } from '@mamoru/account/guardian'
import { buildMonadSell, buildReturnHome, monadSellDeadlineMismatch, monadSellLines, monadSellPrice, RETURN_HOME_WMON_DUST, returnHomeLines, summaryMismatch } from '@mamoru/account/return-home'
import { buildStop, parseRefundPolicy, quoteFloorMismatch, refundMismatch, stopQuotes, stopSummaryMismatch, uncoveredSessions } from '@mamoru/account/stop'
import { registryFor, type Registry } from '@mamoru/registry'
import { V4_DOMAIN_BY_CHAIN } from '@mamoru/policy'
import type { AppEnv } from '../context.ts'
import { liveFunds, operatorUrlFor } from '../env.ts'
import { accountNotFound, apiError, notAnswering } from '../errors.ts'
import { SLEEVE_KEY } from '../onboarding/account.ts'
import { ownersOf, type AccountRow } from './store.ts'
import { reconciledOwnerSet } from './owner-set.ts'
import { ownerRpcUrls, readGuardiansTwice } from './safe-owners.ts'
import { readStopChain } from './stop-reads.ts'
import { readMonadSellChain, readReturnHomeChain, sessionSetMismatch } from './return-home-reads.ts'
import { BASE, ownedSleeve } from '../sleeves.ts'
import { accountFlagsFor, readOpsFlagState, scopedOn } from '../ops-flags.ts'
import { defaultRemoteRegistry, remoteOf, upsertRemoteSleeve, verifyRemote, type RemoteRegistry } from '../remote.ts'
import { answerWithCredentials, approvalsOf, approverNamed, credentialNamed, prepareFor, type ApproverKey } from './approver.ts'
import { chainFundingResponse, fundingRpcUrls, type ChainFunding } from './chain-funding.ts'

// Live funds (sprint amendment 2026-09-26 21:40): after the device session proves it owns the account,
// the Worker forwards the same route to the operator with a signed account context (app-api.ts AccountContext).

export type OperatorFetch = (input: string, init: RequestInit) => Promise<Response>

export const MAX_BODY_BYTES = 8 * 1024
export const OPERATOR_TIMEOUT_MS = 90_000
/**
 * otto/mamoru#238: the funding read is a poll, and when the operator does not answer it the Worker has the chain to
 * ask instead, so it does not wait the 90 s a signed owner action may need. Only where an RPC pool is configured:
 * without one there is nothing to fall back to and the read keeps the full time.
 */
export const FUNDING_TIMEOUT_MS = 20_000

/** `approver`: otto/mamoru#613, the key of the passkey that approves this request, when it is not the creation one (approver.ts). */
export function accountContext(row: AccountRow, approver?: ApproverKey): AccountContext {
  return {
    accountKey: row.account_key,
    chainId: row.chain_id,
    address: row.address,
    owners: ownersOf(row),
    saltNonce: row.salt_nonce,
    passkey: { credentialId: row.passkey_credential_id, x: row.passkey_x, y: row.passkey_y },
    ...(row.remote_json ? { remote: JSON.parse(row.remote_json) as RemoteSpec } : {}),
    ...(row.guardian ? { guardian: row.guardian } : {}),
    ...(approver ? { approver } : {}),
  }
}

export function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Raw HMAC-SHA256(secret, "x-mamoru-ts-v1") bytes, used as the key below — the exact same 32 bytes the operator's
 * `tsKey` (server.ts, node:crypto `.digest()` with no encoding) derives, so both sides key the ts-signed scheme
 * identically without agreeing on a string encoding for the intermediate value.
 */
async function tsKey(secret: string): Promise<Uint8Array> {
  const enc = new TextEncoder()
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', base, enc.encode('x-mamoru-ts-v1')))
}

/**
 * hex HMAC-SHA256(tsKey(secret), `${method} ${path}\n${header}\n${ts}\n${body}`), as the operator verifies it
 * (otto/mamoru#140 part1 #6: `ts`, unix seconds, is signed so a captured request cannot be replayed past the
 * operator's skew window; a key derived from, not equal to, `secret` keeps this scheme from colliding with the
 * pre-#140 3-line one — see server.ts's `tsKey` comment).
 */
export async function operatorSignature(secret: string, method: string, path: string, header: string, body: string, ts: string): Promise<string> {
  const enc = new TextEncoder()
  // The cast works around a TS lib nuance (Uint8Array<ArrayBufferLike> vs <ArrayBuffer>) with no DOM lib loaded
  // here; the derived key is always a plain, non-shared Uint8Array.
  const key = await crypto.subtle.importKey('raw', (await tsKey(secret)) as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${method} ${path}\n${header}\n${ts}\n${body}`)))
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** A signed GET of `/api/accounts/<key>/<what>` at the operator of `row`'s chain; null when it cannot be had (unset, unreachable, not OK). */
export async function operatorGet(c: Context<AppEnv>, operatorFetch: OperatorFetch, row: AccountRow, what: string): Promise<unknown | null> {
  const env = c.env
  const operatorUrl = operatorUrlFor(env, row.chain_id)
  if (!liveFunds(env) || !env.OPERATOR_SECRET || !operatorUrl) return null
  const path = `/api/accounts/${row.account_key}/${what}`
  const header = base64url(JSON.stringify(accountContext(row)))
  const ts = Math.floor(Date.now() / 1000).toString()
  const sig = await operatorSignature(env.OPERATOR_SECRET, 'GET', path, header, '', ts)
  try {
    const res = await operatorFetch(operatorUrl + path, { method: 'GET', headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, accept: 'application/json' }, signal: AbortSignal.timeout(OPERATOR_TIMEOUT_MS) })
    return res.ok ? await res.json() : null
  } catch (e) {
    console.error('operator unreachable', e instanceof Error ? e.message : String(e))
    return null
  }
}

/**
 * otto/mamoru#680: a signed action left the Worker and what came of it is not known. The app waits and looks for the operation
 * (lib/lost-answer.ts); the words are for a page that does not.
 */
const sendUnknown = (c: Context) => apiError(c, 504, 'Mamoru is checking it. Look at your account before you approve again.', 'SEND_UNKNOWN')

/** The code of an answer of the operator. None: something in front of it answered (a tunnel, a proxy). */
function codeOf(text: string): string | null {
  const v = parsed(text) as { code?: unknown } | null
  return typeof v?.code === 'string' ? v.code : null
}

/**
 * otto/mamoru#680: whether the answer to a submit says that nothing left. The operator refuses with a 4xx, or a 503 when it could not
 * check or is not ready, before it writes the operation down or sends it. Its other failures carry a code too (502 BRIDGE_FAILED), but
 * come from sending, or from what it did after, and its unexpected error (OPERATOR_ERROR) from anywhere: they do not say it. The app
 * asks the same of what it gets from here, but for a 4xx without a code (web/api/client.ts `refused`): none comes from the operator.
 */
export function nothingSent(answer: { status: number; text: string }): boolean {
  const code = codeOf(answer.text)
  return ((answer.status >= 400 && answer.status < 500) || answer.status === 503) && code !== null && code !== 'OPERATOR_ERROR'
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}
/** What came of an approval is answered from memory (approvals.ts of the operator): one that takes longer is asked again by the app. */
const ASK_TIMEOUT_MS = 15_000
/**
 * otto/mamoru#680: what came of an approval whose answer was lost, as the operator of this account's chain says it, and only in one of
 * its three forms. "never" releases the button, so nothing else may look like it: an operator from before the question, or any other
 * answer, is "could not check". One that does not answer is asked again.
 */
const askedOf: ForwardGuard = async (c, _row, body) => {
  const prepareId = (parsed(body) as { prepareId?: unknown } | null)?.prepareId
  return async (answer) => {
    if (!answer || answer.status >= 500 || answer.status === 429) return notAnswering(c)
    const said = answer.status === 200 ? readApproval(parsed(answer.text), String(prepareId)) : null
    return said ? c.json(said, 200, { 'cache-control': 'no-store' }) : apiError(c, 502, 'Mamoru could not check that approval.', 'APPROVAL_NOT_CHECKED')
  }
}

const tooLarge = (c: Context) => apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')

/**
 * What the funding route does when the operator could not give funding (otto/mamoru#238): not reachable, timed out,
 * or answering 5xx. A 4xx (sign-in, ownership, a refusal of the operator) never falls back: it says something true.
 */
const operatorFailed = (status: number) => status >= 500

/**
 * otto/mamoru#618 (strategy-move.ts): a check of its own around a request forwarded like any other. It gives a refusal, before
 * the operator is called, or what to do with the operator's answer (null: none came): another answer in its place, or null
 * to pass it on.
 */
export type ForwardGuard = (c: Context<AppEnv>, row: AccountRow, body: string) => Promise<Response | ((answer: { status: number; text: string } | null) => Promise<Response | null>)>

export function operatorRoutes(operatorFetch: OperatorFetch, chain?: ChainFunding, remoteRegistry: RemoteRegistry = defaultRemoteRegistry, guards?: { strategyMove: { prepare: ForwardGuard; submit: ForwardGuard } }) {
  const routes = new Hono<AppEnv>()

  /**
   * otto/mamoru#251: the Base operator may offer the account's own Safe on another chain. In a prepare the owner is about to
   * sign a bridge-out that mints only there, so an offer that is not the Safe the owner's own keys give is never passed on
   * (502 REMOTE_SAFE_MISMATCH). In the funding read it is the Worker's record of that Safe: stored if it checks out, ignored if not.
   */
  const checkRemote = async (c: Context<AppEnv>, row: AccountRow, method: string, path: string, text: string): Promise<Response | null> => {
    const prepare = method === 'POST' && path.endsWith('/prepare')
    const funding = method === 'GET' && path.endsWith('/funding')
    if (!prepare && !funding) return null
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return null
    }
    const offer = remoteOf(body)
    if (!offer) return null
    try {
      verifyRemote(accountContext(row), offer, remoteRegistry)
      if (funding) await upsertRemoteSleeve(c.env.DB, row, offer, c.var.now())
      return null
    } catch (e) {
      console.error(`remote Safe offer refused for ${row.account_key}`, e instanceof Error ? e.message : String(e))
      return prepare ? apiError(c, 502, 'Mamoru could not confirm the address of your account on the other chain. Nothing was signed.', 'REMOTE_SAFE_MISMATCH') : null
    }
  }

  /**
   * otto/mamoru#311 (#295, #333): a one-authorization prepare is passed on only when the Worker, with the same builder
   * (buildMigrateV4, every contract from the chain's pinned registry), gets the same Safe tx for this owner's own account:
   * - activate / migrate-v4 carrying `input`, and the Ethereum sibling (`built.input`), are rebuilt and their hash
   *   compared with the one the owner is asked to sign, on the chain the prepare names;
   * - the Safe is the row's own Safe on the row's chain; through a Base account, step 1 is its own Safe on the other
   *   chain (re-derived from its keys) with this account as home; the Ethereum sibling's Safe and home are both this Base
   *   account's own address.
   * Anything else: 502 BUILD_MISMATCH, nothing signed. A migration or a sibling without the builder's input is refused.
   * An activation without it (the old v1-v6 Start) is refused too for an account the Worker's own flags put in the
   * one-authorization scope (otto/mamoru#356, review r3 P1): there a Start is a V4 session, whose pinned remote only
   * the rebuild checks, so a Base operator leaving `input` out could otherwise skip that check. Flags unreadable:
   * refused (never decided blind). Outside the scope an activation without input passes as before.
   */
  /**
   * otto/mamoru#356 (review P1-2): the remote session key the Monad operator gave for this Base account (`POST
   * remote-key`, signed like every operator call), asked by the Worker itself so that the remote a V4 home session pins
   * is never the Base operator's word alone. 'unavailable': the Monad operator is unset or did not answer it.
   */
  const remotePin = async (c: Context<AppEnv>, row: AccountRow): Promise<string | 'unavailable'> => {
    const env = c.env
    const url = operatorUrlFor(env, 143)
    if (!env.OPERATOR_SECRET || !url) return 'unavailable'
    const path = `/api/accounts/${encodeURIComponent(row.account_key)}/remote-key`
    const header = base64url(JSON.stringify(accountContext(row)))
    const ts = Math.floor(Date.now() / 1000).toString()
    const body = '{}'
    try {
      const sig = await operatorSignature(env.OPERATOR_SECRET, 'POST', path, header, body, ts)
      const res = await operatorFetch(url + path, { method: 'POST', body, headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, 'content-type': 'application/json' }, signal: AbortSignal.timeout(OPERATOR_TIMEOUT_MS) })
      const k = res.ok ? ((await res.json()) as { sessionKey?: unknown } | null)?.sessionKey : undefined
      return typeof k === 'string' && /^0x[0-9a-fA-F]{40}$/.test(k) && BigInt(k) !== 0n ? k : 'unavailable'
    } catch (e) {
      console.error('remote operator unreachable', e instanceof Error ? e.message : String(e))
      return 'unavailable'
    }
  }

  const checkBuilt = async (c: Context<AppEnv>, row: AccountRow, path: string, text: string, registryOf: (chainId: number) => Registry = registryFor): Promise<Response | null> => {
    if (path.endsWith('/return-home/prepare')) return checkReturnHome(c, row, text, registryOf)
    if (path.endsWith('/monad-sell/prepare')) return checkMonadSell(c, row, text, registryOf)
    if (path.endsWith('/stop/prepare')) return checkStop(c, row, text, registryOf)
    const sibling = path.endsWith('/ethereum-sibling/prepare')
    const migrate = path.endsWith('/migrate-v4/prepare')
    if (!sibling && !migrate && !path.endsWith('/activate/prepare')) return null
    let body: { safe?: string; chainId?: number; safeTxHash?: string; input?: MigrateV4Input; built?: { input?: MigrateV4Input; safeTxHash?: string }; remote?: { chainId?: number; address?: string } }
    try {
      body = JSON.parse(text)
    } catch {
      return sibling || migrate ? refusedBuild(c, row, 'not JSON') : null
    }
    const input = sibling ? body.built?.input : body.input
    // Review r1 of #239: a migration and the sibling are always the builder's (an activation without input is the old
    // v1-v6 Start, which #333 retires). #356 review r3: in the one-authorization scope an activation is too.
    if (!input) {
      if (sibling || migrate) return refusedBuild(c, row, 'no input')
      let v4: boolean
      try {
        v4 = scopedOn(await readOpsFlagState(c.env.DB), 'one_auth_v4', { accountKey: row.account_key, address: row.address })
      } catch (e) {
        console.error('ops flags read failed', e instanceof Error ? e.message : String(e))
        return refusedBuild(c, row, 'no input, scope unreadable')
      }
      return v4 ? refusedBuild(c, row, 'no input in the one-authorization scope') : null
    }
    const me = row.address.toLowerCase()
    // Through a Base account, step 1 runs on its own Safe on the other chain: the remote row the Worker stored for it
    // (review r1 of #239: its spec lives on that row), re-derived from the keys.
    const sleeve = BigInt(input.home) !== 0n && !sibling && row.chain_id === BASE
      ? await c.env.DB.prepare('SELECT * FROM accounts WHERE user_id = ? AND chain_id = ?').bind(row.user_id, input.chainId).first<AccountRow>()
      : null
    // otto/mamoru#508: a sibling adds exactly the owners that leave it with the account's recorded owner set (a backup
    // confirmed on its Safe on Base), in that order; with no set recorded, it adds none. Nothing else adds owners.
    // otto/mamoru#498: a set the backup submit could not record (confirmed later, a lagging read) is recorded here once
    // the Worker's own read of the home Safe shows the one the proven backup's add gives.
    // otto/mamoru#356 (review P1-2): a home's step 0 pins the one remote its session may register. A pinned remote must be
    // the Monad operator's own key for this account, asked here (a Base operator alone cannot pin a key it holds); null
    // pins none and needs no check (the session then registers no remote at all).
    if (!sibling && BigInt(input.home) === 0n && input.step === 0 && input.remote) {
      const pin = await remotePin(c, row)
      if (pin === 'unavailable') return apiError(c, 503, 'Mamoru on Monad could not be reached to confirm this approval. Nothing was signed. Try again in a few minutes.', 'REMOTE_PIN_UNAVAILABLE')
      if (input.remote.domain !== V4_DOMAIN_BY_CHAIN[143] || pin.toLowerCase() !== String(input.remote.sessionKey).toLowerCase()) return refusedBuild(c, row, 'remote pin')
    }
    let ownerSet: Address[] | null = null
    if (sibling || input.addOwners?.length) {
      try {
        ownerSet = await reconciledOwnerSet(c.env, chain?.fetch, row, c.var.now().toISOString())
      } catch {
        return refusedBuild(c, row, 'owner set unreadable')
      }
    }
    const why = (() => {
      const home = BigInt(input.home) !== 0n
      if (body.chainId !== input.chainId) return 'chain'
      if (input.guardians && !sibling) return 'guardians'
      if (input.addOwners?.length && !sibling) return 'owners'
      if (sibling) {
        // The account's own address on Ethereum, its home that same account on Base.
        if (input.chainId !== 1 || input.step !== 1 || input.safe.toLowerCase() !== me || input.home.toLowerCase() !== me || row.chain_id !== BASE) return 'sibling'
        // Exactly the adds that bring a sibling holding the created owners to the whole recorded set (review r1: a subset
        // would leave the sibling with other owners than the home). A sibling holding anything else is not offered.
        const created = ownersOf(row)
        const want = ownerAddsFor(ownerSet ?? created, created)
        const got = input.addOwners ?? []
        if (!want || want.length !== got.length || want.some((o, i) => o.toLowerCase() !== got[i]!.toLowerCase())) return 'owners'
      } else if (home && row.chain_id === BASE) {
        // Step 1 through the Base account: its own Safe on the other chain (the one its keys give, from its D1 row), whose
        // home is this account.
        if (input.home.toLowerCase() !== me || input.chainId === BASE || !sleeve?.remote_json || sleeve.address.toLowerCase() !== input.safe.toLowerCase()) return 'home'
        try {
          verifyRemote(accountContext(row), { chainId: input.chainId, address: input.safe, spec: JSON.parse(sleeve.remote_json) as RemoteSpec }, remoteRegistry)
        } catch {
          return 'remote safe'
        }
      } else if (input.safe.toLowerCase() !== me || input.chainId !== row.chain_id) return 'safe' // the row's own Safe on its own chain
      if (body.safe && body.safe.toLowerCase() !== input.safe.toLowerCase()) return 'safe'
      // Review r1 of #239: funds the tx moves go only to the account's own new Safe, the `remote` offer checkRemote has
      // just re-derived from its keys; the sibling moves nothing.
      if (input.moveTo || input.transfers?.length) {
        if (sibling || row.chain_id !== BASE || input.step !== 1 || BigInt(input.home) === 0n || body.remote?.chainId !== input.chainId || !body.remote.address || body.remote.address.toLowerCase() !== (input.moveTo ?? '').toLowerCase()) return 'moveTo'
      }
      let hash: string
      try {
        hash = buildMigrateV4(input, registryOf(input.chainId)).safeTxHash
      } catch (e) {
        return `build: ${e instanceof Error ? e.message : String(e)}`
      }
      if (hash.toLowerCase() !== (body.safeTxHash ?? '').toLowerCase()) return 'hash'
      if (sibling && hash.toLowerCase() !== (body.built?.safeTxHash ?? '').toLowerCase()) return 'hash'
      return null
    })()
    if (why || !sibling) return why ? refusedBuild(c, row, why) : null
    // otto/mamoru#613 (spec 018 RC-13): a sibling is set up with exactly the guardians the account's Safe on Base has. Both Safes are
    // read here and the change is worked out again, whether or not the operator's answer has one: it does not get to say who can
    // recover the account, nor to leave out that somebody should, or that the file of the creation should not any more.
    try {
      return sameFollow(input.guardians, await siblingFollow(c.env, row, BigInt(input.safeNonce) > 0n)) ? null : refusedBuild(c, row, 'guardians')
    } catch (e) {
      if (e instanceof GuardianError && e.code === 'NOT_READ') return apiError(c, 503, 'Your recovery method could not be checked just now. Nothing was signed. Try again in a minute.', 'SIBLING_UNAVAILABLE')
      return refusedBuild(c, row, `guardians: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  /**
   * What leaves the account's Safe on Ethereum with the guardians of the one on Base, each said by two of the Worker's own providers. `made`:
   * what is signed spends a later nonce than the first, so that Safe is there, and providers that find none have not read it.
   */
  const siblingFollow = async (env: AppEnv['Bindings'], row: AccountRow, made: boolean): Promise<GuardianFollow | null> => {
    const known = async (id: number): Promise<SafeKnown> => {
      const r = chain ? await readGuardiansTwice(chain.fetch, ownerRpcUrls(env, id), id, row.address as Address) : null
      return r?.kind === 'safe' ? guardiansHeld(r.modules, registryFor(id)) : r?.kind === 'none' && !(made && id === 1) ? 'not-made' : 'not-read'
    }
    const [home, there] = await Promise.all([known(BASE), known(1)])
    return guardianFollow(there, home, (row.guardian ?? null) as Address | null, registryFor(1))
  }
  /**
   * otto/mamoru#428 (spec 014, step 1 of leaving Monad): a return home is passed on only when the Worker, with the same
   * builder (buildReturnHome), gets the same Safe tx from the operator's `returnHome` input, and that input burns from this
   * row's own Safe on its own (remote) chain to the owner's own Base Safe in the same environment. Read from the Worker's own
   * RPC providers of that chain (RH-03): the amount burned is the Safe's whole USDC balance, and the sessions removed are
   * exactly the ones SmartSession lists as enabled on it. Anything else: 502 BUILD_MISMATCH, nothing signed. Those reads
   * unavailable: 503 RETURN_HOME_CHECK_UNAVAILABLE, retryable.
   */
  const checkReturnHome = async (c: Context<AppEnv>, row: AccountRow, text: string, registryOf: (chainId: number) => Registry): Promise<Response | null> => {
    let body: { safe?: string; chainId?: number; safeTxHash?: string; summary?: unknown; returnHome?: ReturnHomeInput }
    try {
      body = JSON.parse(text)
    } catch {
      return refusedBuild(c, row, 'not JSON')
    }
    const input = body.returnHome
    if (!input) return refusedBuild(c, row, 'no input')
    if (row.chain_id === BASE || input.chainId !== row.chain_id || body.chainId !== input.chainId) return refusedBuild(c, row, 'chain')
    if (input.safe.toLowerCase() !== row.address.toLowerCase() || (body.safe && body.safe.toLowerCase() !== row.address.toLowerCase())) return refusedBuild(c, row, 'safe')
    const home = await c.env.DB.prepare('SELECT address FROM accounts WHERE user_id = ? AND chain_id = ? AND env = ?').bind(row.user_id, BASE, row.env).first<{ address: string }>()
    if (!home || home.address.toLowerCase() !== input.home.toLowerCase()) return refusedBuild(c, row, 'home')
    let hash: string
    try {
      hash = buildReturnHome(input, registryOf(input.chainId)).safeTxHash
    } catch (e) {
      return refusedBuild(c, row, `build: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (hash.toLowerCase() !== (body.safeTxHash ?? '').toLowerCase()) return refusedBuild(c, row, 'hash')
    const read = chain ? await readReturnHomeChain(chain.fetch, fundingRpcUrls(c.env, row.chain_id), registryOf(row.chain_id), row.address as Address) : null
    if (!read) {
      console.error(`return-home prepare for ${row.account_key} not checked: no chain read`)
      return apiError(c, 503, 'Mamoru could not check this transfer against the chain just now. Nothing was signed. Try again in a minute.', 'RETURN_HOME_CHECK_UNAVAILABLE')
    }
    // Equality at the block read: a balance that moved since the prepare is a stale prepare, built again on the next try.
    if (!/^[0-9]+$/.test(input.amountUsdc) || BigInt(input.amountUsdc) !== read.usdc) return refusedBuild(c, row, 'amount is not the Safe\'s USDC balance')
    const sessions = sessionSetMismatch(input.removeIds, read.enabled)
    if (sessions) return refusedBuild(c, row, sessions)
    // What the owner reads is exactly what this transaction does (threats S3, S17): the lines the shared function gives
    // for the rebuilt input and the balances read here, the WMON it leaves on the Safe included. Any other text: refused.
    const said = summaryMismatch(body.summary, returnHomeLines({ sessions: input.removeIds.length, usdc: read.usdc, home: input.home, ...(read.wmon > RETURN_HOME_WMON_DUST ? { wmonStays: read.wmon } : {}) }))
    return said ? refusedBuild(c, row, said) : null
  }
  /**
   * otto/mamoru#428 (spec 014 RH-07, threats S8 and S8a): the owner sale before a return home (step A0) is passed on only
   * when the Worker, with the same builder (buildMonadSell), gets the same Safe tx from the operator's `monadSell` input on
   * this row's own Safe on its own (remote) chain. The builder fixes the router, the tokens, the pool fee and the recipient
   * (the Safe itself), so any other trade or destination is another hash. Read from the Worker's own RPC providers of that
   * chain: the amount sold is the Safe's whole WMON balance, the minimum out is within 30 bps of QuoterV2's answer for it,
   * and that answer is within 300 bps of the WMON's value at the pool's TWAP (monadSellPrice); the batch carries a deadline
   * at most 20 minutes ahead; and the summary is the sale's own line. The owner path is not under
   * the action policy: this is the only price guard besides the amount the owner reads. Anything else: 502 BUILD_MISMATCH,
   * nothing signed. Those reads unavailable: 503 RETURN_HOME_CHECK_UNAVAILABLE, retryable.
   */
  const checkMonadSell = async (c: Context<AppEnv>, row: AccountRow, text: string, registryOf: (chainId: number) => Registry): Promise<Response | null> => {
    let body: { safe?: unknown; chainId?: unknown; safeTxHash?: unknown; summary?: unknown; monadSell?: MonadSellInput } | null
    try {
      body = JSON.parse(text)
    } catch {
      return refusedBuild(c, row, 'not JSON')
    }
    const input = body && typeof body === 'object' ? body.monadSell : undefined
    if (!body || !input || typeof input !== 'object') return refusedBuild(c, row, 'no input')
    if (row.chain_id === BASE || input.chainId !== row.chain_id || body.chainId !== row.chain_id) return refusedBuild(c, row, 'chain')
    const me = row.address.toLowerCase()
    if (typeof input.safe !== 'string' || input.safe.toLowerCase() !== me || typeof body.safe !== 'string' || body.safe.toLowerCase() !== me) return refusedBuild(c, row, 'safe')
    let hash: string
    try {
      hash = buildMonadSell(input, registryOf(row.chain_id)).safeTxHash
    } catch (e) {
      return refusedBuild(c, row, `build: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (typeof body.safeTxHash !== 'string' || hash.toLowerCase() !== body.safeTxHash.toLowerCase()) return refusedBuild(c, row, 'hash')
    // The batch reverts past its deadline, and that deadline is near: a signature kept back is worth nothing later.
    const late = monadSellDeadlineMismatch(input.deadline, Math.floor(c.var.now().getTime() / 1000))
    if (late) return refusedBuild(c, row, late)
    const amountIn = BigInt(input.amountIn)
    const said = summaryMismatch(body.summary, monadSellLines(amountIn, BigInt(input.amountOutMinimum)))
    if (said) return refusedBuild(c, row, said)
    const read = chain ? await readMonadSellChain(chain.fetch, fundingRpcUrls(c.env, row.chain_id), registryOf(row.chain_id), row.address as Address, amountIn) : null
    if (!read) {
      console.error(`monad-sell prepare for ${row.account_key} not checked: no chain read`)
      return apiError(c, 503, 'Mamoru could not check this sale against the chain just now. Nothing was signed. Try again in a minute.', 'RETURN_HOME_CHECK_UNAVAILABLE')
    }
    if (read.wmon !== amountIn) return refusedBuild(c, row, 'amount is not the Safe\'s WMON balance')
    const price = monadSellPrice({ amountIn, amountOutMinimum: BigInt(input.amountOutMinimum), quote: read.quote, twapTick: read.twapTick }, registryOf(row.chain_id))
    return price ? refusedBuild(c, row, `sale price: ${price}`) : null
  }
  /**
   * otto/mamoru#430: a Stop is passed on only when the Worker, with the same builder (buildStop, every target from the
   * chain's pinned registry), gets the same Safe tx from the operator's `stop` input on this row's own Safe and chain. That
   * builder only revokes sessions, closes positions, takes vault shares out and swaps back to USDC, all paid to the Safe
   * itself; any other call, target, Safe, chain or value gives another hash. A refund (a Safe-paid Stop) goes only to the
   * relayer STOP_REFUND_POLICY names for the chain, at no more than its gas price; and the summary the owner reads must say
   * exactly what the input builds (stopSummaryMismatch). Read from the Worker's own RPC providers: it revokes every
   * session SmartSession lists as enabled on the Safe (uncoveredSessions, #434), and each swap's minimum out is at least
   * STOP_MIN_OUT_BPS of what QuoterV2 answers for it (quoteFloorMismatch). Anything else: 502 BUILD_MISMATCH, nothing
   * signed. Those reads unavailable: 503 STOP_CHECK_UNAVAILABLE, retryable.
   */
  const checkStop = async (c: Context<AppEnv>, row: AccountRow, text: string, registryOf: (chainId: number) => Registry): Promise<Response | null> => {
    let body: { safe?: unknown; chainId?: unknown; safeTxHash?: unknown; summary?: unknown; stop?: StopInput } | null
    try {
      body = JSON.parse(text)
    } catch {
      return refusedBuild(c, row, 'not JSON')
    }
    const input = body && typeof body === 'object' ? body.stop : undefined
    if (!body || !input || typeof input !== 'object') return refusedBuild(c, row, 'no input')
    if (input.chainId !== row.chain_id || body.chainId !== row.chain_id) return refusedBuild(c, row, 'chain')
    const me = row.address.toLowerCase()
    if (typeof input.safe !== 'string' || input.safe.toLowerCase() !== me || typeof body.safe !== 'string' || body.safe.toLowerCase() !== me) return refusedBuild(c, row, 'safe')
    let hash: string
    try {
      hash = buildStop(input, registryOf(row.chain_id)).safeTxHash
    } catch (e) {
      return refusedBuild(c, row, `build: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (typeof body.safeTxHash !== 'string' || hash.toLowerCase() !== body.safeTxHash.toLowerCase()) return refusedBuild(c, row, 'hash')
    const refund = refundMismatch(input, parseRefundPolicy(c.env.STOP_REFUND_POLICY).get(row.chain_id))
    if (refund) return refusedBuild(c, row, refund)
    let said: string | null
    try {
      said = stopSummaryMismatch(input, body.summary, registryOf(row.chain_id))
    } catch (e) {
      said = `summary: ${e instanceof Error ? e.message : String(e)}`
    }
    if (said) return refusedBuild(c, row, `summary: ${said}`)
    const swaps = stopQuotes(input, registryOf(row.chain_id))
    const read = chain ? await readStopChain(chain.fetch, fundingRpcUrls(c.env, row.chain_id), registryOf(row.chain_id), row.address as Address, swaps) : null
    if (!read) {
      console.error(`stop prepare for ${row.account_key} not checked: no chain read`)
      return apiError(c, 503, 'Mamoru could not check this Stop against the chain just now. Nothing was signed. Try again in a minute.', 'STOP_CHECK_UNAVAILABLE')
    }
    const why = uncoveredSessions(input, read.enabled) ?? quoteFloorMismatch(swaps, read.quotes)
    return why ? refusedBuild(c, row, why) : null
  }
  /**
   * otto/mamoru#428 (spec 014 RH-11): before the Monad operator prepares a return home, the Base operator fences the
   * owner's Base account (same user, same environment): from then on it signs no bridge to Monad for it, and it answers
   * 409 BRIDGE_IN_FLIGHT while one signed earlier may still mint on the Monad Safe. Null only when the fence is set and
   * nothing is in flight. A refusal of the Base operator is passed on as it is; no answer, or any other, is 503: nothing is
   * prepared without the fence.
   */
  const fenceFirst = async (c: Context<AppEnv>, row: AccountRow): Promise<Response | null> => {
    const env = c.env
    const home = await env.DB.prepare('SELECT * FROM accounts WHERE user_id = ? AND chain_id = ? AND env = ?').bind(row.user_id, BASE, row.env).first<AccountRow>()
    if (!home) return refusedBuild(c, row, 'home')
    const operatorUrl = operatorUrlFor(env, BASE)
    if (!liveFunds(env) || !env.OPERATOR_SECRET || !operatorUrl) return notAnswering(c)
    const path = `/api/accounts/${home.account_key}/return-home/fence`
    const header = base64url(JSON.stringify(accountContext(home)))
    const ts = Math.floor(Date.now() / 1000).toString()
    const body = '{}'
    const sig = await operatorSignature(env.OPERATOR_SECRET, 'POST', path, header, body, ts)
    let res: Response
    let text: string
    try {
      res = await operatorFetch(operatorUrl + path, { method: 'POST', headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, accept: 'application/json', 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(OPERATOR_TIMEOUT_MS) })
      text = await res.text()
    } catch (e) {
      console.error('operator unreachable (return-home fence)', e instanceof Error ? e.message : String(e))
      return notAnswering(c)
    }
    if (res.status === 409) return new Response(text, { status: 409, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' } })
    let fenced = false
    try {
      fenced = res.ok && (JSON.parse(text) as { fenced?: unknown } | null)?.fenced === true
    } catch {}
    if (!fenced) {
      console.error(`return-home fence for ${row.account_key} not confirmed: status ${res.status}`)
      return notAnswering(c)
    }
    return null
  }
  const refusedBuild = (c: Context<AppEnv>, row: AccountRow, why: string) => {
    console.error(`one-authorization prepare refused for ${row.account_key}: ${why}`)
    return apiError(c, 502, 'Mamoru could not confirm what you are about to approve. Nothing was signed.', 'BUILD_MISMATCH')
  }

  /**
   * The prepare body with `tier` removed unless withdraw_tiers covers this account and it is the Base sleeve. The body is
   * always parsed (an escaped key such as "ti\u0065r" is `tier` once parsed); the flags are read only when it names one.
   */
  const tierGate = async (c: Context<AppEnv>, row: AccountRow, body: string): Promise<string> => {
    if (!namesTier(body)) return body
    const flag = row.chain_id === BASE ? (await accountFlagsFor(c.env.DB, ['withdraw_tiers'], { accountKey: row.account_key, address: row.address })).withdraw_tiers === true : false
    return gateTier(body, tierAllowed(row.chain_id, flag))
  }

  const forwardWith = (opts: { guard?: ForwardGuard; /** otto/mamoru#680: a question, which no passkey approves. */ asks?: true; /** otto/mamoru#202: this route forwards to the operator's transfer prepare. */ tierGate?: boolean; timeoutMs?: (c: Context<AppEnv>, row: AccountRow) => number; fallback?: (c: Context<AppEnv>, row: AccountRow) => Promise<Response | null> } = {}) => async (c: Context<AppEnv>) => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
    const accountKey = c.req.param('accountKey') ?? ''
    if (!SLEEVE_KEY.test(accountKey)) return accountNotFound(c)
    // Review of PR #115 (P1 1): a chain-143 account is forwarded only while its chain is ready (beta host, flag,
    // OPERATOR_URL_143, a healthy operator of 143); otherwise it is the same 404 as a foreign key.
    const row = await ownedSleeve(c, session.userId, accountKey)
    if (!row) return accountNotFound(c)
    c.set('accountKey', row.account_key)

    const method = c.req.method
    let body = ''
    if (method !== 'GET') {
      const declared = Number(c.req.header('content-length') ?? '0')
      if (declared > MAX_BODY_BYTES) return tooLarge(c)
      body = await c.req.text()
      if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) return tooLarge(c)
    }

    // otto/mamoru#202: a withdrawal's path is honoured only for an account withdraw_tiers covers, on Base; otherwise the
    // Worker drops it and the operator plans as it always did.
    // Tied to the route, not to the request's spelling of the path.
    if (opts.tierGate && method !== 'GET') body = await tierGate(c, row, body)

    const env = c.env
    const operatorUrl = operatorUrlFor(env, row.chain_id)
    if (!liveFunds(env) || !env.OPERATOR_SECRET || !operatorUrl) return notAnswering(c)
    const then = await opts.guard?.(c, row, body)
    if (then instanceof Response) return then
    // otto/mamoru#613 (spec 018 RC-02, RC-07): a prepare is for the passkey that will approve it, a submit for the one it
    // names. With the flag off neither says anything and this is one call, as before.
    const approvals = method === 'POST' && !opts.asks ? await approvalsOf(c, row, 'owner') : null
    // Spec 014 RH-11: the Base fence first; the Monad operator is asked to prepare only behind it.
    if (method === 'POST' && row.chain_id !== BASE && c.req.path.endsWith('/return-home/prepare')) {
      const refused = await fenceFirst(c, row)
      if (refused) return refused
    }
    const url = new URL(c.req.url)
    const path = url.pathname + url.search
    const secret = env.OPERATOR_SECRET
    const preparing = c.req.path.endsWith('/prepare')
    const sends = method === 'POST' && !preparing
    const send = async (approver?: ApproverKey): Promise<{ status: number; text: string; type: string } | Response> => {
      const header = base64url(JSON.stringify(accountContext(row, approver)))
      const ts = Math.floor(Date.now() / 1000).toString()
      const sig = await operatorSignature(secret, method, path, header, body, ts)
      const headers: Record<string, string> = { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, accept: 'application/json' }
      if (method !== 'GET') headers['content-type'] = 'application/json'
      try {
        const res = await operatorFetch(operatorUrl + path, {
          method,
          headers,
          ...(method !== 'GET' ? { body } : {}),
          signal: AbortSignal.timeout(opts.timeoutMs?.(c, row) ?? OPERATOR_TIMEOUT_MS),
        })
        return { status: res.status, text: await res.text(), type: res.headers.get('content-type') ?? 'application/json' }
      } catch (e) {
        console.error('operator unreachable', e instanceof Error ? e.message : String(e))
        return (await opts.fallback?.(c, row)) ?? (sends ? sendUnknown(c) : notAnswering(c))
      }
    }
    const approver = preparing ? undefined : approverNamed(c, approvals, approvals ? credentialNamed(body) : undefined)
    if (approver instanceof Response) return approver
    const answered = async (): Promise<Response> => {
      const { r, by } = preparing ? await prepareFor(approvals, send) : { r: await send(approver), by: null }
      if (r instanceof Response) return (await then?.(null)) ?? r
      if (opts.fallback && operatorFailed(r.status)) {
        const answer = await opts.fallback(c, row)
        if (answer) return answer
      }
      const ok = r.status >= 200 && r.status < 300
      if (ok && row.chain_id === BASE) {
        const refused = await checkRemote(c, row, method, c.req.path, r.text)
        if (refused) return refused
      }
      if (ok && method === 'POST') {
        const refused = await checkBuilt(c, row, c.req.path, r.text)
        if (refused) return refused
      }
      const instead = await then?.(r)
      if (instead) return instead
      if (sends && !ok && !nothingSent(r)) {
        console.error(`operator answered ${r.status} ${codeOf(r.text) ?? 'with no code'} to a submit: what came of it is not known`)
        return sendUnknown(c)
      }
      const out = await answerWithCredentials(c, approvals, by, r)
      return new Response(out.text, { status: out.status, headers: { 'content-type': out.type, 'cache-control': 'no-store' } })
    }
    const answer = answered()
    // What a guard does with the answer is done whether or not the owner still waits for it.
    if (then) {
      try {
        c.executionCtx.waitUntil(answer.then(() => {}, () => {}))
      } catch {
        // No ExecutionContext in this runtime (e.g. tests): the request itself holds it.
      }
    }
    return answer
  }

  const forward = forwardWith()
  const transferPrepare = forwardWith({ tierGate: true })
  routes.get('/:accountKey/funding', forwardWith(chain ? { timeoutMs: (c, row) => (fundingRpcUrls(c.env, row.chain_id).length > 0 ? FUNDING_TIMEOUT_MS : OPERATOR_TIMEOUT_MS), fallback: (c, row) => chainFundingResponse(c, row, chain) } : {}))
  routes.get('/:accountKey/ops', forward)
  routes.get('/:accountKey/withdraw-assets', forward)
  routes.get('/:accountKey/bridge-out', forward)
  routes.get('/:accountKey/ethereum-sibling', forward)
  routes.post('/:accountKey/approval', forwardWith({ asks: true, guard: askedOf, timeoutMs: () => ASK_TIMEOUT_MS }))
  for (const action of ['activate', 'transfer', 'stop', 'renew', 'bridge-out', 'eth-convert', 'migrate-v4', 'ethereum-sibling', 'return-home', 'monad-sell']) {
    routes.post(`/:accountKey/${action}/prepare`, action === 'transfer' ? transferPrepare : forward)
    routes.post(`/:accountKey/${action}`, forward)
  }
  if (guards) {
    routes.post('/:accountKey/strategy-move/prepare', forwardWith({ guard: guards.strategyMove.prepare }))
    routes.post('/:accountKey/strategy-move', forwardWith({ guard: guards.strategyMove.submit }))
  }
  return routes
}

/** otto/mamoru#202: a withdrawal's path is honoured on the Base sleeve with withdraw_tiers on for the account, nowhere else. */
export function tierAllowed(chainId: number, flagOn: boolean): boolean {
  return chainId === BASE && flagOn
}

/** otto/mamoru#202: whether the body, once parsed as JSON, is an object with a `tier` key. */
export function namesTier(body: string): boolean {
  try {
    const parsed: unknown = JSON.parse(body)
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'tier' in parsed
  } catch {
    return false
  }
}

/** otto/mamoru#202: the prepare body as forwarded: unchanged when allowed or when it names no tier, else without `tier`. */
export function gateTier(body: string, allowed: boolean): string {
  if (allowed) return body
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return body
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('tier' in parsed)) return body
  const { tier: _dropped, ...rest } = parsed as Record<string, unknown>
  return JSON.stringify(rest)
}
