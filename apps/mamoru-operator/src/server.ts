import { hypersyncAccessSnapshot } from './hypersync.ts'
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { QuotaBook } from './quota.ts'
import type { ReadCacheStats } from './read-cache.ts'
import type { Server } from 'bun'
import type { AccountContext } from '@mamoru/domain'
import { verifyMetricsSignature, verifyOpsRequest } from '@mamoru/operator-auth'
import { logErr } from './metrics.ts'
import { scoped } from './rpc-scope.ts'
import type { SnapshotLoop } from './snapshot.ts'
import type { BridgeOut, Moves } from './bridge-out.ts'
import { Admission, authFraming, boundedText, DEFAULT_ADMISSION, type AdmissionLimits, type Bucket } from './admission.ts'
import { approvalAsked, InHand } from './approvals.ts'
import type { RpcMetrics } from './metrics.ts'
import { HttpError, type Operator } from './operator.ts'
import { EXPOSURE_PATH, parseExposurePath } from './exposure.ts'
import { SHADOW_REFUSAL } from './shadow.ts'
import { RECOVERY_DECISION_PATH } from './recovery-attempt.ts'

/**
 * The old (pre-#140) 3-line payload has no `ts` segment, so it is just `${method} ${path}\n${header}\n${body}`
 * with `body` unconstrained free text. If the new, ts-signed payload reused the same key, a captured 4-line
 * signature (ts, body) would also verify a 3-line request whose body is literally `${ts}\n${body}` — the ts
 * line "shifts" into the body slot. A different, derived key for the ts-signed form closes that: no string the
 * old form's body can take ever reproduces a MAC made under a different key, independent of any byte shuffling.
 */
/** Raw digest (not hex): a Buffer used directly as HMAC key bytes needs no agreement on a string encoding with
 * the Web Crypto side (apps/mamoru-app), which derives the exact same 32 raw bytes from `crypto.subtle.sign`. */
function tsKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('x-mamoru-ts-v1').digest()
}

/**
 * hex HMAC-SHA256(key, `${method} ${path}\n${header}\n${ts}\n${body}`), `ts` the caller's unix-seconds clock
 * (header `x-mamoru-ts`), path with its query string, `key` = tsKey(secret). otto/mamoru#140 (part1 #6): `ts` is
 * signed, not read as a separate unauthenticated field, and the verifier below rejects one more than
 * REQUEST_SKEW_MS off its own clock — a captured request (header, sig, body) cannot be replayed past that window.
 *
 * `ts` omitted (`null`) signs the old 3-line payload under `secret` directly, with no skew check: the transition
 * form, accepted only until LEGACY_HMAC_UNTIL, so the app Worker (apps/mamoru-app) and this operator can be deployed in either order without a window
 * where requests fail. Deploy the operator first — it already verifies both forms — then the app Worker, the side
 * that starts sending `x-mamoru-ts`. Once every caller has run with it for a while, drop the no-ts fallback in a
 * follow-up change.
 */
export function operatorSignature(secret: string, method: string, path: string, header: string, body: string, ts: string | null = null): string {
  if (ts !== null) return createHmac('sha256', tsKey(secret)).update(`${method} ${path}\n${header}\n${ts}\n${body}`).digest('hex')
  return createHmac('sha256', secret).update(`${method} ${path}\n${header}\n${body}`).digest('hex')
}

/** How far a request's `x-mamoru-ts` may sit from this operator's clock before it is refused as stale. */
export const REQUEST_SKEW_MS = 60_000

/**
 * otto/mamoru#140: the no-ts (pre-#140) form has no skew check, so a captured legacy request replays for as long as
 * it is accepted. It is accepted only until this date, and every use is logged ([auth] legacy HMAC). Production's
 * app Worker signs without `x-mamoru-ts` until the release that carries it; this date leaves time for that release
 * to soak on beta and reach production. Removal: once the journal shows no legacy use, drop the fallback (and rotate
 * OPERATOR_SECRET if old signed requests may have been captured). If the app release slips, move this date in
 * a reviewed change; never remove the cutoff.
 */
export const LEGACY_HMAC_UNTIL = Date.parse('2026-10-23T00:00:00Z')

function decodeContext(header: string): AccountContext {
  const ctx = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as AccountContext
  if (!ctx || typeof ctx.accountKey !== 'string' || typeof ctx.address !== 'string' || !Array.isArray(ctx.owners) || !ctx.passkey) throw new Error('bad context')
  return ctx
}

