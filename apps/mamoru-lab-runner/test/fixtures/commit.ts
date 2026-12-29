import { checkout } from '../../src/commit.ts'

export const COMMIT = 'a'.repeat(40)

/** The runner as if its checkout were clean at `COMMIT`, which the operator runs too. Returns what puts it back. */
export function atOperatorCommit(): () => void {
  const before = { ...checkout }
  const operator = process.env.LAB_OPERATOR_COMMIT
  Object.assign(checkout, { started: COMMIT, now: () => COMMIT })
  process.env.LAB_OPERATOR_COMMIT = COMMIT
  return () => {
    Object.assign(checkout, before)
    if (operator === undefined) delete process.env.LAB_OPERATOR_COMMIT
    else process.env.LAB_OPERATOR_COMMIT = operator
  }
}
