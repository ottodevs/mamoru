// otto/mamoru#617 (spec 019): the strategies an owner can choose, and every word of the flow that offers them. The flow
// itself is components/strategies.tsx.

/** `vault`: all the USDC lent. `mix`: 70 % lent, 30 % held as cbBTC (`70 / 30`). */
export type StrategyId = 'vault' | 'mix'
export const STRATEGIES: readonly StrategyId[] = ['vault', 'mix']

/** What the change costs (swaps and network fees). Without a figure there is nothing to approve (ST-13). */
export type StrategyCost = { state: 'loading' } | { state: 'ready'; usdc: string } | { state: 'unavailable' }

/** The vault that would lend this account's USDC, as the app names it ("Morpho · Gauntlet USDC Prime"), and its rate of the last 30 days. */
export type StrategyVault = { label: string; ratePct: number | null }

/** Where the capital is, in basis points of the whole. */
export type Mix = { vault: number; pools: number; bitcoin: number; idle: number }
export const MIX_OF: Record<StrategyId, Mix> = {
  vault: { vault: 10_000, pools: 0, bitcoin: 0, idle: 0 },
  mix: { vault: 7000, pools: 0, bitcoin: 3000, idle: 0 },
}
export type MixPart = { part: keyof Mix; pct: number }
/** The parts that are there, in whole percents that add up to 100. */
export function mixParts(mix: Mix): MixPart[] {
  const all = (['vault', 'pools', 'bitcoin', 'idle'] as const).filter((part) => mix[part] > 0)
  const total = all.reduce((s, p) => s + mix[p], 0)
  const parts = all.map((part) => ({ part, exact: (mix[part] * 100) / total, pct: Math.floor((mix[part] * 100) / total) }))
  const missing = 100 - parts.reduce((s, p) => s + p.pct, 0)
  for (const p of [...parts].sort((a, b) => b.exact - b.pct - (a.exact - a.pct)).slice(0, missing)) p.pct++
  return parts.map(({ part, pct }) => ({ part, pct }))
}
/** "50% vault, 50% pools". */
export const mixLine = (mix: Mix): string => mixParts(mix).map((p) => `${p.pct}% ${p.part}`).join(', ')

const rate = (pct: number) => `${pct.toFixed(1)}%`

export const strategiesCopy = {
  label: 'Mamoru Strategies',
  close: 'Close',
  notice: { kicker: 'Mamoru Strategies', sentence: 'Now you choose how your capital works.', open: 'Take a look' },
  intro: { title: 'Introducing Mamoru Strategies', line: 'Pick one and relax.', go: 'Meet the first two', later: 'Not now' },
  choose: { title: 'Choose your strategy', soon: 'More on the way', keep: 'Keep my pools', go: 'Continue' },
  of: {
    vault: { name: '100% vault', line: 'USDC earning interest.' },
    mix: { name: '70 / 30', line: '70% USDC earning interest, 30% bitcoin.' },
  } satisfies Record<StrategyId, { name: string; line: string }>,
  /** What opens under the strategy that is picked. */
  sheet: {
    chain: 'Base',
    rate: 'Rate, 30 days',
    rateOf: rate,
    /** True of every vault a strategy uses (@mamoru/policy). One short of cash can make a withdrawal wait: the review says what it risks. */
    lock: ['Lock-up', 'None'],
    lent: (v: StrategyVault) => ['70%', v.label.split(' · ').at(-1), v.ratePct === null ? null : rate(v.ratePct)].filter(Boolean).join(' · '),
    held: '30% · cbBTC, held',
    trades: "No trading. Bitcoin's price moves the mix.",
  },
  review: {
    title: 'Ready when you are',
    now: 'Now',
    after: 'After',
    cost: 'Swaps and fees',
    costOf: (usdc: string) => `≈ ${usdc} USDC`,
    costLoading: 'Checking…',
    costUnavailable: 'Not available',
    costRetry: 'Try again',
    later: ['Change later', 'In Positions'],
    pools: 'Your pools close for good.',
    risk: {
      vault: 'The vault lends your USDC. If borrowers do not repay, you can lose part of it.',
      mix: 'Bitcoin can rise or fall, and its price moves the mix. The vault can lose if borrowers do not repay.',
    } satisfies Record<StrategyId, string>,
    approve: 'Hold to approve',
    approveWith: 'with your passkey',
    letGo: 'Let go to approve',
    short: 'Keep holding',
    approving: 'Waiting for passkey',
    back: 'Back',
    failed: 'That did not go through. Nothing has moved. Try again.',
  },
  done: { title: 'Done.', line: 'Mamoru takes it from here.', go: 'Back to Portfolio' },
}

/** What the owner gives up and risks, once, right above the approval. */
export const reviewNote = (s: StrategyId, now: Mix): string => `${now.pools > 0 ? `${strategiesCopy.review.pools} ` : ''}${strategiesCopy.review.risk[s]}`
