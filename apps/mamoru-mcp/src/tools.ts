import { McpServer } from '@modelcontextprotocol/server'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { AGENT_READS, cleanText, parseWithdrawAmount, type AgentCall, type AgentPrincipal, type AgentRead, type AgentScope, type CallOutcome } from '@mamoru/agent-contract'
import type { Env } from './env.ts'
import { takeCall } from './limits.ts'
import { mapActivity, mapEarnings, mapPositions, mapSummary, units, withdrawableUnits } from './map.ts'

/** Everything a tool call needs, built per HTTP request from the verified token; never from tool arguments (R7). */
export type CallSession = {
  env: Env
  principal: AgentPrincipal
  /** The access token's scopes (a refresh can narrow them below the grant's). */
  tokenScopes: readonly string[]
  record: (row: AgentCall) => void
  /** Deletes this grant's OAuth state once the app says it is no longer alive. */
  forget: () => Promise<void>
  waitUntil: (p: Promise<unknown>) => void
}

// ---------- grantAlive, cached 60 s per isolate (true results only) ----------

const ALIVE_TTL_MS = 60_000
const aliveUntil = new Map<string, number>()

async function grantAlive(s: CallSession): Promise<boolean> {
  const now = Date.now()
  const key = `${s.principal.env}:${s.principal.grantId}`
  const until = aliveUntil.get(key)
  if (until !== undefined && until > now) return true
  const alive = (await s.env.APP.grantAlive(s.principal.grantId, s.principal.env)) === true
  if (alive) {
    if (aliveUntil.size > 10_000) aliveUntil.clear()
    aliveUntil.set(key, now + ALIVE_TTL_MS)
  } else aliveUntil.delete(key)
  return alive
}

/** Tests only. */
export function resetAliveCache(): void {
  aliveUntil.clear()
}

// ---------- the call wrapper: scope, limits, grant, audit ----------

class ToolRefusal extends Error {
  constructor(
    readonly outcome: CallOutcome,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message)
  }
}

function errorResult(message: string, extra?: Record<string, unknown>): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }], ...(extra ? { structuredContent: extra } : {}) }
}

/** One app read for the granted account. A non-200 answer is refused or an error, never partial data. */
async function read(s: CallSession, r: AgentRead): Promise<unknown> {
  const res = await s.env.APP.read(s.principal, r)
  if (res.status === 200) return res.body
  if (res.status === 401 || res.status === 403 || res.status === 404) throw new ToolRefusal('refused', 'Mamoru refused this read for this connection.')
  throw new ToolRefusal('error', 'Mamoru could not answer right now. Try again in a minute.')
}

type Ok<T> = { structured: T; text: string }

async function run<T extends Record<string, unknown>>(
  s: CallSession,
  tool: string,
  scope: AgentScope,
  args: Record<string, unknown>,
  allowed: readonly string[],
  body: () => Promise<Ok<T>>,
  amount?: string,
): Promise<CallToolResult> {
  const t0 = Date.now()
  let outcome: CallOutcome = 'error'
  try {
    // Limits first (R15): every call counts, refusals included, so a refused call cannot be repeated for free.
    const verdict = await takeCall(s.env, s.principal)
    if (!verdict.ok) {
      throw new ToolRefusal('limited', `Too many requests (${verdict.limit}). retry_after=${verdict.retryAfter}s`, {
        error: 'rate_limited',
        limit: verdict.limit,
        retry_after: verdict.retryAfter,
      })
    }
    // R7: no tool takes an account (or anything else it does not list): refused, not ignored.
    const unknown = Object.keys(args).filter((k) => !allowed.includes(k))
    if (unknown.length) throw new ToolRefusal('refused', `This tool takes no argument named ${unknown.map((k) => JSON.stringify(cleanText(k, 32))).join(', ')}.`)
    if (!s.principal.scopes.includes(scope) || !s.tokenScopes.includes(scope)) {
      throw new ToolRefusal('refused', `This connection was not given the ${scope} permission.`)
    }
    if (!(await grantAlive(s))) {
      s.waitUntil(s.forget().catch(() => {}))
      throw new ToolRefusal('refused', 'Access revoked: the owner of this Mamoru account needs to connect this agent again.', { error: 'access_revoked' })
    }
    const ok = await body()
    outcome = 'ok'
    return { content: [{ type: 'text', text: ok.text }], structuredContent: ok.structured }
  } catch (err) {
    if (err instanceof ToolRefusal) {
      outcome = err.outcome
      return errorResult(err.message, err.extra)
    }
    outcome = 'error'
    return errorResult('Mamoru could not answer right now. Try again in a minute.')
  } finally {
    s.record({ grantId: s.principal.grantId, tool, outcome, latencyMs: Date.now() - t0, ...(amount ? { amount } : {}), at: new Date().toISOString() })
  }
}