// bridge-out and eth-convert (#133, #211): answered by BridgeOut, 404 when the operator has no Ethereum RPC.
// release, release/status, release/cancel (#278, #354): a V4 remote Safe's return home, asked by its home's operator
// (RemotePeer), signed like every other account route. Before #354 they were dispatched but not listed here, so a
// return-home release got the generic 404.
const ROUTE = /^\/api\/accounts\/([^/]+)\/(funding|ops|approval|withdraw-assets|activate\/prepare|activate|transfer\/prepare|transfer|stop\/prepare|stop|renew\/prepare|renew|strategy-move\/prepare|strategy-move|bridge-out\/prepare|bridge-out|eth-convert\/prepare|eth-convert|ethereum-sibling\/prepare|ethereum-sibling|remote-key|provision|remote-announce|release\/status|release\/cancel|release|migrate-v4\/prepare|migrate-v4\/status|migrate-v4|return-home\/prepare|return-home\/fence|return-home\/status|return-home|monad-sell\/prepare|monad-sell|one-auth-key|one-auth-start|backup-owner\/prepare|backup-owner|guardian\/cancel\/prepare|guardian\/cancel|guardian\/close\/prepare|guardian\/close|guardian\/safes|guardian\/remove\/prepare|guardian\/remove|guardian\/remote\/prepare|guardian\/remote|guardian\/prepare|guardian|guardian-safe|recovery-safe|recovery-stage|recovery-alone|recovery-decide|recovery-stands|guardian-recovery\/targets|guardian-recovery\/start|guardian-recovery\/alone|guardian-recovery\/alone\/start|remote-guardian\/prepare|remote-guardian|guardian-recovery\/prepare|guardian-recovery|guardian-recovery\/progress)$/

// Amounts are base-unit strings on the wire; a bigint that slips into a view is sent as its decimal string.
const wire = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body, wire), { status, headers: { 'content-type': 'application/json' } })
}

/**
 * GET /metrics payload: RPC traffic (per provider host, never the URL or a key), engine health per
 * account (key shortened to 8 chars), the newest ops across every account (otto/mamoru#129, same
 * trim), gas-reserve alert state per account (otto/mamoru#8) and operator-level facts. No secrets,
 * no session keys, no full account keys, no RPC URLs, no grants, no signatures, no salts, no userOps.
 * See docs/operator-metrics.md.
 */
async function buildMetricsPayload(op: Operator, rpcMetrics: RpcMetrics, gitSha: string, bootedAt: number, quota?: QuotaBook | null, rpcCache?: () => Record<string, ReadCacheStats | null>, bridgeOut?: BridgeOut | null, chainTail?: () => unknown): Promise<unknown> {
  const rpc = rpcMetrics.snapshot()
  const relayerBalance = await op.relayerBalance()
  return {
    generatedAt: new Date().toISOString(),
    operator: {
      uptimeSeconds: Math.round((Date.now() - bootedAt) / 1000),
      gitSha,
      chainId: op.cfg.chainId,
      live: op.cfg.live,
      // otto/mamoru#523: a shadow operator (sends nothing), and decision lines its log could not write.
      shadow: op.cfg.shadow === true,
      ...(op.cfg.shadowFollow ? { shadowFollow: op.cfg.shadowFollow.stats } : {}),
      decisionLogErrors: op.cfg.decisionLog?.errors ?? 0,
      replayLogErrors: op.cfg.replayLog?.errors ?? 0,
      policyId: op.cfg.policy.policyId,
      relayer: { address: op.relayer.address, balanceWei: relayerBalance.wei, balanceCachedAgeMs: relayerBalance.cachedAgeMs },
      accounts: op.accountsSummary(),
      // Spec 006 (otto/mamoru#147): the engine settings versions applied, where they came from, and any env override.
      settings: op.settingsStatus(),
      // otto/mamoru#8: Safes below their gas-reserve alert threshold, detection + alert only (no automatic top-up).
      gasReserveLow: op.gasReserveLowCount(),
      // otto/mamoru#245 (#277): the bridge leg to Monad from its journal (no RPC): USDC in flight, oldest burn age, mint
      // reverts, stuck burns by reason, the relayer's MON on Monad as last read before a mint. Null without the leg.
      bridgeMonad: op.cfg.bridgeMonad?.metrics() ?? null,
      // otto/mamoru#277: the native balance of each relayer key (this chain's, the bridge's on Monad) as last read on a
      // timer, with the line under which ops are paged; and the remote Safes not provisioned for over 30 min.
      // otto/mamoru#440: and the Ethereum relayer that fronts bridge-out gas.
      relayers: [...op.relayersSnapshot(), ...(bridgeOut?.relayers() ?? [])],
      // otto/mamoru#401: remote Safes waiting for their pool's depth (Monad side), and sleeves whose idle USDC is due home
      // with no signed way back (Base side, needs a renewal).
      remote: { stuck: op.remoteStuck(), depthHeld: op.remoteDepthHeld(), returnBlocked: op.remoteReturnBlocked(), ownerMoves: op.ownerMoves() },
    },
    rpc: {
      cumulative: rpc.cumulative,
      cuEstimateTotal: rpc.cuEstimateTotal,
      last48h: rpc.last48h,
      // eth_getLogs ranges per provider since boot: accepted with a witness, or rejected (no_witness, hash_mismatch, provider_error).
      logRanges: rpc.logRanges,
      // otto/mamoru#608: history ranges not asked of a provider with a quota (its history cap spent), by component then provider.
      historyCapped: rpc.historyCapped,
      // The same requests by component (engine reviews, armed watcher, operator, relayer) and method.
      byComponent: rpc.byComponent,
      // otto/mamoru#499: requests answered without any provider (block clock, read cache), by component and method.
      saved: rpc.saved,
      // otto/mamoru#418: providers passed over because their quota is spent, until their reset, with when they are asked again.
      quota: quota?.snapshot() ?? [],
      // otto/mamoru#418, #420: every provider of each proxy by host-free label: ok, burst_limited, failing (a few seconds out
      // of the read spread) or exhausted (until its reset).
      providers: quota?.providers() ?? [],
      // otto/mamoru#418: each provider's use in its quota cycle against its monthly budget, with the forecast exhaustion.
      budget: rpcMetrics.budgetSnapshot?.() ?? [],
      // otto/mamoru#419: reads answered without a provider, per proxy: shared while in flight, and kept under the finalized block.
      cache: rpcCache?.() ?? null,
      // otto/mamoru#500: the chain tail (null when off): state, cursor and lag, reorgs, witness checks, requests it answered
      // or compared (shadow), and why it did not cover the rest.
      tail: chainTail?.() ?? null,
      // otto/mamoru#606: whether HyperSync is off for a refused (expired) token, since when, and the alerts raised (at most one).
      hypersync: hypersyncAccessSnapshot(),
      note: 'cuEstimate is a static per-method estimate (see metrics.ts CU_TABLE), not Alchemy\'s billed figure',
    },
    engines: op.engineHealthSnapshot(),
    // otto/mamoru#534: the fleet tick (null when MAMORU_FLEET_TICK is off): mode, anchors and disagreements, accounts
    // observed, and in shadow the engine observations diffed against it with the fields that differed.
    fleet: op.cfg.fleetTick?.metrics() ?? null,
    // otto/mamoru#129: the newest 300 engine/owner ops across every account, newest first, for the /ops console
    // (mirrored into D1 by apps/mamoru-app's cron). Trimmed to accountKey/kind/state/at/code only — see Operator.recentOps.
    opsRecent: op.recentOps(300),
    // otto/mamoru#8: per-account gas-reserve alert state (native balance vs threshold), running accounts only.
    gasReserve: op.gasReserveSnapshot(),
    // otto/mamoru#26: each account's approval as the operator holds it (policy, pools, validity, usage, cap and its source).
    authorizations: op.authorizationsSnapshot(),
  }
}

