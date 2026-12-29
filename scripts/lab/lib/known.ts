// otto/mamoru#623, level b of `lab:parity`: every field the Lab's observation is known to have otherwise than the operator's
// at the same block, and why. One that is not here fails the level. So does one here without a `cost` that changes a decision,
// or one that is further off than its bound.
export type Known = {
  /** The field, and all under it. */
  path: string
  why: string
  /** What it costs: decisions can differ because of it, and are counted. Absent: none may. */
  cost?: string
  /** Largest difference allowed, relative to the recorded number. */
  within?: number
  /** A fault of the operator with its own ticket. */
  fault?: string
}

const NO_CHAIN = 'no session, nonce or gas balance is simulated: a run holds every grant and keeps its reserve'
const SHADOW = 'read by the shadow risk score only'
const HISTORY = 'read 24 h back from a sample every 10 minutes; the operator reads that very second'

export const KNOWN: readonly Known[] = [
  { path: 'safeBlock', why: 'the Lab takes the reviewed block as final' },
  { path: 'account.nonceKey', why: NO_CHAIN },
  { path: 'account.nonce', why: NO_CHAIN },
  { path: 'native', why: NO_CHAIN },
  { path: 'sessions', why: NO_CHAIN },
  { path: 'positions[].managed', why: 'the Lab marks its positions; a policy with a session for any position reads it as true' },
  { path: 'pools[].twapLiquidity', why: 'the lowest liquidity of the window stands for its harmonic mean, which no sample keeps' },
  { path: 'guard.pools.*.twap24hAgoTick', why: HISTORY },
  { path: 'guard.pools.*.realizedVol24hBps', why: HISTORY },
  { path: 'guard.pools.*.feeGrowth24h', why: HISTORY },
  { path: 'guard.pools.*', why: 'the Lab fills it for every pool of the registry, the operator for those of the policy' },
  { path: 'poolStats', why: SHADOW },
  { path: 'poolDepth', why: SHADOW },
  { path: 'recentReranges', why: 'the operator keeps the block of each as well' },
  { path: 'deposits', why: 'the operator lists a deposit until it is final, and so what the action policy gives back of a mint; in the Lab both count at once' },
  { path: 'vaults', why: 'the operator reads every vault of the registry; the Lab those a bucket names' },
  { path: 'vaults[].assets', why: 'one share price for all accounts, between two readings', within: 1e-5 },
  { path: 'vaults[].maxWithdraw', why: 'one share price for all accounts, between two readings', within: 1e-5 },
  { path: 'vaults[].maxRedeem', why: 'the vault rounds the shares it lets go down', within: 1e-5 },
  { path: 'vaults[].maxDeposit', why: 'the limit of the last reading of the quarter hour', within: 0.05 },
  { path: 'peerPositions', why: 'one account runs at a time', cost: 'less room in a pool that other accounts are in' },
  { path: 'peerEntering', why: 'one account runs at a time', cost: 'the operator waits while another account enters the same pool' },
  { path: 'cap.reinvestUsdc', why: 'the Lab does not track what a re-range freed', cost: 'an account at its cap puts less back in' },
  { path: 'slot', why: 'an operation lands in the review that sends it', cost: 'the operator waits for one that is still on its way' },
  { path: 'remote', why: 'the sleeve on another chain is not simulated', cost: 'an account with one is not run by level c' },
  { path: 'hold', why: 'the purchase of the account on v9 never opens', cost: 'the Lab buys, the operator does not', fault: 'otto/mamoru#624' },
]

/** The entry for a path: the longest that holds it. */
export function knownOf(path: string, known: readonly Known[] = KNOWN): Known | undefined {
  let best: Known | undefined
  for (const k of known) if ((path === k.path || (path.startsWith(k.path) && '.['.includes(path[k.path.length]!))) && (!best || k.path.length > best.path.length)) best = k
  return best
}
