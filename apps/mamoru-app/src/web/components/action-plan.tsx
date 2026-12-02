import { stepLabels, type Plan } from '../lib/plan.ts'
import { useMaskText } from '../lib/mask.ts'

// otto/mamoru#486 (8.2, mockup v32): the move Mamoru is working through, inside Working capital: IN PROGRESS, which
// step of how many, the move, a progress bar and its steps (done, now, next). When it is done it becomes one History row.

export function ActionPlan({ plan }: { plan: Plan }) {
  const n = plan.steps.length
  const done = plan.steps.filter((s) => s.state === 'done').length
  // otto/mamoru#486 (12): the amounts in the move and its steps follow the masked total.
  const maskText = useMaskText()
  const labels = stepLabels(plan.steps).map(maskText)
  return (
    <div className="wc-task" data-testid="action-plan">
      <div className="wc-task-t">
        <span>IN PROGRESS</span>
        <span data-testid="action-plan-step">
          step {plan.at} of {n}
        </span>
      </div>
      <div className="wc-task-w">{maskText(plan.title)}</div>
      <div className="wc-task-bar" role="progressbar" aria-valuemin={0} aria-valuemax={n} aria-valuenow={done} aria-label={`step ${plan.at} of ${n}`}>
        <i style={{ width: `${(done / n) * 100}%` }} />
      </div>
      <ul className="wc-task-steps">
        {plan.steps.map((s, i) => (
          <li key={i} className={s.state} aria-current={s.state === 'now' ? 'step' : undefined}>
            <span className="m" aria-hidden="true">
              <i className="dot" />
            </span>
            {labels[i]}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** A finished move's steps under its one History row ("1 of 3 · …"). */
export function PlanSteps({ steps }: { steps: readonly string[] }) {
  const maskText = useMaskText()
  return (
    <ul className="hist-steps" data-testid="move-steps">
      {steps.map((s) => (
        <li key={s}>{maskText(s)}</li>
      ))}
    </ul>
  )
}
