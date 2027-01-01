// otto/mamoru#521 (Ot, 3 Dec): a signed-in account with nothing in it opens on the deposit, not on a dashboard of zeros
// and n/a. Behind the /ops flag deposit_first_empty. The deposit itself is the Add capital flow (DepositDetails): the
// same network, token, address, wallet send and cap; nothing here moves money or reads anything new.
import { Link } from '@tanstack/react-router'
import type { EmptyAccount } from '../lib/empty-account.ts'
import { usdPlain } from '../lib/money.ts'
import { DepositDetails, type StartCostOf } from '../routes/add-money.tsx'
import '../deposit-first.css'

export const depositFirstCopy = {
  neverTitle: 'Add capital to start',
  neverSub: 'Your account is ready. Send it USDC on Base.',
  withdrawnTitle: 'Your account is empty',
  withdrawnSub: 'Everything was withdrawn. Send USDC on Base to start again.',
  minimum: (min: bigint) => `Mamoru starts from ${usdPlain(min)} USDC.`,
  afterTitle: 'After your deposit',
  afterArrive: 'Your USDC shows here once it lands on Base.',
  afterApprove: 'Mamoru starts after one approval with your passkey.',
  afterRunning: 'Mamoru puts it to work.',
  afterFollow: 'Follow every move in Positions and History.',
  history: 'Your past activity stays in History.',
  historyLink: 'See history',
  example: 'View example account',
  positionsNever: 'No positions yet. Mamoru opens them after your first deposit.',
  positionsWithdrawn: 'No positions. Mamoru opens them again after your next deposit.',
  historyNever: 'Nothing here yet. Your deposit will be the first entry.',
  toDeposit: 'Add capital',
}

/** Portfolio when the account is empty: the deposit up front, what happens after it, and the way to an example. */
export function DepositFirst({ kind, address, capUsdc, minUsdc, start, active, onConfirmed, onExample }: { start?: StartCostOf; kind: NonNullable<EmptyAccount>; address: string; capUsdc?: string; minUsdc: bigint | null; /** The engine already runs for this account: no approval to come. */ active: boolean; onConfirmed: () => void; onExample?: (() => void) | null }) {
  const c = depositFirstCopy
  return (
    <section className="df" data-testid="deposit-first" data-kind={kind} aria-labelledby="df-title">
      <div className="df-head">
        <h2 id="df-title">{kind === 'never' ? c.neverTitle : c.withdrawnTitle}</h2>
        <p className="df-sub">
          {kind === 'never' ? c.neverSub : c.withdrawnSub}
          {minUsdc !== null ? ` ${c.minimum(minUsdc)}` : ''}
        </p>
      </div>
      <div className="df-body">
        <DepositDetails address={address} capUsdc={capUsdc} start={{ startCostUsdc: start?.startCostUsdc, startReserveUsdc: start?.startReserveUsdc }} onConfirmed={onConfirmed} />
        <div className="df-after" data-testid="deposit-after">
          <p className="df-k">{c.afterTitle}</p>
          <ol>
            <li>{c.afterArrive}</li>
            <li>{active ? c.afterRunning : c.afterApprove}</li>
            <li>{c.afterFollow}</li>
          </ol>
        </div>
      </div>
      {onExample || kind === 'withdrawn' ? (
      <div className="df-foot">
        {onExample ? (
          <button type="button" className="tr-btn" onClick={onExample} data-testid="view-example">
            {c.example}
          </button>
        ) : null}
        {kind === 'withdrawn' ? (
          <p className="df-hist">
            {c.history}{' '}
            <Link to="/history" data-testid="df-history">
              {c.historyLink}
            </Link>
          </p>
        ) : null}
      </div>
      ) : null}
    </section>
  )
}

/** Positions and History when the account is empty: one line, and the way back to the deposit on Portfolio. */
export function EmptyPointer({ line, testid, onAdd }: { line: string; testid: string; /** Runs before the way back to Portfolio (the example closes there). */ onAdd?: () => void }) {
  return (
    <section className="df-pointer" data-testid={testid}>
      <p>{line}</p>
      <Link to="/" className="tr-btn dark" data-testid={`${testid}-add`} onClick={onAdd}>
        {depositFirstCopy.toDeposit}
      </Link>
    </section>
  )
}
