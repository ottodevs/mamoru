import type { OpView } from '@mamoru/domain'
import { formatAmount, shortHex } from './format.ts'
import { usd, usdPlain } from './money.ts'
import { stepOf } from './moves.ts'
import { bridgeLine, chainLabel, pairLabel, poolChainId, vaultName } from './positions.ts'

const owner = (op: OpView) => op.opId.startsWith('own-')
/** "USDC/cbBTC": the pool's pair, no spaces, matching the style history lines used before pools were tagged. */
const pair = (pool: string) => pairLabel(pool).replace(/ /g, '')
/** Engine op kind: the row's `step`, or the opId suffix (eng-…-enter_swap) on older rows; null for an owner op. */
const engineKind = (op: OpView) => (owner(op) ? null : stepOf(op))

/** Failures that only mean another op took over (a newer approval, a stop): nothing for the user to do. */
const INTERNAL_FAILURES = new Set(['ARMED_SUPERSEDED', 'STOPPED', 'ALREADY_ACTIVE'])

/** Start refused because the deposit was over the cap. CAP_EXCEEDED is what operators before DEPOSIT_OVER_CAP stored. */
export function overCapRefusal(op: OpView): boolean {
  return op.kind === 'activate' && op.state === 'failed' && (op.code === 'DEPOSIT_OVER_CAP' || op.code === 'CAP_EXCEEDED')
}

/** An owner action that failed after the passkey signed it: the user approves it again. An over-cap refusal is not one: approving again cannot help. */
export function needsRetry(op: OpView): boolean {
  return owner(op) && op.state === 'failed' && !overCapRefusal(op)
}

function withdrewLine(op: OpView, done: boolean): string {
  const verb = done ? 'Withdrew' : 'Withdrawing'
  if (!op.amountUsdc) return `${verb} USDC`
  const to = op.to ? ` to ${shortHex(op.to)}` : ''
  // otto/mamoru#371: Mamoru's yield fee paid in the same withdrawal, on top of what was sent.
  const fee = op.feeUsdc && BigInt(op.feeUsdc) > 0n ? ` · Mamoru fee ${usd(op.feeUsdc)} USDC` : ''
  // otto/mamoru#326: network fees Mamoru had advanced, paid back in the same withdrawal.
  const gas = op.gasPaybackUsdc && BigInt(op.gasPaybackUsdc) > 0n ? ` · Network fees ${usd(op.gasPaybackUsdc)} USDC` : ''
  return op.asset && op.asset !== 'USDC' ? `${verb} $${usd(op.amountUsdc)} as ${op.asset}${to}${fee}${gas}` : `${verb} ${usd(op.amountUsdc)} USDC${to}${fee}${gas}`
}

