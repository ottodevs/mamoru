import { describe, expect, it } from 'bun:test'
import { tierOf, tierOfAll } from './risk-tier.ts'

describe('tierOf', () => {
  it('T1: prose and operator unit tests', () => {
    for (const f of ['docs/process/releasing.md', 'specs/014/spec.md', 'evidence/2026-11/notes.md', 'apps/mamoru-operator/test/state.test.ts'])
      expect(tierOf(f)).toBe(1)
  })
  it('T3: the app (API included), operator, packages, config, CI, dependencies, release scripts, agent rules, anything unnamed', () => {
    for (const f of [
      'apps/mamoru-app/src/api/stats/queries.ts',
      'apps/mamoru-app/src/api/ens/routes.ts',
      'apps/mamoru-app/src/api/accounts/operator.ts',
      'apps/mamoru-app/src/web/lib/passkey-sign.ts',
      'apps/mamoru-app/wrangler.jsonc',
      'apps/mamoru-operator/src/operator.ts',
      'apps/mamoru-operator/test/e2e-all.ts',
      'packages/domain/src/index.ts',
      'migrations/d1/0042_x.sql',
      'contracts/src/Vault.sol',
      '.github/workflows/ci.yml',
      'package.json',
      'bun.lock',
      'scripts/release/lib/risk-tier.ts',
      'scripts/merge-pr.sh',
      'docs/AGENTS.md',
      'docs/.hidden.md',
      'specs/004-loss-control/results/harvest-modes-2026-11-22/score.ts',
    ])
      expect(tierOf(f)).toBe(3)
  })
  it('a change is as risky as its riskiest file; no files is T3', () => {
    expect(tierOfAll(['docs/a.md', 'apps/mamoru-operator/test/x.test.ts'])).toBe(1)
    expect(tierOfAll(['docs/a.md', 'apps/mamoru-app/src/api/auth/routes.ts'])).toBe(3)
    expect(tierOfAll([])).toBe(3)
  })
})
