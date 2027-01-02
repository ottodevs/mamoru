// otto/mamoru#617 (spec 019): the strategies an owner can choose, and every word of the flow that offers them. The flow
// itself is components/strategies.tsx.

/** `vault`: all the USDC lent. `mix`: 70 % lent, 30 % held as cbBTC (`70 / 30`). */
export type StrategyId = 'vault' | 'mix'
export const STRATEGIES: readonly StrategyId[] = ['vault', 'mix']
export type StrategyScene = 'intro' | 'choose' | 'review' | 'done'

/** What the change costs (swaps and network fees). Without a figure there is nothing to approve (ST-13). */
/** The tab under the stage, which is where it goes back to. */
export type StageFrom = 'portfolio' | 'positions' | 'history'
export type StrategyCost = { state: 'loading' } | { state: 'ready'; usdc: string } | { state: 'unavailable' }

/**
 * Whether the owner can approve now: the Worker answered that the account may choose, and what the passkey signs is here,
 * so its prompt opens inside the gesture. `of`: which one it is; a hold over another starts again. `terms`: what a
 * transaction does, line by line (the first `70 / 30` is one; empty while it is read). `warning`: the line of it to read
 * before the rest. `unsure`: an approval left and nobody could say what became of it. `taken`: it is on its way, or it was read and is done.
 * `approval`: the one that either is about, by when it left; a refusal without it is of none.
 */
export type StrategyCheck =
  | { state: 'loading'; terms?: readonly string[] }
  | { state: 'ready'; of?: string; terms?: readonly string[]; warning?: string }
  | { state: 'refused'; message: string; unsure?: boolean; approval?: number }
  | { state: 'taken'; approval: number }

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
  choose: { title: 'Choose your strategy', soon: 'More on the way', keep: 'Keep my pools', go: 'Continue', /** On `Continue`, when it is pressed with nothing picked. */ first: 'Pick one first' },
  of: {
    vault: { name: '100% vault', line: 'USDC earning interest.' },
    mix: { name: '70 / 30', line: '70% USDC earning interest, 30%\u00a0bitcoin.' },
  } satisfies Record<StrategyId, { name: string; line: string }>,
  /** Under the choice, once one is picked: the same rows for both. */
  facts: {
    rate: 'Rate, 30 days',
    rateOn: { vault: 'on 100%', mix: 'on 70%' } satisfies Record<StrategyId, string>,
    lent: 'Lent in',
    bitcoin: 'Bitcoin',
    held: { vault: 'None', mix: '30% cbBTC, held' } satisfies Record<StrategyId, string>,
    /** True of every vault a strategy uses (@mamoru/policy). One short of cash can make a withdrawal wait: the review says what it risks. */
    lock: ['Lock-up', 'None'],
  },
  review: {
    title: 'Ready when you are',
    now: 'Now',
    after: 'After',
    cost: 'Swaps and fees',
    costOf: (usdc: string) => (usdc === '0' ? 'None' : `≈ ${usdc} USDC`),
    costLoading: 'Checking…',
    costUnavailable: 'Not available',
    retry: 'Try again',
    terms: 'What you approve',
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
    sending: 'Sending…',
    back: 'Back',
    /** The line of the transaction that says so, word for word (PAUSE_ENDS_LINE, packages/account/strategy-move). */
    pauseEnds: 'A guardian key has paused Mamoru on this Safe. This approval ends that pause: approve it only if you know why it was paused',
    /** The account stopped, or cannot be read, with the stage open. */
    unavailable: 'Mamoru cannot change your strategy right now. Nothing has moved. Try again in a minute.',
    recheck: 'Check again',
    failed: 'That did not go through. Nothing has moved. Try again.',
    /** Its turn went to a Stop that was approved meanwhile. */
    stopped: 'Mamoru stopped first, so your strategy did not change.',
    expired: 'That approval expired. Nothing has moved. Approve it again.',
  },
  /** Positions (ST-14): what is in force, and the way to change it. */
  row: { label: 'Strategy', pools: 'Your pools', none: 'Not set', moving: 'Mamoru is making the change', signing: 'Waiting for your approval to confirm', change: 'Change' },
  /** On top of Portfolio, beside the name of the one that is being sent. */
  sent: 'New strategy',
  /** On the choice, for the one the account already runs. */
  current: 'Your strategy now',
  /** And for the one whose transaction is not on chain yet. */
  confirming: 'Waiting to confirm',
  /** After an answer that did not say, or one that says it is too late (ST-03). */
  unsure: 'Mamoru did not answer. Your choice may have gone through.',
  unsaved: 'Your approval went through, but your choice does not show yet.',
  /** What came of either, when the choice is still not there a minute later. */
  unchanged: 'Mamoru did not get your choice, so your strategy did not change.',
  done: { title: 'Done.', yours: (of: StrategyId) => `Your strategy is ${of === 'mix' ? '70\u00a0/\u00a030' : '100%\u00a0vault'}.`, line: 'Mamoru takes it from here.', go: { portfolio: 'Back to Portfolio', positions: 'Back to Positions', history: 'Back to History' } satisfies Record<StageFrom, string> },
}

/** What the owner gives up and risks, once, right above the approval. */
export const reviewNote = (s: StrategyId, now: Mix, after: Mix = MIX_OF[s]): string => `${now.pools > after.pools ? `${strategiesCopy.review.pools} ` : ''}${strategiesCopy.review.risk[s]}`

export type StrategyFact = { label: string; value: string; /** What the value is counted on. */ on?: string }
/** The rows of a strategy. A rate that was not read is left out of both, so they still read across. */
export function strategyFacts(s: StrategyId, vault: StrategyVault): StrategyFact[] {
  const t = strategiesCopy.facts
  return [
    ...(vault.ratePct === null ? [] : [{ label: t.rate, value: rate(vault.ratePct), on: t.rateOn[s] }]),
    { label: t.lent, value: vault.label.split(' · ').at(-1)! },
    { label: t.bitcoin, value: t.held[s] },
    { label: t.lock[0]!, value: t.lock[1]! },
  ]
}
