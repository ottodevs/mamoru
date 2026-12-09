// Public Stats (spec 013 amendment A1): the one payload `GET /api/stats` returns. Aggregates only: no account key,
// address, user id or per-account row ever appears here. A figure, slice set or series that is not complete, is stale
// (data older than 1 h) or is backed by fewer than 3 owners is absent: the page hides that block. There is no
// "not counted" state in the payload.

/** One snapshot figure. `value`: USD (whole dollars, or cents for earned), a percent (one decimal) or a count. */
export type StatsFigure = { value: number; dataAsOf: string }

/** One slice of a distribution: USD (whole dollars) and its share of the whole, in percent (one decimal). */
export type StatsSlice = {
  key: string
  usd: number
  pct: number
  /**
   * Only on "Other" (otto/mamoru#455): the slices merged into it, largest first, each with its USD (whole dollars) and
   * its share of the whole (Ot, 9 Dec: Stats shows aggregates only and the same figures are on chain). Views stored
   * before that carry the names alone (`string`), alphabetical; readers accept both.
   */
  parts?: (StatsOtherPart | string)[]
}

/** One slice inside "Other": its name, USD (whole dollars) and share of the whole distribution, in percent (one decimal). */
export type StatsOtherPart = { key: string; usd: number; pct: number }

/**
 * One day of APR over time. otto/mamoru#518: `apr` is absent on a day inside the series that has no data points (its
 * figures are not all known); such a day carries only `apr7d`, averaged from the published days around it.
 */
export type StatsAprPoint = { day: string; apr?: number; apr7d?: number }

/**
 * otto/mamoru#518: how many days of an average's window had data points (`days` of `of`). Sent only when some day was
 * missing. The average is published only with at least `min` days; below that the figure is withheld and this says why.
 */
export type StatsWindow = { days: number; of: number; min: number }

export type StatsSnapshots = {
  /** S1: idle + positions + vaults + uncollected fees + USDC in flight, every chain. */
  totalDeposits?: StatsFigure
  /** otto/mamoru#481: the owners' net deposited (USDC in minus out), only when every owner's flows are vouched. */
  netDeposited?: StatsFigure
  /** S2: positions + vaults. */
  moneyWorking?: StatsFigure
  /** S3: Safe balances not placed. */
  idleCapital?: StatsFigure
  /** S4, S5: fees collected + fees accrued + vault yield, USD to the cent. */
  earned24h?: StatsFigure
  totalEarned?: StatsFigure
  /** S6: capital-weighted APR over the last 7 days, percent. */
  apr7d?: StatsFigure
  /** S6b: the same rate over the last 30 days (the Portfolio's window), percent. */
  apr30d?: StatsFigure
  /** S7: accounts created. */
  totalAccounts?: StatsFigure
  /** S8: S1 / accounts holding more than $1. */
  averageAccount?: StatsFigure
  /** S9: the largest account's value, the number only. */
  largestAccount?: StatsFigure
  /** S10: share of S1 in USD stablecoins, percent. */
  inStablecoins?: StatsFigure
}

export type StatsView = {
  /** The oldest chain read behind the published figures (ISO). */
  dataAsOf: string | null
  /** The first UTC day (YYYY-MM-DD) the daily figures count from; sent only with `snapshots.totalEarned`. */
  since?: string
  snapshots: StatsSnapshots
  /**
   * otto/mamoru#518 (prototype v26e): for a snapshot figure withheld now, the last value published for it, with its own
   * time (each one passed the guard above when it was published). The page shows it, dated, as not updated since then.
   * Absent when every figure is published, or none was ever.
   */
  last?: StatsSnapshots
  /** otto/mamoru#518: the APR averages whose window was missing a day: the days counted (counts only, no amount). */
  aprWindow?: { apr7d?: StatsWindow; apr30d?: StatsWindow }
  /** D1 by token, D2 by chain, D3 by place. Slices backed by < 3 owners are merged into "Other". */
  distributions: { byToken?: StatsSlice[]; byChain?: StatsSlice[]; byPlace?: StatsSlice[] }
  series: {
    /** T1: daily APR and its 7-day figure, all chains and per chain. */
    apr?: { all: StatsAprPoint[]; base?: StatsAprPoint[]; monad?: StatsAprPoint[] }
    /** T2: USD earned per day (cents), and the part collected that day (absent when fewer than 3 owners collected). */
    earnedPerDay?: { day: string; usd: number; collectedUsd?: number }[]
    /** T3: S1 at each UTC day's close (whole dollars). */
    totalDeposits?: { day: string; usd: number }[]
  }
}