/** One plain line per operation: what happened to the money. */
export function opLine(op: OpView): string {
  const done = op.state === 'confirmed'
  const failed = op.state === 'failed'
  switch (op.kind) {
    case 'activate':
      if (overCapRefusal(op)) {
        return op.amountUsdc && op.capUsdc ? `Start refused: ${usd(op.amountUsdc)} USDC is over the ${usdPlain(op.capUsdc)} USDC cap` : 'Start refused: the deposit was over the cap'
      }
      if (failed) return 'Start needs another approval'
      if (done) return 'Mamoru started'
      return op.code === 'ARMED' || op.state === 'proposed' ? 'Start approved' : 'Starting Mamoru'
    case 'renew':
      if (op.extend) {
        if (failed) return 'Approval needs another try'
        return done ? 'Approval extended' : 'Extending approval'
      }
      if (failed) return 'Renewal needs another approval'
      return done ? 'Approval renewed' : 'Renewing approval'
    case 'migrate-v4':
      if (failed) return 'Update needs another approval'
      return done ? 'Mamoru updated to one approval' : 'Updating Mamoru'
    case 'transfer':
      if (failed) return 'Withdrawal needs another approval'
      return withdrewLine(op, done)
    // otto/mamoru#340: USDC sent to the account from outside Mamoru. Arriving ('submitted') until its block is about
    // 10 minutes deep: on chain and counted in the balance, not yet final.
    case 'deposit': {
      const what = op.amountUsdc ? `${usd(op.amountUsdc)} USDC` : 'USDC'
      const from = op.from ? ` from ${shortHex(op.from)}` : ''
      return done ? `Added ${what}${from}` : `Arriving: ${what}${from}`
    }
    case 'exit':
      if (owner(op)) {
        if (failed) return 'Stop needs another approval'
        return done ? 'Allocation stopped' : 'Stopping allocation'
      }
      if (!op.pool) return done ? 'Closed a position' : 'Closing a position'
      return done ? `Closed ${pair(op.pool)} position` : `Closing ${pair(op.pool)} position`
    case 'enter':
      if (op.bridge) return bridgeLine(op.bridge)
      // otto/mamoru#472: a bridge-out row without its progress (older operator) is still a move between networks.
      if (engineKind(op) === 'bridge_out') {
        const chain = poolChainId(op.pool)
        const what = `${op.amountIn ? `${usd(op.amountIn)} USDC` : 'USDC'} to ${chain ? chainLabel(chain) : 'another network'}`
        return done ? `Moved ${what}` : `Moving ${what}`
      }
      // otto/mamoru#472 (regression of #393): the Stable vault and savings, never a pool's "Opened … position".
      if (engineKind(op) === 'vault_deposit') {
        const what = op.amountIn ? `${usd(op.amountIn)} USDC` : 'USDC'
        if (op.savings) return done ? `Sent ${what} to savings` : `Sending ${what} to savings`
        return done ? `Deposited ${what} into ${vaultName(op.pool)}` : `Depositing ${what} into ${vaultName(op.pool)}`
      }
      if (engineKind(op) === 'enter_swap') {
        if (!op.tokenIn || !op.tokenOut) return done ? 'Swapped' : 'Swapping'
        const from = op.amountIn ? formatAmount(op.amountIn, op.tokenIn) : op.tokenIn
        return done ? `Swapped ${from} to ${op.tokenOut}` : `Swapping ${from} to ${op.tokenOut}`
      }
      // otto/mamoru#171: an entry added to the position the account already holds there, not a new one.
      if (engineKind(op) === 'increase_liquidity') {
        if (!op.pool) return done ? 'Added to a position' : 'Adding to a position'
        return done ? `Added to ${pair(op.pool)} position` : `Adding to ${pair(op.pool)} position`
      }
      if (!op.pool) return done ? 'Opened a position' : 'Opening a position'
      return done ? `Opened ${pair(op.pool)} position` : `Opening ${pair(op.pool)} position`
    case 'reduce': {
      // otto/mamoru#472: `amountIn` is shares; `amountOut` the USDC they were worth (absent on older rows).
      if (engineKind(op) === 'vault_redeem') {
        const what = op.amountOut ? `${usd(op.amountOut)} USDC` : 'USDC'
        return done ? `Took ${what} out of ${vaultName(op.pool)}` : `Taking ${what} out of ${vaultName(op.pool)}`
      }
      // otto/mamoru#472: a convert on its own swaps tokens back to USDC; it never read as a rebalance.
      if (engineKind(op) === 'convert') {
        const of = op.pool ? ` ${pair(op.pool)}` : ''
        return done ? `Converted${of} tokens to USDC` : `Converting${of} tokens to USDC`
      }
      if (engineKind(op) === 'harvest') {
        const where = op.pool ? ` from ${pair(op.pool)}` : ''
        if (op.convert) return done ? `Collected fees${where}, converted ${op.convert} to USDC` : `Collecting fees${where}, converting ${op.convert} to USDC`
        return done ? `Collected fees${where}` : `Collecting fees${where}`
      }
      // otto/mamoru#219: a range move's close and a trim of an over-weight bucket used to share "Rebalanced".
      if (engineKind(op) === 'rerange') {
        const out = op.why === 'out' ? ' out-of-range' : ''
        if (op.why === 'merge' && op.pool) return done ? `Closed the second ${pair(op.pool)} position to merge it` : `Closing the second ${pair(op.pool)} position to merge it`
        if (!op.pool) return done ? 'Closed a position to move its range' : 'Closing a position to move its range'
        return done ? `Closed${out} ${pair(op.pool)} position to move its range` : `Closing${out} ${pair(op.pool)} position to move its range`
      }
      if (engineKind(op) === 'reduce') {
        if (!op.pool) return done ? 'Trimmed a position back to your mix' : 'Trimming a position back to your mix'
        return done ? `Trimmed ${pair(op.pool)} position back to your mix` : `Trimming ${pair(op.pool)} position back to your mix`
      }
      if (!op.pool) return done ? 'Rebalanced' : 'Rebalancing'
      return done ? `Rebalanced ${pair(op.pool)}` : `Rebalancing ${pair(op.pool)}`
    }
  }
}

export function opTone(op: OpView): 'done' | 'pending' | 'retry' {
  return op.state === 'failed' ? 'retry' : op.state === 'confirmed' ? 'done' : 'pending'
}

/**
 * What the history shows: confirmed actions, owner actions in flight, engine actions on chain, and an owner
 * failure only while it is the latest of its kind. Engine attempts that failed and superseded failures stay hidden.
 *
 * otto/mamoru#131 asked whether this ever shows genuine duplicates (retries, a top-up into a bucket that
 * already has a position). It does not, by design: a retried failure is already collapsed server-side
 * (`collapseFailed` in the operator, by kind+code, before it ever reaches here), and a top-up mints a second,
 * real position (its own tokenId) rather than reusing the first one, so two rows for two deposits is correct,
 * not a duplicate. The one known way a stale row can linger — an engine op left `submitted` across an operator
 * restart that the next run does not reconcile — is tracked separately (otto/mamoru#124, engine op restart
 * reconciliation) and is not something this function can tell apart from a real pending op with the fields it has.
 */
export function historyOps(ops: OpView[]): OpView[] {
  const sorted = [...ops].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const seen = new Set<OpView['kind']>()
  return sorted.filter((op) => {
    if (!owner(op)) return op.state === 'confirmed' || op.state === 'submitted'
    const latest = !seen.has(op.kind)
    seen.add(op.kind)
    if (op.state !== 'failed') return true
    return latest && !INTERNAL_FAILURES.has(op.code ?? '')
  })
}

export const TERMINAL = new Set<OpView['state']>(['confirmed', 'failed'])

/** True when the latest activation is armed or running (not failed). */
export function activationLive(ops: OpView[]): boolean {
  // Unsigned prepares (proposed, not armed, no tx) do not count.
  const last = [...ops].filter((o) => o.kind === 'activate' && !(o.state === 'proposed' && o.code !== 'ARMED' && !o.txHash)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  return last !== undefined && last.state !== 'failed'
}

/** The account ran before and was stopped: a confirmed activation exists. */
export function everStarted(ops: OpView[]): boolean {
  return ops.some((o) => owner(o) && o.kind === 'activate' && o.state === 'confirmed')
}
