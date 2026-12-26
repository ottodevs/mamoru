import type { OpView } from '@mamoru/domain'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { shortHex } from '../lib/format.ts'
import { feesOf, gasLabel, gasOf, moveLine, moveReason, moveState, rangeLabel, small, stepLine, type Move } from '../lib/moves.ts'
import { opLine } from '../lib/ops.ts'
import { isVault, pairLabel, vaultName } from '../lib/positions.ts'
import { localTime } from '../lib/time.ts'
import { tierCopy, withdrawSteps } from '../lib/withdraw-tiers.ts'
import { useChain } from '../lib/chain.tsx'
import { useMaskText } from '../lib/mask.ts'
import { useScrollLock } from '../lib/scroll-lock.ts'
import { BasescanLink } from './ui.tsx'

/**
 * otto/mamoru#219: the detail of one history entry, as a side sheet on a wide screen and a bottom drawer on a
 * phone (the /ops console's account drawer is the reference). Native <dialog>: Escape and a backdrop tap close it,
 * focus starts on the title and returns to the row that opened it.
 */
export function Sheet({ open, onClose, kicker, title, children }: { open: boolean; onClose: () => void; kicker: string; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const titleId = useId()
  // otto/mamoru#546: navigating away (browser Back) closes it, so no hold outlives a visible drawer.
  useScrollLock(open, onClose)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      d.showModal?.()
      titleRef.current?.focus({ preventScroll: true })
    }
    if (!open && d.open) d.close()
  }, [open])
  return (
    <dialog
      ref={ref}
      className="drawer"
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose()
      }}
    >
      {open ? (
        <div className="drawer-in">
          <span className="drawer-grip" aria-hidden="true" />
          <header className="flex items-start justify-between gap-4">
            <div className="grid gap-1">
              <span className="font-mono text-[0.72rem] uppercase tracking-[0.06em] text-emerald">{kicker}</span>
              <h2 id={titleId} ref={titleRef} tabIndex={-1} className="title heavy xfer-title">
                {title}
              </h2>
            </div>
            <button type="button" className="xfer-close" onClick={onClose} aria-label="Close">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M3 3l8 8M11 3l-8 8" />
              </svg>
            </button>
          </header>
          {children}
        </div>
      ) : null}
    </dialog>
  )
}

/** `money`: the value is an amount of the owner's money, so it follows the masked total (otto/mamoru#486). */
function Fact({ label, value, note, money = false }: { label: string; value: string; note?: string; money?: boolean }) {
  const maskText = useMaskText()
  return (
    <div className="drawer-fact">
      <dt>{label}</dt>
      <dd>
        {money ? maskText(value) : value}
        {note ? <span className="block font-serif text-[0.8rem] text-muted">{note}</span> : null}
      </dd>
    </div>
  )
}

function TxLink({ op }: { op: OpView }) {
  if (!op.txHash) return <span className="text-[0.8rem] text-stone">Not on chain yet</span>
  return (
    <span className="flex items-center gap-1 font-mono text-[0.8rem] text-emerald">
      {shortHex(op.txHash)}
      <BasescanLink tx={op.txHash} />
    </span>
  )
}

// otto/mamoru#569: `discarded` is never served to the owner (GET /ops leaves it out); it reads as a failure if it ever is.
const STATE: Record<OpView['state'], string> = { proposed: 'Prepared', submitted: 'Sent', confirmed: 'Done', failed: 'Did not go through', discarded: 'Did not go through' }

