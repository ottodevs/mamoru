import type { OpView } from '@mamoru/domain'
import { txLink, useChain } from '../lib/chain.tsx'
import { shortHex } from '../lib/format.ts'
import { useMaskText } from '../lib/mask.ts'
import { tierCopy, withdrawNoteLine, withdrawSteps } from '../lib/withdraw-tiers.ts'
import { Step } from './transfer-row.tsx'

// otto/mamoru#202 (withdraw_tiers): a withdrawal the owner signed, in the notice area while it settles. Closed, one line:
// how much, where, how many steps, its state. Open, each step in the order its one transaction runs them, each with that
// transaction on the explorer once it exists. Same frame note and step list as a transfer between chains (#264).

export function WithdrawProgress({ op }: { op: OpView }) {
  const chain = useChain()
  const maskText = useMaskText()
  const steps = withdrawSteps(op)
  const href = op.txHash ? txLink(chain.chainId, op.txHash) : null
  const link = href && op.txHash ? { href, text: `${chain.explorer.name} ${shortHex(op.txHash)}` } : null
  return (
    <details className="mm-diy mm-transfer" data-testid="withdraw-progress" data-state={op.state}>
      <summary>
        <span className="text-ink">{maskText(withdrawNoteLine(op))}</span>
      </summary>
      <div className="mm-diy-body gap-3!">
        <ol className="m-0 grid list-none gap-[0.55rem] p-0 font-mono text-[0.75rem] leading-[1.45] tracking-[0.03em]" data-testid="withdraw-progress-steps">
          {steps.map((s) => (
            <Step key={s.text} label={maskText(s.text)} state={s.state} link={link} />
          ))}
        </ol>
        <p className="m-0 font-mono text-[0.72rem] tracking-[0.04em] text-stone">{tierCopy.together}</p>
      </div>
    </details>
  )
}
