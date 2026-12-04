// Which e2e scripts gate a merge (otto/mamoru#477). The full suite (`bun run e2e:all`) still runs every script, nightly
// on main; a pull request runs only the smoke set, which was green on 9 or 10 of the last ten nightlies and takes about
// 9 minutes. Numbers: nightly runs of 21-30 Nov, ~/.local/state/mamoru-ops-report/e2e-nightly.jsonl.

/** Required for every pull request the e2e rule names: the live operator on a Base fork (activation, armed start, its
 * signed routes), the L1 paths (userOp, ETH convert, bridge-out) and the guard's oracle history. */
export const SMOKE = ['armed', 'bridge-out', 'eth-convert', 'fork', 'guard-history', 'l1-userop'] as const

/** Added when the change touches policy ids or the registry: the operator's own move to the on-chain action policy. */
export const POLICY = ['v4'] as const

/** Failing on main for a reason outside the pull request; each one has its ticket and leaves this list when the nightly
 * shows it green three nights running. They still run in the full suite. */
export const QUARANTINE: Record<string, string> = {
  'rpc-count': 'otto/mamoru#399 (public Base node limits eth_getLogs to 200 blocks)',
  'two-chain': 'otto/mamoru#374, #399 (anvil deadlock after the first swap)',
  v5: 'otto/mamoru#424 (anvil 1.7.1 Base fork deadlocks at fork+535-590 blocks)',
}

/** Per-script timeout in seconds where the default (E2E_TIMEOUT_S, 900) is known to be short. overcap: its two
 * activation prepares (armed, then Start after the withdraw) each run four eth_simulateV1 of the live v2 policy on a
 * cold public fork, ~3300 slot reads and ~370 s apiece (otto/mamoru#478, 4 Dec); about 750 s in all, so 1200 s leaves
 * room for a slower upstream night without hiding a hang for half an hour. */
export const TIMEOUT_S: Record<string, number> = { overcap: 1200 }

export type SetName = 'smoke' | 'smoke+policy'

export function scriptsOf(set: SetName): string[] {
  return set === 'smoke' ? [...SMOKE] : [...SMOKE, ...POLICY]
}
