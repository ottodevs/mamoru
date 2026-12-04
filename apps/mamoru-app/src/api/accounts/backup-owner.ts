import { Hono, type Context } from 'hono'
import { getAddress, isAddress, isAddressEqual, zeroAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { backupOwnerChallenge, BackupOwnerError, isAddOwnerOnly, ownersAfterAdd, safeTxHashOf, sameOwners, SENTINEL, verifyBackupProof, type BackupProof } from '@mamoru/account/backup-owner'
import { passkeyOwner, proofKey } from '@mamoru/account/passkey-owner'
import { address, baseRegistry } from '@mamoru/registry'
import type { AppEnv } from '../context.ts'
import { liveFunds, operatorUrlFor } from '../env.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { SLEEVE_KEY } from '../onboarding/account.ts'
import { BASE, ownedSleeve } from '../sleeves.ts'
import { fundingRpcUrls } from './chain-funding.ts'
import type { ChainFetch } from './other-chains.ts'
import { ownerSetRow, readSafeOwners, settleOwnerSet } from './owner-set.ts'
import { ownersOf, type AccountRow } from './store.ts'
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
// Base home accounts only. The operator's gate decides which: a V4 account's Monad remote then moves to the new owner set
// (#508); an account with a design-C Safe on another network or a sibling already set up on Ethereum is refused, since
// those Safes' owners would have to change in the same order and that is not relayed yet. A sibling set up later adds the
// recorded owner set in its own setup (checked here against account_owner_sets, operator.ts checkBuilt).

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
  const operatorCode = (text: string): boolean => {
    try {
      const v = JSON.parse(text) as unknown
      // The operator's refusals are { error, code } with a code of its catalog (upper snake case); a gateway's JSON is not.
      const o = v as { error?: unknown; code?: unknown }
      return typeof v === 'object' && v !== null && typeof o.error === 'string' && typeof o.code === 'string' && /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(o.code)
    } catch {
      return false
    }
  }

  /**
   * A signed POST of `/api/accounts/<key>/<what>` at the operator of the row's chain. `lost` answers a call that was
   * started and got no answer (a timeout, a dropped connection, a gateway that gave up): by then the request may have reached the operator, so
   * only a call that never started says "Nothing was sent" for the caller.
   */
  const operatorPost = async (c: Context<AppEnv>, row: AccountRow, what: string, body: string, lost?: () => Promise<Response>): Promise<{ status: number; text: string; type: string } | Response> => {
    const env = c.env
    const operatorUrl = operatorUrlFor(env, row.chain_id)
    if (!liveFunds(env) || !env.OPERATOR_SECRET || !operatorUrl) return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    const path = `/api/accounts/${row.account_key}/${what}`
    const header = base64url(JSON.stringify(accountContext(row)))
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

  const pass = (r: { status: number; text: string; type: string }) => new Response(r.text, { status: r.status, headers: { 'content-type': r.type, 'cache-control': 'no-store' } })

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
    const forwarded = JSON.stringify({
      backup,
      proof: { kind: proof.kind, address: backup, message: proof.message, signature: proof.signature, ...(key ? { passkey: { x: hex32(key.x), y: hex32(key.y) } } : {}) },
      nonce: ch.nonce,
      issuedAt: ch.issued_at,
    })
    const r = await operatorPost(c, row, 'backup-owner/prepare', forwarded)
    if (r instanceof Response) return r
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
    }
    return pass(r)
  })

  routes.post('/:accountKey/backup-owner', async (c) => {
    const row = await homeRow(c)
    if (row instanceof Response) return row
    const body = await readJson(c)
    if (body instanceof Response) return body
    // otto/mamoru#539: the operator sends only the add of the backup named here (the last prepare this Worker named). A
    // prepare it refused to name stays held at the operator; its add is not sent. The caller's own field is never trusted.
    const named = await ownerSetRow(c.env.DB, row)
    if (!named) return apiError(c, 409, 'This backup is not the one your account is adding now. Nothing was sent. Start again.', 'BACKUP_NOT_NAMED')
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
      return apiError(c, 503, 'Mamoru did not hear back in time. Adding your backup may have been sent and is not confirmed yet. Nothing else changes on your account until it is; check again in a few minutes.', 'BACKUP_PENDING')
    }
    const r = await operatorPost(c, row, 'backup-owner', JSON.stringify({ ...body, namedBackup: named.backup }), lost)
    if (r instanceof Response) return r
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
          }
        }
      } catch (e) {
        // A record, not a gate: the add is on chain either way, and the chain is what every reader trusts.
        console.error(`backup-owner owner set not recorded for ${row.account_key}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return pass(r)
  })

  return routes
}
