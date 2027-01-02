import type { OpView } from '@mamoru/domain'
import { formatAmount, shortHex } from './format.ts'
import { leftAt } from './kept.ts'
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

/** otto/mamoru#682: what is said of a withdrawal until it is confirmed. */
export const ON_ITS_WAY = 'On its way'
export const STRATEGY_FAILED = 'Your new strategy did not go through.'
/** What Home and the dialog say of one that went out and did not go through: that the money did not leave, or that Mamoru goes on. It may be read late, so it says nothing of what the account has now. */
export const failedLine = (op: OpView): string =>
  op.kind === 'transfer'
    ? `Your withdrawal${op.amountUsdc ? ` of ${takenOut(op)}` : ''} did not go through. The money stayed in your account.`
    : op.kind === 'exit'
      ? 'Mamoru did not stop.'
      : op.strategyMove
        ? STRATEGY_FAILED
        : `${opLine(op)}.`

/** What a withdrawal takes out: "50.00 USDC". */
export const takenOut = (op: Pick<OpView, 'amountUsdc' | 'asset'>): string =>
  !op.amountUsdc ? 'USDC' : op.asset && op.asset !== 'USDC' ? `$${usd(op.amountUsdc)} as ${op.asset}` : `${usd(op.amountUsdc)} USDC`

function withdrewLine(op: OpView): string {
  const to = op.amountUsdc && op.to ? ` to ${shortHex(op.to)}` : ''
  // otto/mamoru#371: Mamoru's yield fee paid in the same withdrawal, on top of what was sent.
  const fee = op.amountUsdc && op.feeUsdc && BigInt(op.feeUsdc) > 0n ? ` · Mamoru fee ${usd(op.feeUsdc)} USDC` : ''
  return `Withdrew ${takenOut(op)}${to}${fee}`
}

/** What the sheet of a withdrawal says from its signature on. */
export const withdrawalLine = (op: OpView): string => (op.state === 'failed' ? failedLine(op) : op.state === 'confirmed' ? `Withdrew ${takenOut(op)}.` : `${takenOut(op)} on its way.`)

/**
 * An approval that was prepared and that nobody signed, as the operator once kept them. One that names its approval was signed (otto/mamoru#680): the
 * operator keeps it from before it sends it, and for a second or two with no transaction.
 */
export const neverSigned = (o: OpView): boolean => o.state === 'proposed' && o.code !== 'ARMED' && !o.txHash && o.prepareId == null

/** When an approval was prepared, by Mamoru's clock: its id begins with it (apps/mamoru-operator/src/approvals.ts). Null for the ids of before. */
export const preparedAt = (id: string | null | undefined): number | null => (id && /^[0-9a-f]{44}$/.test(id) ? Number.parseInt(id.slice(0, 12), 16) : null)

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
      // otto/mamoru#618: the transaction of a strategy is one too. While it goes on, the change is the line.
      if (op.strategyMove && failed) return '70 / 30 did not go through'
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
      return done ? withdrewLine(op) : `Withdrawal of ${takenOut(op)}`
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
 *
 * otto/mamoru#682: a withdrawal that failed is not superseded by one that was approved before that, nor by one of another amount: it is another
 * one, and its money is back. `owed`: a failure that is still to be said, whatever came after it.
 */
export function historyOps(ops: OpView[], owed: (op: OpView) => boolean = () => false): OpView[] {
  const sorted = [...ops].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const seen = new Set<OpView['kind']>()
  return sorted.filter((op) => {
    if (!owner(op)) return op.state === 'confirmed' || op.state === 'submitted'
    const latest = !seen.has(op.kind)
    seen.add(op.kind)
    if (op.state !== 'failed') return true
    return !INTERNAL_FAILURES.has(op.code ?? '') && (latest || owed(op) || (op.kind === 'transfer' && !madeAgain(op, ops.filter((o) => o.amountUsdc === op.amountUsdc && (o.asset ?? 'USDC') === (op.asset ?? 'USDC')))))
  })
}
/** The send order of an owner operation ("own-12-transfer" is 12); null for an engine row or a deposit. */
export function ownSeq(opId: string): number | null {
  const m = /^own-(\d+)-/.exec(opId)
  return m ? Number(m[1]) : null
}
/** The owner's operations of its kind that came after `op`. */
export const laterOnes = (op: OpView, ops: readonly OpView[]): OpView[] => ops.filter((o) => o.kind === op.kind && !neverSigned(o) && (ownSeq(o.opId) ?? -1) > (ownSeq(op.opId) ?? Infinity))
/** Whether another one of its kind was prepared after `op` failed. One that does not say when it was prepared counts as such. */
export const madeAgain = (op: OpView, ops: readonly OpView[]): boolean => laterOnes(op, ops).some((o) => (preparedAt(o.prepareId) ?? Infinity) > Date.parse(op.updatedAt))
/**
 * What failed and is still to be approved again: the owner's last one of its kind, by the order they were sent and never by when their state last
 * changed: one with no number has no place in it, and is none. Each withdrawal is another one, unless it was approved because this one failed.
 * `owed`: one that is still to be said, whatever came after it.
 */
export const toDoAgain = (op: OpView, ops: readonly OpView[], owed: (op: OpView) => boolean = () => false): boolean =>
  needsRetry(op) && ((ownSeq(op.opId) !== null && !laterOnes(op, ops).length) || (op.kind === 'transfer' && (owed(op) || !madeAgain(op, ops))))

export const TERMINAL = new Set<OpView['state']>(['confirmed', 'failed'])

/** One of the owner's that nobody saw move in this long is not waited for any more. */
export const OPEN_MS = 30 * 60_000
/** When it last moved: by its operation, and not before it left from here. */
const movedAt = (o: OpView): number => Math.max(leftAt.get(o.prepareId ?? '')?.at ?? 0, Date.parse(o.updatedAt))
/**
 * Signed, and not over as far as anybody knows. An operator that starts again says what came of those it had, but not of one that it took more
 * than a day before (apps/mamoru-operator/src/operator.ts start): without an end that one would be on its way for ever. Start that waits for money has none.
 */
export const underWay = (o: OpView, now: number = Date.now()): boolean =>
  !TERMINAL.has(o.state) && !neverSigned(o) && (!owner(o) || o.code === 'ARMED' || now - movedAt(o) < OPEN_MS)

/** True when the latest activation is armed or running (not failed). */
export function activationLive(ops: OpView[]): boolean {
  const last = [...ops].filter((o) => o.kind === 'activate' && !neverSigned(o)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  return last !== undefined && (last.state === 'confirmed' || underWay(last))
}

/** An approval of Start that waits for the money to be there, with no end of its own. */
export const waitsForMoney = (ops: readonly OpView[]): boolean => ops.some((o) => o.kind === 'activate' && o.code === 'ARMED' && underWay(o))

/** What the account was last stopped by: its Stop, or, for one that Mamoru did not see, the Start that it ended. */
export const stoppedBy = (ops: readonly OpView[]): string | null =>
  ops.filter((o) => (o.kind === 'exit' || o.kind === 'activate') && o.state === 'confirmed').sort((a, b) => (ownSeq(b.opId) ?? -1) - (ownSeq(a.opId) ?? -1))[0]?.opId ?? null

/** The account ran before and was stopped: a confirmed activation exists. */
export function everStarted(ops: OpView[]): boolean {
  return ops.some((o) => owner(o) && o.kind === 'activate' && o.state === 'confirmed')
}