// ---------- schemas ----------

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

const dec = z.string().nullable().describe('USDC decimal string, null when not known')
const ts = z.string().nullable().describe('ISO 8601 time, null when not known')
const waiting = z.object({ bucket: z.string().nullable(), pool: z.string().nullable(), code: z.string().nullable(), amountUsdc: dec })

const summaryOut = z.object({
  accountKey: z.string(),
  totalUsdc: dec,
  complete: z.boolean().nullable(),
  chains: z.array(
    z.object({
      chainId: z.number().int().nullable(),
      name: z.string().nullable(),
      totalUsdc: dec,
      idleUsdc: dec,
      positionsUsdc: dec,
      readAt: ts,
      stale: z.boolean().nullable(),
    }),
  ),
  engine: z.object({
    state: z.enum(['working', 'waiting', 'paused', 'stopped', 'unknown']),
    step: z.string().nullable(),
    nextReviewAt: ts,
    reviewedAt: ts,
    waiting: z.array(waiting),
    approvalValidUntil: ts,
    approvalExpired: z.boolean().nullable(),
  }),
  inFlightUsdc: dec,
  updatedAt: ts,
})

const positionsOut = z.object({
  positions: z.array(
    z.object({
      chainId: z.number().int().nullable(),
      kind: z.enum(['lp', 'vault']),
      pool: z.string().nullable(),
      inRange: z.boolean().nullable(),
      valueUsdc: dec,
      range: z.object({ lowerTick: z.number().int(), upperTick: z.number().int(), currentTick: z.number().int() }).nullable(),
      tokens: z.array(z.object({ symbol: z.string().nullable(), amount: z.string().nullable(), valueUsdc: dec })),
      vault: z.object({ label: z.string().nullable(), withdrawableUsdc: dec }).nullable(),
      engineHold: z.string().nullable(),
    }),
  ),
  waiting: z.array(waiting),
  truncated: z.boolean(),
})

const window = z.object({ usdc: dec, days: z.number().int().nullable() })
const earningsOut = z.object({
  asOf: ts,
  earnedSoFarUsdc: dec,
  earnedStatus: z.enum(['complete', 'partial']).nullable(),
  notCounted: z.array(z.string()),
  accruedUsdc: dec,
  earned24hUsdc: dec,
  earnedLast7d: window,
  earnedLast30d: window,
  aprPct: z.number().nullable(),
  aprReason: z.string().nullable(),
  apr24hPct: z.number().nullable(),
  vsIdle: z
    .object({
      netUsd: z.number().nullable(),
      feesUsd: z.number().nullable(),
      priceMoveUsd: z.number().nullable(),
      costsUsd: z.number().nullable(),
      mamoruFeeUsd: z.number().nullable(),
    })
    .nullable(),
  netDepositedUsd: z.number().nullable(),
  valueUsd: z.number().nullable(),
})

const activityOut = z.object({
  ops: z.array(
    z.object({
      id: z.string().nullable(),
      kind: z.string().nullable(),
      step: z.string().nullable(),
      state: z.string().nullable(),
      code: z.string().nullable(),
      amountUsdc: dec,
      feeUsdc: dec,
      asset: z.string().nullable(),
      pool: z.string().nullable(),
      txHash: z.string().nullable(),
      block: z.number().int().nullable(),
      updatedAt: ts,
    }),
  ),
  truncated: z.boolean(),
})

const withdrawOut = z.object({
  url: z.string(),
  amountUsdc: z.string().nullable(),
  note: z.string(),
})

/**
 * No tool takes an account: the account is the grant's (R7). The schemas let unknown keys through to the handler
 * (`loose`), which refuses them inside `run`, after the limits, so a refused call still counts. A field of the wrong
 * type is still refused by the SDK before the handler runs.
 */
const noArgs = z.object({}).loose()

/** A parseWithdrawAmount string ("150.5") in USDC base units. */
function usdcOf(amount: string): bigint {
  const [whole, frac = ''] = amount.split('.')
  return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, '0'))
}

const WITHDRAW_NOTE = 'This link opens the withdraw dialog in the Mamoru app. Nothing is sent until the owner reviews it there and signs with their passkey.'

// ---------- the server ----------

