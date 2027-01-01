import type { Db } from '../env.ts'
import { envFlagsFor } from '../ops-flags.ts'

/**
 * otto/mamoru#667: whether a new account can be opened here now. Two /ops flags, scoped by environment:
 * - `signups_closed`: closed by hand.
 * - `signups_gate`: closed while the Base relayer cannot pay for sign-ups, open again by itself when it can.
 * Asked before the passkey exists (config, and the registration challenge), so that a deposit does not wait for gas.
 * It sees what the relayer holds, not who signed up and has not deposited yet: several of those at once can still use up
 * the last of it. What ends that is the deposit paying the relayer back (step 2 of the ticket).
 */

/** ETH the operator asks its relayer to hold for one activation that buys its own gas reserve (operator.ts ACTIVATION_GAS_WEI). */
export const SIGNUP_GAS_WEI = 200_000_000_000_000n

/** Closed under this many sign-ups: a margin for whoever is halfway through when it closes. */
export const SIGNUPS_KEPT = 2n

/** The cron stores the operator's figures every 10 minutes. Older than this, they say nothing about now. */
export const FIGURES_FRESH_MS = 30 * 60_000

/**
 * Whether the relayer is known to be short, from the operator's figures in D1 (operator-metrics.ts). Unknown is not
 * short: no row, an old one, or one that cannot be read keeps sign-ups as they were before this gate.
 */
export async function relayerShort(db: Db, now: Date): Promise<boolean> {
  const row = await db.prepare('SELECT payload_json, generated_at FROM operator_metrics_latest WHERE id = 1').first<{ payload_json: string; generated_at: string }>()
  if (!row) return false
  const age = now.getTime() - Date.parse(row.generated_at)
  if (!(age <= FIGURES_FRESH_MS)) return false
  const wei = (JSON.parse(row.payload_json) as { operator?: { relayer?: { balanceWei?: unknown } } } | null)?.operator?.relayer?.balanceWei
  if (typeof wei !== 'string' || !/^\d+$/.test(wei)) return false
  return BigInt(wei) < SIGNUP_GAS_WEI * SIGNUPS_KEPT
}

/** The answer for this environment. A failed or slow read answers open: the config that carries it never fails for it. */
export async function signupsClosed(db: Db, env: 'prod' | 'beta', now: Date, timeoutMs = 1500): Promise<boolean> {
  const f = await envFlagsFor(db, ['signups_closed', 'signups_gate'], env, timeoutMs)
  return closedBy(db, f, now, timeoutMs)
}

/** The same, for a caller that already read the flags. */
export async function closedBy(db: Db, f: { signups_closed?: boolean; signups_gate?: boolean }, now: Date, timeoutMs = 1500): Promise<boolean> {
  if (f.signups_closed) return true
  if (!f.signups_gate) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)))
  try {
    return await Promise.race([relayerShort(db, now), late])
  } catch (e) {
    console.error('signups: relayer figures not read', e instanceof Error ? e.message : String(e))
    return false
  } finally {
    clearTimeout(timer)
  }
}
