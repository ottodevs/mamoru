// otto/mamoru#617 (spec 019): the strategies an owner can choose, and every word of the flow that offers them. The flow
// itself is components/strategies.tsx.
import type { SplitRow } from '../components/monad-consent.tsx'

/** `vault`: all the USDC lent. `mix`: 70 % lent, 30 % held as cbBTC (`70 / 30`). */
export type StrategyId = 'vault' | 'mix'
export const STRATEGIES: readonly StrategyId[] = ['vault', 'mix']

/** What the change costs (swaps and network fees). Without a figure there is nothing to approve (ST-13). */
export type StrategyCost = { state: 'loading' } | { state: 'ready'; usdc: string } | { state: 'unavailable' }

export const strategiesCopy = {
  label: 'Mamoru Strategies',
  close: 'Close',
  notice: {
    kicker: 'Introducing strategies',
    sentence: 'Now you choose how your money works.',
    sub: 'Two to begin with. Nothing moves until you say so.',
    open: 'Take a look',
  },
  intro: { title: 'Introducing Mamoru Strategies', line: 'Now you choose how your money works.', go: 'Meet the first two', later: 'Not now' },
  choose: { title: 'Which one feels like you?', soon: 'More on the way', keep: 'Keep my pools', none: 'Pick one', go: (s: StrategyId) => `Continue with ${strategiesCopy.of[s].name}` },
  of: {
    vault: { name: '100% vault', line: 'Earns interest, day after day. No bitcoin.', mix: 'USDC only' },
    mix: { name: '70 / 30', line: 'Most of it earns interest. The rest follows bitcoin, up and down.', mix: '70% USDC · 30% bitcoin' },
  } satisfies Record<StrategyId, { name: string; line: string; mix: string }>,
  review: {
    title: 'Ready when you are',
    changes: 'What changes',
    cost: (usdc: string) => `Swaps and network fees: ${usdc} USDC`,
    costLoading: 'Swaps and network fees: checking…',
    costUnavailable: 'We cannot work out the fees right now.',
    costRetry: 'Try again',
    approve: 'Approve with passkey',
    approving: 'Waiting for passkey',
    back: 'Back',
    failed: 'That did not go through. Nothing has moved. Try again.',
  },
  done: { title: 'Mamoru takes it from here', line: 'Every step will be in your History.', go: 'Back to Portfolio' },
}

const POOLS = ['', 'your pool', 'your two pools', 'your three pools']

/** What Mamoru does if the owner approves, from the mix before and after: it names only pools the account really leaves. */
export function reviewLine(s: StrategyId, rows: readonly SplitRow[]): string {
  const leaving = rows.filter((r) => (r.fromBps ?? 0) > 0 && r.toBps === 0).length
  const closes = leaving ? `closes ${POOLS[leaving] ?? 'your pools'} and ` : ''
  return s === 'vault' ? `Mamoru ${closes}moves everything to the vault.` : `Mamoru ${closes}puts 30% in bitcoin. From then on, its price moves the mix.`
}