export function buildServer(s: CallSession): McpServer {
  const server = new McpServer({ name: 'mamoru', version: '1.0.0' })

  server.registerTool(
    'account_summary',
    {
      title: 'Account summary',
      description: 'Balance of this Mamoru account by chain, what the engine is doing (working, waiting and why, paused) and when it was last read.',
      inputSchema: noArgs,
      outputSchema: summaryOut,
      annotations: READ_ONLY,
    },
    (args) =>
      run(s, 'account_summary', AGENT_READS.funding, args, [], async () => {
        const v = mapSummary(await read(s, 'funding'))
        const total = v.totalUsdc === null ? 'unknown' : `${v.totalUsdc} USDC`
        return {
          structured: { accountKey: s.principal.accountKey, ...v },
          text: `Balance ${total}${v.chains.length ? ` on ${v.chains.length} chain(s)` : ''}. Engine: ${v.engine.state}${v.engine.waiting.length ? `, ${v.engine.waiting.length} amount(s) waiting` : ''}.`,
        }
      }),
  )

  server.registerTool(
    'positions',
    {
      title: 'Positions',
      description: 'Each position of this Mamoru account: pool, range, in or out of range, value, and what the engine waits for.',
      inputSchema: noArgs,
      outputSchema: positionsOut,
      annotations: READ_ONLY,
    },
    (args) =>
      run(s, 'positions', AGENT_READS.funding, args, [], async () => {
        const v = mapPositions(await read(s, 'funding'))
        const inRange = v.positions.filter((p) => p.inRange === true).length
        const lp = v.positions.filter((p) => p.kind === 'lp').length
        return { structured: v, text: `${v.positions.length} position(s); ${inRange} of ${lp} pool position(s) in range.` }
      }),
  )

  server.registerTool(
    'earnings',
    {
      title: 'Earnings',
      description: 'What this Mamoru account has earned (so far, last 24 h, 7 and 30 days), its APR, and how it compares with holding idle USDC.',
      inputSchema: noArgs,
      outputSchema: earningsOut,
      annotations: READ_ONLY,
    },
    (args) =>
      run(s, 'earnings', AGENT_READS.yield, args, [], async () => {
        const [y, v] = await Promise.all([read(s, 'yield'), read(s, 'vs-idle')])
        const e = mapEarnings(y, v)
        const earned = e.earnedSoFarUsdc === null ? 'not measured yet' : `${e.earnedSoFarUsdc} USDC`
        const apr = e.aprPct === null ? 'not measured yet' : `${e.aprPct}%`
        return { structured: e, text: `Earned so far: ${earned}. APR: ${apr}.` }
      }),
  )

  server.registerTool(
    'activity',
    {
      title: 'Activity',
      description: 'Recent operations of this Mamoru account, newest first: kind, amount, transaction hash and status.',
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional().describe('How many operations, 1 to 50 (default 20)') }).loose(),
      outputSchema: activityOut,
      annotations: READ_ONLY,
    },
    (args) =>
      run(s, 'activity', AGENT_READS.ops, args, ['limit'], async () => {
        const a = mapActivity(await read(s, 'ops'), args.limit ?? 20)
        return { structured: a, text: `${a.ops.length} recent operation(s).` }
      }),
  )

  server.registerTool(
    'withdraw_link',
    {
      title: 'Withdraw link',
      description:
        'A link to the withdraw dialog of the Mamoru app, optionally with an amount in USDC filled in. It never withdraws: the owner reviews and signs in the app with their passkey.',
      inputSchema: z
        .object({ amount: z.string().max(16).optional().describe('USDC amount, more than 0, at most 2 decimals, e.g. "200" or "150.50"') })
        .loose(),
      outputSchema: withdrawOut,
      annotations: READ_ONLY,
    },
    (args) => {
      const amount = args.amount
      const parsed = amount === undefined ? null : parseWithdrawAmount(amount)
      return run(
        s,
        'withdraw_link',
        // R6: withdraw:link is part of account:read (it only builds a URL).
        'account:read',
        args,
        ['amount'],
        async () => {
          // Validated inside run, after the limits (a malformed amount still counts as a call).
          if (amount !== undefined && parsed === null) {
            throw new ToolRefusal('refused', 'The amount must be a USDC amount above 0 with at most 2 decimals, e.g. "200" or "150.50".')
          }
          if (parsed !== null) {
            // The check reads `funding`, not `dashboard`: the dashboard has no withdrawable field. It bounds the amount
            // by the money on the account's chains (withdrawableUnits); the app's withdraw dialog applies the exact
            // per-chain maximum when the owner signs. When the read does not say, the check is skipped.
            const max = withdrawableUnits(await read(s, 'funding'))
            const wanted = usdcOf(parsed)
            if (max !== null && wanted > max) {
              throw new ToolRefusal('refused', `The amount is more than this account holds (${units(max.toString(), 6)} USDC).`, {
                error: 'amount_over_balance',
                availableUsdc: units(max.toString(), 6),
              })
            }
          }
          const url = new URL('/', s.env.APP_ORIGIN)
          if (parsed !== null) url.searchParams.set('withdraw', parsed)
          return { structured: { url: url.toString(), amountUsdc: parsed, note: WITHDRAW_NOTE }, text: `${url.toString()}\n${WITHDRAW_NOTE}` }
        },
        parsed ?? undefined,
      )
    },
  )

  return server
}