/** A range move: why, what it cost, what the closed range earned, old → new range, and each transaction. */
export function MoveDetail({ move }: { move: Move }) {
  const maskText = useMaskText()
  const native = useChain().native
  const gas = gasOf(move.ops)
  const fees = feesOf(move.close)
  const from = rangeLabel(move.pool, move.close.tickLower, move.close.tickUpper)
  const to = move.open ? rangeLabel(move.pool, move.open.tickLower, move.open.tickUpper) : null
  const state = moveState(move)
  // otto/mamoru#517 (5, mock v26c): History says only "3 steps"; the steps are here, first, "1 of 3" with what each did
  // and its transaction, then what the move cost and earned.
  const total = move.ops.length + (move.open ? 0 : 1)
  return (
    <div className="grid gap-5">
      <p className="m-0 text-[1rem] leading-[1.55]">{moveReason(move.why)}</p>
      <section className="grid gap-2" aria-label="Steps">
        <ol className="m-0 grid list-none gap-0 p-0 move-steps" data-testid="move-steps">
          {move.ops.map((op, i) => {
            const g = gasOf([op])
            return (
              <li key={op.opId} className="drawer-step">
                <span className="drawer-step-n">
                  {i + 1} of {total}
                </span>
                <div className="grid gap-[0.15rem]">
                  <span className={op.state === 'confirmed' ? undefined : 'text-stone'}>{maskText(stepLine(op, move.why))}</span>
                  <span className="text-[0.8rem] text-muted">
                    <time dateTime={op.updatedAt}>{localTime(op.updatedAt)}</time>
                    {op.state === 'confirmed' ? '' : ` · ${STATE[op.state]}`}
                    {g ? ` · gas ${maskText(gasLabel(g, native))}` : ''}
                  </span>
                </div>
                <TxLink op={op} />
              </li>
            )
          })}
          {move.open ? null : (
            <li className="drawer-step text-stone">
              <span className="drawer-step-n">
                {total} of {total}
              </span>
              <span>Open a position in range</span>
              <span />
            </li>
          )}
        </ol>
        {state === 'done' ? <p className="m-0 text-[0.8rem] text-muted" data-testid="move-steps-foot">{`Done in ${total} steps. Each step has its own transaction.`}</p> : null}
      </section>
      <dl className="drawer-facts">
        <Fact label="Status" value={state === 'done' ? 'Done' : state === 'stalled' ? 'Not reopened yet' : 'In progress'} note={state === 'stalled' ? 'The tokens are back in this account. Mamoru places them again on a later review.' : undefined} />
        {gas ? <Fact money label="Network fees" value={gasLabel(gas, native)} note={`${gas.count} transaction${gas.count === 1 ? '' : 's'}, paid from this account`} /> : <Fact label="Network fees" value="Not read yet" />}
        {fees !== null ? <Fact money label="Earned by the closed range" value={`${small(fees)} USDC`} note="Fees collected when it closed" /> : null}
        {from ? <Fact label="Previous range" value={from} /> : null}
        {to ? <Fact label="New range" value={to} /> : null}
      </dl>
    </div>
  )
}

/** Any other entry: what happened, when, its cost and its transaction. */
export function OpDetail({ op }: { op: OpView }) {
  const native = useChain().native
  const gas = gasOf([op])
  const fees = feesOf(op)
  const range = rangeLabel(op.pool, op.tickLower, op.tickUpper)
  const maskText = useMaskText()
  // otto/mamoru#202: a withdrawal that named a tier lists its steps first, each with the one transaction they share.
  const steps = op.kind === 'transfer' && op.tier && op.state !== 'failed' && (op.unwind?.length || op.swapBack?.length) ? withdrawSteps(op) : null
  return (
    <div className="grid gap-5">
      {steps ? (
        <section className="grid gap-2" aria-label="Steps">
          <ol className="m-0 grid list-none gap-0 p-0 move-steps" data-testid="withdraw-steps">
            {steps.map((x, i) => (
              <li key={x.text} className="drawer-step">
                <span className="drawer-step-n">
                  {i + 1} of {steps.length}
                </span>
                <span className={x.state === 'done' ? undefined : 'text-stone'}>{maskText(x.text)}</span>
                <TxLink op={op} />
              </li>
            ))}
          </ol>
          <p className="m-0 text-[0.8rem] text-muted">{tierCopy.oneTx}</p>
        </section>
      ) : null}
      <dl className="drawer-facts">
        <Fact label="When" value={localTime(op.updatedAt)} />
        <Fact label="Status" value={STATE[op.state]} />
        {/* otto/mamoru#472: a vault is not a pool; its name, never the default pair. */}
        {isVault(op.pool) ? <Fact label="Vault" value={vaultName(op.pool)} /> : op.pool ? <Fact label="Pool" value={pairLabel(op.pool)} /> : null}
        {range ? <Fact label="Range" value={range} /> : null}
        {gas ? <Fact money label="Network fees" value={gasLabel(gas, native)} /> : null}
        {fees !== null && fees > 0n ? <Fact money label="Fees collected" value={`${small(fees)} USDC`} /> : null}
      </dl>
      <div className="flex items-center justify-between gap-3 border-t border-wash pt-3">
        <span className="text-[0.85rem] text-muted">Transaction</span>
        <TxLink op={op} />
      </div>
    </div>
  )
}

/** Title and kicker of the sheet for an entry. */
export function detailHead(e: { type: 'op'; op: OpView } | { type: 'move'; move: Move }): { kicker: string; title: string } {
  if (e.type === 'move') return { kicker: 'Range move', title: moveLine(e.move) }
  return { kicker: 'Activity', title: opLine(e.op) }
}