/** A Stop body (a passkey assertion, or `{"revokeOnly":true}`) is read before its slot is taken: small and quick. */
const STOP_BODY_BYTES = 4 * 1024
const STOP_BODY_MS = 2_000

export function startServer(op: Operator, opts: { secret: string; hostname: string; port: number; rpcMetrics: RpcMetrics; /** otto/mamoru#418 */ quota?: QuotaBook | null; /** otto/mamoru#419 */ rpcCache?: () => Record<string, ReadCacheStats | null>; /** otto/mamoru#500 */ chainTail?: () => unknown; gitSha: string; bootedAt: number; snapshot?: SnapshotLoop | null; /** Ethereum → Base moves (#133); routes answer 404 without it. */ bridgeOut?: BridgeOut | null; /** otto/mamoru#680: without it, what it moved before (`keptMoves`). */ keptMoves?: Moves | null; admission?: Partial<AdmissionLimits>; /** Tests only: the legacy cutoff (default LEGACY_HMAC_UNTIL). */ legacyHmacUntil?: number; /** otto/mamoru#449: Bun's idle timeout in seconds (default 120; 0 none). */ idleTimeoutSec?: number; /** otto/mamoru#523: a shadow operator: GET only. */ shadow?: boolean }): Server<undefined> {
  const legacyUntil = opts.legacyHmacUntil ?? LEGACY_HMAC_UNTIL
  const admission = new Admission({ ...DEFAULT_ADMISSION, ...opts.admission })
  const hands = new InHand()
  return Bun.serve({
    hostname: opts.hostname,
    port: opts.port,
    idleTimeout: opts.idleTimeoutSec ?? 120,
    // otto/mamoru#140 (part2 #7): Bun's own ceiling, under the 128 MB default; account routes are held to a far smaller one below.
    maxRequestBodySize: 256 * 1024,
    // otto/mamoru#456: every RPC request a route makes is counted as `http`'s (a loop it starts under its own name keeps that name).
    fetch: (req) => scoped('http', () => serve(req)),
  })

  async function serve(req: Request): Promise<Response> {
    // otto/mamoru#523: a shadow answers reads only. Every route that prepares, submits, provisions or moves anything
    // is a POST; it is refused before its body is read, whoever signed it.
    if (opts.shadow && req.method !== 'GET') return json(403, { error: SHADOW_REFUSAL, code: 'SHADOW' })
    const url = new URL(req.url)
    const path = url.pathname + url.search
    if (url.pathname === '/health') {
      return json(200, { ok: true, chainId: op.cfg.chainId, live: op.cfg.live, policy: op.cfg.policy.policyId, relayer: op.relayer.address })
    }
    if (url.pathname === '/metrics') {
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
      const sig = req.headers.get('x-mamoru-sig')
      if (!(await verifyMetricsSignature(opts.secret, 'GET', '/metrics', sig))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      return json(200, await buildMetricsPayload(op, opts.rpcMetrics, opts.gitSha, opts.bootedAt, opts.quota, opts.rpcCache, opts.bridgeOut, opts.chainTail))
    }
    if (url.pathname === '/pool-stats') {
      // otto/mamoru#248: the hourly pool stats (TVL, daily volumes) the app turns into the plan APY. Signed like
      // /metrics; served from the cache as it is (each field null until read, with asOf). 404 where there is none.
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
      if (!(await verifyMetricsSignature(opts.secret, 'GET', '/pool-stats', req.headers.get('x-mamoru-sig')))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      const stats = op.poolStatsView()
      if (!stats) return json(404, { error: 'no pool stats on this chain' })
      return json(200, { chainId: op.cfg.chainId, pools: stats })
    }
    if (url.pathname === '/snapshot') {
      // otto/mamoru#136: the latest snapshot, signed like /metrics. 404 while the loop is off: either this
      // operator never constructs one (not Base, or no MULTICALL3), or it does but the `yield_ledger` ops flag
      // (otto/mamoru#129) is off right now — `isRunning`, not `current`, decides that, so a loop stopped after
      // the flag flipped off never hands out the snapshot it read while it was still on.
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
      const sig = req.headers.get('x-mamoru-sig')
      if (!(await verifyMetricsSignature(opts.secret, 'GET', '/snapshot', sig))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      if (!opts.snapshot?.isRunning) return json(404, { error: 'snapshot off' })
      const snap = opts.snapshot.current
      if (!snap) return json(503, { error: 'no snapshot yet', lastError: opts.snapshot.lastError })
      return json(200, { ...snap, safes: snap.safes.map((x) => ({ ...x, accountKey: x.accountKey.slice(0, 8) })), lastError: opts.snapshot.lastError })
    }
    if (url.pathname === '/recoveries') {
      // otto/mamoru#512: the recovery requests the watch holds (pending and recently ended), for the Worker's ops alert and
      // the owner's banner. Signed like /metrics; full account keys (the Worker joins them to its accounts), read only.
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
      if (!(await verifyMetricsSignature(opts.secret, 'GET', '/recoveries', req.headers.get('x-mamoru-sig')))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      return json(200, op.recoveriesView())
    }
    if (url.pathname.startsWith(EXPOSURE_PATH)) {
      // otto/mamoru#212: a peer operator reads what this chain holds for one Safe, to hold the account's cap across
      // chains. Read only, signed like /metrics (same OPERATOR_SECRET on every operator).
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
      if (!(await verifyMetricsSignature(opts.secret, 'GET', url.pathname, req.headers.get('x-mamoru-sig')))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      // otto/mamoru#332: `<address>` or `<address>/<chainId>/<safe>/<block>` (the caller's own read in the same total).
      const asked = parseExposurePath(url.pathname)
      if (!asked) return json(400, { error: 'not an address', code: 'BAD_REQUEST' })
      if (!admission.enter('other')) return json(503, { error: 'the operator is busy, try again in a moment', code: 'OPERATOR_BUSY' })
      try {
        return json(200, await op.exposureFor(asked.safe as `0x${string}`, asked.covered))
      } catch (e) {
        logErr('[http] exposure:', e)
        return json(503, { error: 'the account could not be read right now', code: 'EXPOSURE_UNAVAILABLE' })
      } finally {
        admission.leave('other')
      }
    }
    if (url.pathname.startsWith(RECOVERY_DECISION_PATH)) {
      // otto/mamoru#613 (spec 018 RC-23): an operator that holds a request asks what the home's decided of its attempt. Signed like the exposure reads.
      if (req.method !== 'GET') return json(405, { error: 'method not allowed' })
      if (!(await verifyMetricsSignature(opts.secret, 'GET', url.pathname, req.headers.get('x-mamoru-sig')))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      return json(200, { decision: op.recoveryDecision(url.pathname.slice(RECOVERY_DECISION_PATH.length)) })
    }
    if (url.pathname.startsWith('/hold-book/')) {
      // otto/mamoru#618 (spec 020 HB-17): ops puts an account's hold book in doubt, or clears it with what was left to buy.
      // Signed as /recovery-release/ is; body { action: 'doubt' | 'clear', dueUsdc?, reason }.
      if (req.method !== 'POST') return json(405, { error: 'method not allowed' })
      const text = await req.text()
      if (text.length > 4096) return json(413, { error: 'body too large' })
      if (!(await verifyOpsRequest(opts.secret, url.pathname, text, req.headers.get('x-mamoru-sig'), req.headers.get('x-mamoru-ts')))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      const key = decodeURIComponent(url.pathname.slice('/hold-book/'.length))
      let body: { action?: unknown; dueUsdc?: unknown; reason?: unknown } = {}
      try {
        body = JSON.parse(text) as typeof body
      } catch {
        return json(400, { error: 'bad body', code: 'BAD_REQUEST' })
      }
      if (body.action !== 'doubt' && body.action !== 'clear') return json(400, { error: 'action: doubt or clear', code: 'BAD_REQUEST' })
      try {
        return json(200, await op.opsHoldBook(key, { action: body.action, reason: typeof body.reason === 'string' ? body.reason : '', ...(typeof body.dueUsdc === 'string' ? { dueUsdc: body.dueUsdc } : {}) }))
      } catch (e) {
        if (e instanceof HttpError) return json(e.status, { error: e.message, code: e.code, ...(e.txHash ? { txHash: e.txHash } : {}) })
        throw e
      }
    }
    if (url.pathname.startsWith('/recovery-release/')) {
      // otto/mamoru#497: ops releases a recovery record stuck with its owner-set lock. Signed over the path, the exact body
      // and a unix time (verifyOpsRequest: x-mamoru-sig, x-mamoru-ts, a 60 s window); body { reason, all?, force?, chainId? } (the Safe on another chain that this operator sends on). Never while a
      // recovery waits on chain or its transaction is in flight; one that ran and the app was not told of, only with force.
      if (req.method !== 'POST') return json(405, { error: 'method not allowed' })
      const text = await req.text()
      if (text.length > 4096) return json(413, { error: 'body too large' })
      if (!(await verifyOpsRequest(opts.secret, url.pathname, text, req.headers.get('x-mamoru-sig'), req.headers.get('x-mamoru-ts')))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
      const key = decodeURIComponent(url.pathname.slice('/recovery-release/'.length))
      let body: { reason?: unknown; all?: unknown; force?: unknown; chainId?: unknown } = {}
      try {
        body = JSON.parse(text) as typeof body
      } catch {
        return json(400, { error: 'bad body', code: 'BAD_REQUEST' })
      }
      // Never the home in place of another Safe that was named badly.
      if (body.chainId !== undefined && typeof body.chainId !== 'number') return json(400, { error: 'chainId is a number', code: 'BAD_REQUEST' })
      try {
        return json(200, await op.releaseGuardianRecovery(key, typeof body.reason === 'string' ? body.reason : '', body.all === true, body.force === true, body.chainId as number | undefined))
      } catch (e) {
        if (e instanceof HttpError) return json(e.status, { error: e.message, code: e.code, ...(e.txHash ? { txHash: e.txHash } : {}) })
        throw e
      }
    }
    const m = ROUTE.exec(url.pathname)
    if (!m) return json(404, { error: 'not found' })
    // otto/mamoru#140 (part2 #7): headers that cannot carry a valid signature are refused before the body is read,
    // and no more than maxInFlight account requests are open at once.
    if (!authFraming(admission.limits, req.headers.get('x-mamoru-account'), req.headers.get('x-mamoru-sig'), req.headers.get('x-mamoru-ts'))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
    // Stop (prepare and submit) has its own bucket in every limit: other traffic never keeps an owner from revoking.
    // Its slots are taken only once the signature is verified (Sol review #5): unauthenticated slow bodies cannot fill
    // them. Its body is read first, without a slot, under a tighter size and deadline.
    const bucket: Bucket = m[2]!.startsWith('stop') ? 'stop' : 'other'
    // otto/mamoru#680: a question about an approval is as small, and needs no slot at all: it is answered from memory, and a busy
    // operator must still say what it is busy with.
    if (bucket === 'stop' || m[2] === 'approval') return account(req, url, path, m, bucket)
    if (!admission.enter(bucket)) return json(503, { error: 'the operator is busy, try again in a moment', code: 'OPERATOR_BUSY' })
    try {
      return await account(req, url, path, m, bucket)
    } finally {
      admission.leave(bucket)
    }
  }

  async function account(req: Request, url: URL, path: string, m: RegExpExecArray, bucket: Bucket): Promise<Response> {
    const stop = bucket === 'stop'
    const asks = m[2] === 'approval'
    const small = stop || asks
    const body = req.method === 'POST' ? await boundedText(req, small ? STOP_BODY_BYTES : admission.limits.maxBodyBytes, small ? STOP_BODY_MS : admission.limits.bodyTimeoutMs) : ''
    if (body === null) return json(413, { error: 'request body too large', code: 'BODY_TOO_LARGE' })
    const header = req.headers.get('x-mamoru-account') ?? ''
    const sig = req.headers.get('x-mamoru-sig') ?? ''
    const ts = req.headers.get('x-mamoru-ts')
    // otto/mamoru#140: a signed ts outside the accepted clock skew is a replay of an old captured request, not a
    // forged one — refused before the signature is even checked, with the same unauthorized shape either way.
    if (ts !== null && (!/^\d+$/.test(ts) || Math.abs(Date.now() - Number(ts) * 1000) > REQUEST_SKEW_MS)) {
      return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
    }
    // otto/mamoru#140: the no-ts form only until the cutoff; past it, refused like any bad signature.
    if (ts === null && Date.now() >= legacyUntil) {
      console.log(`[auth] legacy HMAC refused (past ${new Date(legacyUntil).toISOString()}): ${req.method} ${m[2]}`)
      return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
    }
    const expected = operatorSignature(opts.secret, req.method, path, header, body, ts)
    if (!header || sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return json(401, { error: 'unauthorized', code: 'OPERATOR_AUTH' })
    let ctx: AccountContext
    try {
      ctx = decodeContext(header)
    } catch {
      return json(401, { error: 'bad account context', code: 'OPERATOR_AUTH' })
    }
    if (decodeURIComponent(m[1]!) !== ctx.accountKey) return json(401, { error: 'account mismatch', code: 'OPERATOR_AUTH' })
    const route = `${req.method} ${m[2]}`
    // Every accepted legacy request, so its removal can be planned on what the journal shows (account key shortened).
    if (ts === null) console.log(`[auth] legacy HMAC (no x-mamoru-ts) ${route} account ${ctx.accountKey.slice(0, 8)}`)
    // Authenticated from here: one account holds at most maxInFlightPerAccount requests open, and prepares (chain
    // reads and simulations) are rate-limited per account and overall. "Account" is the Safe, not the accountKey: a
    // caller with the secret can name any accountKey, but every one for this Safe shares its limits. The bucket comes
    // from the path, which the signature covers.
    const who = ctx.address.toLowerCase()
    if (route.endsWith('/prepare') && !admission.allowPrepare(who, Date.now(), bucket)) return json(429, { error: 'too many prepares for this account, wait a minute', code: 'PREPARE_RATE_LIMIT' })
    if (asks) return admission.allowApproval(who) ? dispatch(route, ctx, url, body) : json(429, { error: 'too many questions for this account, wait a minute', code: 'APPROVAL_RATE_LIMIT' })
    if (stop && !admission.enter(bucket)) return json(503, { error: 'the operator is busy, try again in a moment', code: 'OPERATOR_BUSY' })
    if (!admission.enterAccount(who, bucket)) {
      if (stop) admission.leave(bucket)
      return json(429, { error: 'this account already has requests in progress', code: 'ACCOUNT_BUSY' })
    }
    try {
      return await dispatch(route, ctx, url, body)
    } finally {
      admission.leaveAccount(who, bucket)
      if (stop) admission.leave(bucket)
    }
  }

  function bridge(): BridgeOut {
    if (!opts.bridgeOut) throw new HttpError(404, 'BRIDGE_OFF', 'moves from Ethereum are not available')
    return opts.bridgeOut
  }

  async function dispatch(route: string, ctx: AccountContext, url: URL, body: string): Promise<Response> {
    const parse = () => {
      try {
        return JSON.parse(body || '{}')
      } catch {
        throw new HttpError(400, 'BAD_REQUEST', 'body is not JSON')
      }
    }
    // otto/mamoru#680: a submit, with its approval in hand from before it is looked up (approvals.ts).
    const taken = <T>(run: (b: any) => Promise<T>): Promise<T> => {
      const b = parse()
      return hands.during(ctx.accountKey, b?.prepareId, () => run(b))
    }
    // A move has no id of its own to show: its answer says whose it is.
    const moved = <T extends object>(run: (b: any) => Promise<T>): Promise<T & { prepareId: string }> => taken(async (b) => ({ ...(await run(b)), prepareId: b.prepareId as string }))
    try {
      switch (route) {
        case 'POST approval':
          return json(200, approvalAsked(ctx, parse()?.prepareId, op, opts.bridgeOut ?? opts.keptMoves ?? null, hands))
        case 'GET funding':
          return json(200, await op.funding(ctx, url.searchParams.get('fresh') === '1'))
        case 'GET withdraw-assets':
          return json(200, await op.withdrawAssets())
        case 'GET ops':
          // otto/mamoru#340: deposit rows only for a client that asks for them (`deposits=1`).
          return json(200, op.ops(ctx, url.searchParams.get('after'), url.searchParams.get('all') === '1', url.searchParams.get('kind'), url.searchParams.get('deposits') === '1'))
        case 'POST activate/prepare':
          return json(200, await op.prepareActivate(ctx))
        case 'POST activate':
          return json(200, await taken((b) => op.submit(ctx, 'activate', b)))
        case 'POST transfer/prepare':
          return json(200, await op.prepareTransfer(ctx, parse()))
        case 'POST transfer':
          return json(200, await taken((b) => op.submit(ctx, 'transfer', b)))
        case 'POST stop/prepare':
          return json(200, await op.prepareStop(ctx, { revokeOnly: parse()?.revokeOnly === true }))
        case 'POST stop':
          return json(200, await taken((b) => op.submit(ctx, 'stop', b)))
        case 'POST renew/prepare':
          return json(200, await op.prepareRenew(ctx))
        case 'POST renew':
          return json(200, await taken((b) => op.submit(ctx, 'renew', b)))
        // otto/mamoru#618 (spec 020 HB-03): the owner chose `70 / 30`; the Worker asks who may and stores the choice.
        case 'POST strategy-move/prepare':
          return json(200, await op.prepareStrategyMove(ctx, parse()))
        case 'POST strategy-move':
          return json(200, await taken((b) => op.submitStrategyMove(ctx, b)))
        // otto/mamoru#293: the move to MamoruActionPolicyV4, one step at a time (0 Base, 1 the design-C Safe on Monad).
        case 'POST migrate-v4/prepare':
          return json(200, await op.prepareMigrateV4(ctx, parse()))
        case 'POST migrate-v4':
          return json(200, await op.submitMigrateV4(ctx, parse()))
        case 'POST migrate-v4/status':
          return json(200, op.migrateV4Status(ctx))
        // otto/mamoru#428 (spec 014): step 1 of leaving Monad on a design-C Safe; signed and settled as a Stop.
        case 'POST return-home/prepare':
          return json(200, await op.prepareReturnHome(ctx, parse()))
        case 'POST return-home':
          return json(200, await taken((b) => op.submit(ctx, 'stop', b)))
        // Spec 014 (Monad): where this Safe stands on its way out, asked by the Base operator for its "What's new" view.
        case 'POST return-home/status':
          return json(200, await op.returnHomeStatus(ctx, parse()))
        // Spec 014 RH-07: the owner sale before a return home, on a Safe whose engine cannot sell; signed and settled as a transfer.
        case 'POST monad-sell/prepare':
          return json(200, await op.prepareMonadSell(ctx))
        case 'POST monad-sell':
          return json(200, await taken((b) => op.submitMonadSell(ctx, b)))
        // Spec 014 RH-11 (Base): the account's fence, asked by the Worker before the Monad operator prepares the return home.
        case 'POST return-home/fence':
          return json(200, await op.returnHomeFence(ctx))
        // otto/mamoru#278: a V4 remote Safe's return home, asked by its home account's operator.
        case 'POST release':
          return json(200, await op.requestRelease(ctx, parse()))
        case 'POST release/status':
          return json(200, await op.releaseStatus(ctx, parse()))
        case 'POST release/cancel':
          return json(200, await op.cancelRelease(ctx, parse()))
        // otto/mamoru#293: an account created on V4 (setup mode): its session key before it exists, then its start.
        case 'POST one-auth-key':
          return json(200, await op.oneAuthKey(ctx))
        case 'POST one-auth-start':
          return json(200, await op.startOneAuth(ctx))
        case 'POST bridge-out/prepare':
          return json(200, await bridge().prepare(ctx))
        case 'POST bridge-out':
          return json(200, await moved((b) => bridge().submit(ctx, b)))
        case 'GET bridge-out':
          return json(200, await bridge().status(ctx))
        case 'POST eth-convert/prepare':
          return json(200, await bridge().prepareConvert(ctx))
        case 'POST eth-convert':
          return json(200, await moved((b) => bridge().submitConvert(ctx, b)))
        // otto/mamoru#309 (b): the account's own Safe on Ethereum gets its V4 sibling session (one owner Safe tx there).
        case 'POST ethereum-sibling/prepare':
          return json(200, await bridge().prepareSibling(ctx))
        case 'POST ethereum-sibling':
          return json(200, await moved((b) => bridge().submitSibling(ctx, b)))
        case 'GET ethereum-sibling':
          return json(200, bridge().siblingView(ctx.accountKey, ctx))
        // otto/mamoru#251: the Base operator asks the operator of the account's own Safe on this chain for its session
        // key, then to provision that Safe once the owner's Base approval has landed (remote-peer.ts).
        case 'POST remote-key':
          return json(200, op.remoteKey(ctx))
        case 'POST provision':
          return json(200, await op.provision(ctx, parse()))
        // otto/mamoru#507: a backup owner on the account's Safe (addOwnerWithThreshold(backup, 1), signed by the passkey).
        case 'POST backup-owner/prepare':
          return json(200, await op.prepareBackupOwner(ctx, parse()))
        case 'POST backup-owner':
          return json(200, await op.submitBackupOwner(ctx, parse()))
        // otto/mamoru#512: the recovery file as guardian of the recovery module, and the passkey's cancel.
        case 'GET guardian':
          return json(200, await op.guardianStatus(ctx))
        // otto/mamoru#613: the guardians on every Safe of the account, and what the home's operator asks this one of its own.
        case 'GET guardian/safes':
          return json(200, await op.guardianSafes(ctx))
        case 'POST guardian-safe':
          return json(200, await op.guardianSafeHere(ctx, parse()))
        case 'POST guardian/prepare':
          return json(200, await op.prepareGuardian(ctx, parse()))
        case 'POST guardian':
          return json(200, await op.submitGuardian(ctx, parse()))
        // otto/mamoru#594: the passkey removes the recovery file.
        case 'POST guardian/remove/prepare':
          return json(200, await op.prepareGuardianRemove(ctx, parse()))
        case 'POST guardian/remove':
          return json(200, await op.submitGuardianRemove(ctx, parse()))
        case 'POST guardian/cancel/prepare':
          return json(200, await op.prepareCancelRecovery(ctx, parse()))
        case 'POST guardian/cancel':
          return json(200, await op.submitCancelRecovery(ctx, parse()))
        case 'POST guardian/close/prepare':
          return json(200, await op.prepareCloseRecovery(ctx, parse()))
        case 'POST guardian/close':
          return json(200, await op.submitCloseRecovery(ctx, parse()))
        // otto/mamoru#508: the recovery guardian of the account's V4 remote: the Worker asks the home's operator, which asks
        // the remote's operator (remote-guardian/*) to plan it, keep the passkey's signature for the deploy, or send it.
        case 'POST guardian/remote/prepare':
          return json(200, await op.prepareRemoteGuardianFor(ctx))
        case 'POST guardian/remote':
          return json(200, await op.submitRemoteGuardianFor(ctx, parse()))
        case 'POST remote-guardian/prepare':
          return json(200, await op.prepareRemoteGuardianHere(ctx, parse()))
        case 'POST remote-guardian':
          return json(200, await op.submitRemoteGuardianHere(ctx, parse()))
        // otto/mamoru#497: a recovery by the recovery file (guardian) for a new passkey; no session, the Worker checked the file's request.
        case 'POST guardian-recovery/prepare':
          return json(200, await op.prepareGuardianRecovery(ctx, parse()))
        case 'POST guardian-recovery/progress':
          return json(200, op.recoveryProgress(ctx, parse()))
        case 'POST guardian-recovery':
          return json(200, await op.requestGuardianRecovery(ctx, parse()))
        // otto/mamoru#613 (spec 018 RC-20 to RC-23): the recovery of every Safe, asked by the Worker of the home's operator, and what that one asks here.
        case 'POST guardian-recovery/targets':
          return json(200, await op.recoveryTargets(ctx, parse()))
        case 'POST guardian-recovery/start':
          return json(200, await op.startRecovery(ctx, parse()))
        case 'POST recovery-safe':
          return json(200, await op.recoverySafeHere(ctx, parse()))
        case 'POST recovery-stage':
          return json(200, await op.stageRecoveryHere(ctx, parse()))
        case 'POST guardian-recovery/alone':
          return json(200, await op.recoveryAlone(ctx, parse()))
        case 'POST guardian-recovery/alone/start':
          return json(200, await op.startRecoveryAlone(ctx, parse()))
        case 'POST recovery-alone':
          return json(200, await op.recoveryAloneHere(ctx, parse()))
        case 'POST recovery-decide':
          return json(200, await op.decideRecoveryHere(ctx, parse()))
        case 'POST recovery-stands':
          return json(200, op.recoveryStandsHere(ctx, parse()))
        // otto/mamoru#348 (A1): the home's operator asks this one to prove the account's V4 remote Safe here ready to its home.
        case 'POST remote-announce':
          return json(200, await op.announceRemote(ctx, parse()))
        default:
          return json(405, { error: 'method not allowed' })
      }
    } catch (e) {
      // HttpError's own message is always one of the fixed, operator-authored strings in
      // operator.ts's SAFE_ERROR_MESSAGE table (or static/safe-dynamic text audited there) —
      // never a raw caught exception's message — so it is safe to return as-is here. Anything
      // that is NOT an HttpError is an unexpected failure: redact it to the journal, never to the client.
      if (e instanceof HttpError) return json(e.status, { error: e.message, code: e.code, ...(e.txHash ? { txHash: e.txHash } : {}) })
      logErr(`[http] ${route}:`, e)
      return json(500, { error: 'the operator hit an unexpected error handling this request', code: 'OPERATOR_ERROR' })
    }
  }
}
