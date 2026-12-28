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
  'rpc-count': 'otto/mamoru#399 (fixed 28 Dec: reads a public node without the 200-block limit on eth_getLogs)',
  'two-chain': 'otto/mamoru#374, #399 (fixed 28 Dec: it needs ~1000 s on a cold fork, the limit was 900)',
  v5: 'otto/mamoru#424 (fixed 28 Dec: slow on a cold fork, not a deadlock; the limit was 900 s)',
}

/** Per-script timeout in seconds where the default (E2E_TIMEOUT_S, 900) is known to be short. overcap: its two
 * activation prepares (armed, then Start after the withdraw) each run four eth_simulateV1 of the live v2 policy on a
 * cold public fork, ~3300 slot reads and ~370 s apiece (otto/mamoru#478, 4 Dec); about 750 s in all, so 1200 s leaves
 * room for a slower upstream night without hiding a hang for half an hour. The others as of 28 Dec: two-chain (two
 * forks, five owner transactions) 1007 s; v5 (four owner transactions, a guardian pause and its waits) 2386 s;
 * multipool 506 to 800 s, by the node, and up to two minutes more when a prepare is asked again (e2e-client.ts). */
export const TIMEOUT_S: Record<string, number> = { overcap: 1200, multipool: 1800, 'two-chain': 2400, v5: 4800 }

export type SetName = 'smoke' | 'smoke+policy'

export function scriptsOf(set: SetName): string[] {
  return set === 'smoke' ? [...SMOKE] : [...SMOKE, ...POLICY]
}
