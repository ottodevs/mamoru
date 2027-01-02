import { overCap, PRODUCTION_BANNER, SESSION_MARK, type AppConfig, type BridgeOutRoute, BridgeOutView, type EthereumSiblingView, type FundingView, type Hex0x, type OpView, type OwnerResponse, type OwnerTxToSign, type PriceDivergenceWarning, type RecoveryRequestsView, type SessionView, type SleeveView, type TransferPlan, type TransferRequest, type WithdrawAsset } from '@mamoru/domain'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { ApiRequestError, type ApiClient, type VsIdleView } from '../api/client.ts'
import { emptyAccount, FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from './empty-account.ts'
import { signerStatus, signerWorld, signerWorldOn } from './signer-world.ts'
import { poolsResponse } from './pools.ts'
import { rowanAfterMove } from './rowan-after.ts'
import { rowanFlight, type FlightStage } from './transfer.ts'
import { rowanFunding, statusLineAccount, rowanToday, dashboardV23, dashboardV23TwoVaults, v23OlderOps, v23Ops, v23PlanOps, V23_POOLS, V23_TWO_VAULT_POOLS, V23_SAVINGS_USD, withMonadOnlyPositions, withMonadPosition, withoutMoney, withStaleMonad, withStuckTransfer, withUnreadMonad, type RowanMoment } from './money.ts'
import { RECOVERY_CASES, recoveryFixture as recoveryScreensFixture, type RecoveryCase } from './recovery.ts'
import { fixtureApprovalId, STRATEGY_CASES, strategiesFixture, type StrategyCase } from './strategies.ts'
import { fixtureStats, gapFixtureStats, shortFixtureStats, staleFixtureStats } from './stats.ts'
import { benchmarkSeries, type BenchFlow } from '../lib/benchmark.ts'
import { isMove, ROW, type Answered, type LostSend } from '../lib/lost-answer.ts'
import { usd } from '../lib/money.ts'
import { savingsMax } from '../lib/withdraw-tiers.ts'
import { mixSeries, type MixEvent } from '../lib/mix-basket.ts'

// Dev (VITE_FIXTURES=1) and tests only. Never imported by the production build.
export const fixtureConfig: AppConfig = {
  mode: 'production',
  chainId: 8453,
  banner: { kind: 'simulation', text: PRODUCTION_BANNER },
  fundsGate: 'closed',
  dryRun: true,
}

export const fixtureSession: SessionView = { userId: 'user_fixture_01', accountKey: FIXTURE_ACCOUNT_KEY }

export const fixtureOwner: OwnerResponse = {
  accountKey: FIXTURE_ACCOUNT_KEY,
  chainId: 8453,
  address: FIXTURE_ADDRESS,
  owners: ['0x0000000000000000000000000000000000000100'],
  deployed: false,
}

const delay = <T>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), 150))

// VITE_FIXTURE_GATE=live walks the live happy path against an in-memory Safe (dev only).
const liveGate = import.meta.env?.VITE_FIXTURE_GATE === 'live'

export const fixtureFunding: FundingView = {
  address: FIXTURE_ADDRESS,
  deployed: false,
  block: 36_000_000,
  usdc: '20000000',
  eth: '0',
  capUsdc: '25000000',
  deployMinUsdc: '1000000',
  cbbtc: '0',
  gasReserveWei: '300000000000000',
  active: false,
  positions: [],
}

// ?fresh (dev only): no account yet, 0 USDC. The approval arms; a deposit lands a few seconds later.
let followAsked = 0
let refusedBehind = 0
/** The signer that the other network still waits for. */
const EARLIER = `0x5a7e${'e1'.repeat(18)}` as Hex0x
/** ?route=deposited (dev only, otto/mamoru#692): the last move from Ethereum, at any state of it; `expired` stays so. ?wrongchain=arbitrum: 4 USDC where Mamoru can move nothing from. */
const routeParam = liveGate && typeof location !== 'undefined' ? (new URLSearchParams(location.search).get('route') as BridgeOutRoute['state'] | null) : null
const onArbitrum = liveGate && typeof location !== 'undefined' && new URLSearchParams(location.search).get('wrongchain') === 'arbitrum'
const param = (name: string) => liveGate && typeof location !== 'undefined' && new URLSearchParams(location.search).has(name)
const fresh = param('fresh')
// ?overcap (dev only): the armed approval met a 26.92 USDC deposit, over the 25 USDC cap. Nothing started.
const overcap = param('overcap')
const OVER_CAP_USDC = '26920000'
// ?belowmin (dev only, otto/mamoru#692): 6.93 USDC arrived, and Mamoru starts from 20.
const belowMin = param('belowmin')
// ?unpriced (dev only, otto/mamoru#692): it runs, and holds cbBTC while nobody can say its price.
const unpriced = param('unpriced')
const capState = (usdc: string) => ({ usdc, overCap: overCap(BigInt(usdc), BigInt(fixtureFunding.capUsdc)) })
// ?placing (dev only): a running account in the middle of an entry. One position is open, a swap to USDT waits for
// its mint, the engine is on its way to the next step.
const placing = param('placing')
const midEntry = (): Partial<FundingView> => ({
  active: true,
  usdc: '1248000',
  cbbtc: '0',
  idle: [
    { token: 'USDC', amount: '1248000', decimals: 6, valueUsdc: '1248000' },
    { token: 'USDT', amount: '1253694', decimals: 6, valueUsdc: '1253694' },
  ],
  engine: { placing: true, nextReviewAt: new Date(Date.now() + 5_000).toISOString() },
  positions: [
    {
      tokenId: '4821',
      pool: 'pool:USDC/cbBTC/500',
      liquidity: '1',
      inRange: true,
      amountUsdc: '1010000',
      amountCbbtc: '881',
      valueUsdc: '2000000',
      amounts: [
        { token: 'USDC', amount: '1010000', decimals: 6, valueUsdc: '1010000' },
        { token: 'cbBTC', amount: '881', decimals: 8, valueUsdc: '990000' },
      ],
    },
  ],
})
// ?dashboard (dev only, otto/mamoru#193): a running account placed in three positions, the Growth one out of
// range, a few cents idle. The shape of the beta dashboard mockup; the rates come from the APY fixture below.
const dashboard = param('dashboard')
const dashboardV7 = dashboard && new URLSearchParams(location.search).get('dashboard') === 'v7'
// ?dashboard=status-a|status-b (dev only, otto/mamoru#655): the two accounts whose status line read differently.
const statusLine = dashboard ? /^status-([ab])$/.exec(new URLSearchParams(location.search).get('dashboard') ?? '')?.[1] : undefined
const placedThree = (): Partial<FundingView> => ({
  deployed: true,
  active: true,
  usdc: '110000',
  cbbtc: '0',
  capUsdc: '100000000',
  idle: [{ token: 'USDC', amount: '110000', decimals: 6, valueUsdc: '110000' }],
  engine: { placing: false, nextReviewAt: null },
  positions: [
    {
      tokenId: '5101', range: { lower: -10, upper: 10, tick: 3 }, pool: 'pool:USDC/USDT/100', liquidity: '1', inRange: true, amountUsdc: '25100000', amountCbbtc: '0', valueUsdc: '50120000',
      amounts: [
        { token: 'USDC', amount: '25100000', decimals: 6, valueUsdc: '25100000' },
        { token: 'USDT', amount: '25020000', decimals: 6, valueUsdc: '25020000' },
      ],
    },
    {
      tokenId: '5102', range: { lower: -66000, upper: -64000, tick: -65400 }, pool: 'pool:USDC/cbBTC/500', liquidity: '1', inRange: true, amountUsdc: '19920000', amountCbbtc: '17000', valueUsdc: '39800000',
      amounts: [
        { token: 'USDC', amount: '19920000', decimals: 6, valueUsdc: '19920000' },
        { token: 'cbBTC', amount: '17000', decimals: 8, valueUsdc: '19880000' },
      ],
    },
    {
      tokenId: '5103', range: { lower: -199000, upper: -197000, tick: -196500 }, pool: 'pool:WETH/USDC/3000', liquidity: '1', inRange: false, amountUsdc: '0', amountCbbtc: '0', valueUsdc: '9970000',
      amounts: [
        { token: 'WETH', amount: '2600000000000000', decimals: 18, valueUsdc: '9970000' },
        { token: 'USDC', amount: '0', decimals: 6, valueUsdc: '0' },
      ],
    },
  ],
})
// ?dashboard=v7 (dev only, otto/mamoru#210): conservador-live-v7, the Stable half supplied to Morpho gtUSDCp, Balance in
// WETH/USDC, a few cents idle.
const placedV7 = (): Partial<FundingView> => ({
  ...placedThree(),
  positions: [
    {
      tokenId: 'vault:gtUSDCp', pool: 'vault:gtUSDCp', liquidity: '44750000000000000000', inRange: true, amountUsdc: '50020000', amountCbbtc: '0', valueUsdc: '50020000',
      amounts: [{ token: 'USDC', amount: '50020000', decimals: 6, valueUsdc: '50020000' }],
      vault: { name: 'vault:gtUSDCp', label: 'Morpho · Gauntlet USDC Prime', shares: '44750000000000000000', withdrawableUsdc: '50020000' },
    },
    {
      tokenId: '5203', pool: 'pool:WETH/USDC/3000', liquidity: '1', inRange: true, amountUsdc: '17400000', amountCbbtc: '0', valueUsdc: '34950000',
      amounts: [
        { token: 'WETH', amount: '4560000000000000', decimals: 18, valueUsdc: '17550000' },
        { token: 'USDC', amount: '17400000', decimals: 6, valueUsdc: '17400000' },
      ],
    },
  ],
})
// ?monad (dev only, otto/mamoru#67, #251): the owner also has their own Safe on Monad (its own address, created by the
// approval that moved the account to v6), running in WMON/USDC 0.30%.
export const MONAD_FIXTURE_KEY = `${FIXTURE_ACCOUNT_KEY}@143`
/** The owner's own Safe on Monad: another address than the Base Safe (its setup carries the Monad sessions). */
export const FIXTURE_MONAD_SAFE: Hex0x = '0x74d6086DbC072ff22774A2A8bE98324E1eaF084c'
const monadOn = param('monad')
// ?monadupgrade (dev only, otto/mamoru#216): a running v5 account offered the mix with Monad (v6), no Monad Safe yet.
const monadUpgrade = param('monadupgrade')
const sleeveOf = (accountKey: string, chainId: number): SleeveView => ({ accountKey, chainId, chain: chainId === 143 ? 'Monad' : 'Base', address: chainId === 143 ? FIXTURE_MONAD_SAFE : FIXTURE_ADDRESS })
const monadState = {
  funding: {
    ...structuredClone(fixtureFunding),
    deployed: true,
    active: true,
    block: 41_802_330,
    usdc: '420000',
    cbbtc: '0',
    capUsdc: '100000000',
    idle: [{ token: 'USDC', amount: '420000', decimals: 6, valueUsdc: '420000' }],
    engine: { placing: false, nextReviewAt: new Date(Date.now() + 4 * 60_000).toISOString() },
    positions: [
      {
        tokenId: '9001', pool: 'pool:WMON/USDC/3000', liquidity: '1', inRange: true, amountUsdc: '24050000', amountCbbtc: '0', valueUsdc: '48120000',
        amounts: [
          { token: 'WMON', amount: '682140000000000000000', decimals: 18, valueUsdc: '24070000' },
          { token: 'USDC', amount: '24050000', decimals: 6, valueUsdc: '24050000' },
        ],
      },
    ],
  } as FundingView,
  ops: [
    { opId: 'own-m1-activate', kind: 'activate', state: 'confirmed', txHash: `0x${'4'.repeat(64)}`, updatedAt: new Date(Date.now() - 50 * 60_000).toISOString() },
    { opId: 'eng-m1-enter_mint', kind: 'enter', state: 'confirmed', pool: 'pool:WMON/USDC/3000', txHash: `0x${'5'.repeat(64)}`, updatedAt: new Date(Date.now() - 48 * 60_000).toISOString() },
  ] as OpView[],
}
// ?signtwo (dev only, otto/mamoru#470): two signatures waiting: the renewal (due in 10 days) and Leave Monad (its Base
// step done), so the band says "1 of 2" with the renewal first. ?leavemonad: only Leave Monad.
const leaveOnly = param('leavemonad')
const signTwo = param('signtwo') || leaveOnly
const signTwoApproval = (): Partial<FundingView> => ({
  active: true,
  approval: {
    ...dueApproval().approval!,
    policyId: 'conservador-live-v8',
    ...(leaveOnly ? { renewDue: false, validUntil: Math.floor(Date.now() / 1000) + 300 * 86_400 } : {}),
    whatsNew: {
      policy: 'base-v8',
      points: ['Your USDC on Monad comes back to your Safe on Base, through Circle (about 15-20 minutes, no fee)', 'Mamoru stops working on Monad: no more money goes there'],
      signatures: 2,
      currentStep: 0,
      steps: [
        { chain: 'monad', kind: 'return-home', summary: ["Revoke the engine's session grants on your Safe on Monad: Mamoru stops working there", 'Send your USDC from your Safe on Monad to your Safe on Base'] },
        { chain: 'base', kind: 'renew', summary: ['Mamoru stops sending money to Monad'], done: true },
      ],
    },
  },
})
const sleeveState = { sleeves: monadOn || signTwo ? [sleeveOf(FIXTURE_ACCOUNT_KEY, 8453), sleeveOf(MONAD_FIXTURE_KEY, 143)] : monadUpgrade ? [sleeveOf(FIXTURE_ACCOUNT_KEY, 8453)] : null }
// otto/mamoru#473: the kit band shows until the kit is saved; ?kitsaved (dev only) starts with it saved.
// ?envhint=prod|beta (dev only, otto/mamoru#531): the signin_env_hint flag on for that environment (the sign-in card's
// beta line on prod, the account and environment in the top bar). With &fresh the sign-in card shows (no owner yet).
const envHintParam = liveGate && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('envhint') : null
const envHint = envHintParam === 'prod' || envHintParam === 'beta' ? envHintParam : null
// ?withdrawtiers (dev only, otto/mamoru#202): the withdraw_tiers flag on: Withdraw shows Max from savings and Max from
// everything, and a signed withdrawal shows its steps in the notice area (12 s in flight), then one History row. Pair it
// with &dashboard=v7 for a vault and a position, so the two figures differ.
const withdrawTiers = param('withdrawtiers')
// ?visitor (dev only, otto/mamoru#520): the visitor_example flag on; with &fresh, the visitor's four tabs (no account).
const visitorOn = param('visitor')
// ?kitcopy (dev only, otto/mamoru#490): the recovery_kit_copy flag on, for the config (before an account) and the session.
const kitCopyOn = param('kitcopy')
// &configdelay=<ms> (dev only, otto/mamoru#520): /api/config answers that late, to watch the session and config race.
const configDelayMs = liveGate && typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('configdelay') ?? 0) || 0 : 0
// &slowreads=<ms> (dev only, otto/mamoru#682): the session, the account and its history answer that late. With ?kept the browser
// keeps the account between two visits, as the app does, and the second one shows what it paints until they are in.
const slowReadsMs = liveGate && typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('slowreads') ?? 0) || 0 : 0
// &late=ops:20000,funding:500 gives one of them (session, funding, ops) its own; &down=ops,session: that one does not answer;
// &down=session:2 (each read is tried twice): its first two tries do not.
const readParam = (name: string): string[] => (liveGate && typeof location !== 'undefined' ? (new URLSearchParams(location.search).get(name) ?? '').split(',').filter(Boolean) : [])
const lateBy = Object.fromEntries(readParam('late').map((x) => x.split(':') as [string, string]))
const downReads = new Map(readParam('down').map((x) => [x.split(':')[0]!, Number(x.split(':')[1] ?? Infinity)] as [string, number]))
const downNow = (name: string): boolean => {
  const left = downReads.get(name) ?? 0
  downReads.set(name, left - 1)
  return left > 0
}
const read = <T>(name: 'session' | 'funding' | 'ops', value: () => T): Promise<T> =>
  new Promise((done) => setTimeout(done, Number(lateBy[name] ?? slowReadsMs))).then(() => (downNow(name) ? Promise.reject(new ApiRequestError(503, { error: 'Mamoru is not answering.', code: 'OPERATOR_UNAVAILABLE' })) : delay(value())))
const later = <T>(value: T, ms: number): Promise<T> => (ms > 0 ? new Promise((resolve) => setTimeout(() => resolve(value), ms)).then(() => delay(value)) : delay(value))
const sessionNow = (): SessionView => ({ ...fixtureSession, ...(withdrawTiers ? { withdrawTiers: true } : {}), ...(kitCopyOn ? { recoveryKitCopy: true } : {}), ...(param('bench') ? { vsBenchmarks: true } : {}), ...(envHint ? { address: FIXTURE_ADDRESS } : {}), recoverySaved: liveState.kitSaved, passkeyBackup: liveState.passkeyBackup, passkeyRef: 'fixture', ...(depositFirst ? { depositFirst: true } : {}), ...(userReport ? { userReport: true } : {}), ...(strategies ? { strategies: true, ...recoverySet().session } : {}), ...(settingsMenu ? { settingsMenu: true } : {}), ...(securityFixture ? { accountSecurity: true, address: param('team') ? (FIXTURE_ADDRESS.toLowerCase() as Hex0x) : FIXTURE_ADDRESS } : {}), ...(recoveryFixture ? { recoveryAlertBanner: true, address: RECOVERY_SAFE, ...recoverySet().session } : {}), ...(securityFixture && param('offer') ? { guardianRecovery: true, recoveryAlertBanner: true } : {}), ...(sleeveState.sleeves ? { sleeves: sleeveState.sleeves } : {}) })
/** otto/mamoru#682: as the Worker does, the session says its mark and the browser holds it. */
const marked = (s: SessionView): SessionView => {
  if (!param('kept') || typeof document === 'undefined') return s
  document.cookie = `__Host-${SESSION_MARK}=fixture; Path=/; Secure; SameSite=Lax; Max-Age=2592000`
  return { ...s, mark: 'fixture' }
}
const isMonad = (k: string | undefined) => k === MONAD_FIXTURE_KEY
// &vsidledelay=<ms> (dev only, otto/mamoru#519): GET .../vs-idle answers that late, to see the top row's skeletons;
// &vsidlefail=<n>: its first n reads of this page fail (503), as the heavy first load after a reload did.
// &vsidlefailafter=<n> (otto/mamoru#633): its first n reads answer, every later one fails (503), as a read does when the phone
// comes back to the page with its network still waking.
const vsIdleDelayMs = liveGate && typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('vsidledelay') ?? 0) || 0 : 0
/** ?awayafter=<ms> (dev only, otto/mamoru#692): how long the other networks take to answer. */
const awayDelayMs = liveGate && typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('awayafter') ?? 0) || 0 : 0
let vsIdleFailsLeft = liveGate && typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('vsidlefail') ?? 0) || 0 : 0
let vsIdleAnswers = liveGate && typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('vsidlefailafter') ?? 0) || 0 : 0
const vsIdleFailAfter = vsIdleAnswers > 0
// &vsidlefailfor=<n> (with vsidlefailafter): only n reads fail, then it answers again (the recovery); default: every later one fails.
let vsIdleFailsFor = liveGate && typeof location !== 'undefined' ? Number(new URLSearchParams(location.search).get('vsidlefailfor') ?? 0) || Infinity : Infinity
/** One vs-idle read: marked (a browser check counts them: switching the benchmark token must make none); true when it is to fail. */
const vsIdleReadFails = (): boolean => {
  if (typeof performance !== 'undefined') performance.mark?.('fixture:vs-idle')
  // Counted apart from the performance mark: a browser check that fakes the clock still reads it.
  const w = globalThis as { __vsIdleReads?: number }
  w.__vsIdleReads = (w.__vsIdleReads ?? 0) + 1
  if (vsIdleFailAfter && vsIdleAnswers-- <= 0) return vsIdleFailsFor-- > 0
  return vsIdleFailsLeft-- > 0
}
// ?renewdue (dev only): a running account whose approval ends in 10 days. Home asks for the renewal on arrival (#148).
const renewdue = param('renewdue')
// ?divergence (dev only, otto/mamoru#155): every withdraw prepare returns a PriceDivergenceWarning.
const divergenceOn = param('divergence')
// ?operatordown (dev only, otto/mamoru#208): /funding answers OPERATOR_UNAVAILABLE; the last snapshot is 3 h old.
const operatorDown = param('operatordown')
// ?operatorlate (dev only, otto/mamoru#208 review): the first /funding read works, every later one fails.
const operatorLate = param('operatorlate')
// ?operatorchain / ?operatorchainidle (dev only, otto/mamoru#238): the operator is down and the Worker answers /funding from
// the chain. With three positions the engine had recorded 40 min ago; or, for `idle`, no snapshot: idle money only.
const operatorChain = param('operatorchain')
const operatorChainIdle = param('operatorchainidle')
const chainView = (): FundingView => {
  const listed = { ...structuredClone(fixtureFunding), ...(operatorChainIdle ? {} : placedThree()) } as FundingView
  delete listed.engine
  delete listed.approval
  delete listed.progress
  return { ...listed, active: false, overCap: null, source: 'chain', chainRead: operatorChainIdle ? { positions: 'unknown', listedAt: null } : { positions: 'listed', listedAt: new Date(Date.now() - 40 * 60_000).toISOString() } }
}
let fundingReads = 0
// ?braismoney=before|flight|arriving|minted|monadonly|mixed|today|stuck (dev only, otto/mamoru#269): Rowan's account around the 2.075638 USDC that crossed Base to
// Monad. Add &stale, &unread or &old for a chain read late, never read, or an operator without the money map. `stuck`
// (#245) is the crossing past its deadline; &reason=<code> picks the stuck reason (default mint_budget).
const rowan = typeof location !== 'undefined' && liveGate ? new URLSearchParams(location.search).get('braismoney') : null
const planStage = typeof location !== 'undefined' && liveGate ? new URLSearchParams(location.search).get('plan') : null
const rowanView = (): FundingView | null => {
  if (!rowan) return null
  // otto/mamoru#265: ?braismoney=after is his account after the move (1 Nov 11:43); &why=<code> or &nowhy for the Monad reason.
  const why = new URLSearchParams(location.search).get('why')
  if (rowan === 'after') return rowanAfterMove(Date.now(), param('nowhy') ? null : { code: why ?? 'EHG_SIM_UNAVAILABLE', since: new Date(Date.now() - 3 * 60_000).toISOString() })
  // otto/mamoru#264: &stage=sending|burned|attested|minting|minted|late picks where the crossing is (real txs and Safe).
  const stage = new URLSearchParams(location.search).get('stage')
  if (rowan === 'flight' && stage) return rowanFlight(stage as FlightStage)
  const f = rowan === 'monadonly' ? withMonadOnlyPositions() : rowan === 'stuck' ? withStuckTransfer(new URLSearchParams(location.search).get('reason') ?? 'mint_budget') : rowan === 'mixed' ? withMonadPosition(rowanFunding('minted'), '2000000') : rowan === 'today' ? rowanToday() : rowan === 'v23' ? (param('twovaults') ? dashboardV23TwoVaults() : dashboardV23()) : rowanFunding((['before', 'flight', 'minted', 'arriving'].includes(rowan) ? rowan : 'flight') as RowanMoment)
  const g = param('old') ? withoutMoney(f) : param('unread') ? withUnreadMonad(f) : param('stale') ? withStaleMonad(f) : f
  // otto/mamoru#470: &renewdue on any of these accounts shows the signature band above it.
  return renewdue ? { ...g, approval: { ...(g.approval ?? { policyId: 'conservador-live-v7' }), ...dueApproval().approval! } } : g
}
const upgradeApproval = (): Partial<FundingView> => ({ active: true, approval: { validUntil: Math.floor(Date.now() / 1000) + 300 * 86_400, renewDue: false, expired: false, policyId: 'conservador-live-v5', upgrade: true, upgradePolicy: 'conservador-live-v6' } })
const dueApproval = (): Partial<FundingView> => ({ active: true, approval: { validUntil: Math.floor(Date.now() / 86_400_000) * 86_400 + 10 * 86_400, renewDue: true, expired: false } })
// ?history (dev only, otto/mamoru#235): a running account with events in each state, and one more landing 4 s in.
const historyOn = param('history')
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const historyOps = (): OpView[] => [
  { opId: 'h-activate', kind: 'activate', state: 'confirmed', txHash: `0x${'1'.repeat(64)}`, updatedAt: ago(180) },
  { opId: 'h-enter', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/cbBTC/500', txHash: `0x${'2'.repeat(64)}`, updatedAt: ago(170) },
  { opId: 'h-transfer', kind: 'transfer', state: 'submitted', updatedAt: ago(1) },
] as OpView[]
// ?history=v2 (dev only, otto/mamoru#472): the dashboard v2 mockup's history: vault in and out, savings, a bridge, a
// withdrawal the vault paid, plus the internal swaps and trims the panel must hide.
const historyV2 = historyOn && new URLSearchParams(location.search).get('history') === 'v2'
const vaultHistory = (): OpView[] => {
  const tx = (n: number) => `0x${n.toString(16).padStart(4, '0').repeat(16)}`
  const me = `0x7a${'0'.repeat(36)}3f`
  const POOL = 'pool:WETH/USDC/3000'
  const VAULT = 'vault:gtUSDCp'
  return [
    { opId: `dep-${tx(1)}-1`, kind: 'deposit', state: 'confirmed', amountUsdc: '120000000', from: me, txHash: tx(1), block: 100, updatedAt: '2026-11-12T08:30:00.000Z' },
    { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', txHash: tx(2), block: 101, updatedAt: '2026-11-12T08:34:00.000Z' },
    { opId: 'eng-1-1-a-enter_swap', kind: 'enter', step: 'enter_swap', state: 'confirmed', pool: 'pool:WMON/USDC/3000', tokenIn: 'USDC', tokenOut: 'WMON', amountIn: '1000000', txHash: tx(3), block: 110, updatedAt: '2026-11-26T10:40:00.000Z' },
    { opId: 'eng-1-1-b-bridge_out', kind: 'enter', step: 'bridge_out', state: 'confirmed', pool: 'pool:WMON/USDC/3000', amountIn: '30000000', txHash: tx(4), block: 111, updatedAt: '2026-11-26T11:02:00.000Z', bridge: { chainId: 143, amountUsdc: '30000000', state: 'minted', burnedAt: '2026-11-26T10:44:00.000Z', mintedAt: '2026-11-26T11:02:00.000Z' } },
    { opId: 'own-2-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '100000000', feeUsdc: '880000', to: me, vaultOut: [{ vault: VAULT, amountUsdc: '100000000' }], txHash: tx(5), block: 120, updatedAt: '2026-11-27T16:20:00.000Z' },
    { opId: 'eng-1-1-c-reduce', kind: 'reduce', step: 'reduce', state: 'confirmed', pool: POOL, txHash: tx(6), block: 125, updatedAt: '2026-11-28T09:00:00.000Z' },
    { opId: 'eng-1-1-d-vault_deposit', kind: 'enter', step: 'vault_deposit', state: 'confirmed', pool: VAULT, tokenIn: 'USDC', tokenOut: VAULT, amountIn: '40000000', txHash: tx(7), block: 130, updatedAt: '2026-11-28T18:05:00.000Z' },
    { opId: 'eng-1-1-e-rerange', kind: 'reduce', step: 'rerange', why: 'out', state: 'confirmed', pool: POOL, tokenId: '11', txHash: tx(8), block: 140, updatedAt: '2026-11-28T22:38:00.000Z' },
    { opId: 'eng-1-1-f-enter_mint', kind: 'enter', step: 'enter_mint', state: 'confirmed', pool: POOL, tokenId: '12', txHash: tx(9), block: 141, updatedAt: '2026-11-28T22:40:00.000Z' },
    { opId: 'eng-1-1-g-harvest', kind: 'reduce', step: 'harvest', state: 'confirmed', pool: POOL, savingsIn: true, txHash: tx(10), block: 150, updatedAt: '2026-11-29T09:11:00.000Z', facts: { at: '2026-11-29T09:11:00.000Z', gasWei: '9000000000000', gasUsdc: '21000', fees: [{ tokenId: '12', pool: POOL, fee0: '89000000000000', fee1: '310000', usdc: '580000' }] } },
    { opId: 'eng-1-1-h-vault_deposit', kind: 'enter', step: 'vault_deposit', savings: true, state: 'confirmed', pool: VAULT, tokenIn: 'USDC', tokenOut: VAULT, amountIn: '580000', txHash: tx(11), block: 151, updatedAt: '2026-11-29T09:12:00.000Z' },
  ] as OpView[]
}
// ?moves (dev only, otto/mamoru#219): the 26-oct USDC/USDT range move of 5a7e0021 (close, swap, open) plus a harvest.
const movesOn = param('moves')
const movedRange = (): OpView[] => {
  const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
  const pool = 'pool:USDC/USDT/100'
  return [
    { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', txHash: `0x${'4'.repeat(64)}`, updatedAt: at(3000) },
    { opId: 'eng-1-1-h-harvest', kind: 'reduce', step: 'harvest', state: 'confirmed', pool: 'pool:USDC/cbBTC/500', txHash: `0x${'7'.repeat(64)}`, updatedAt: at(900), facts: { at: at(900), gasWei: '9000000000000', gasUsdc: '21000', fees: [] } },
    { opId: 'eng-1-1-a-rerange', kind: 'reduce', step: 'rerange', why: 'out', state: 'confirmed', pool, tokenId: '6291325', tickLower: -20, tickUpper: 20, txHash: '0x883bfeee77b6a34a1169a97d0a598a111e8292d974b67dcbc66c56d761d7e621', updatedAt: at(620), facts: { at: at(620), gasWei: '5686883820360', gasUsdc: '13125', fees: [{ tokenId: '6291325', pool, fee0: '14166', fee1: '14620', usdc: '28700' }] } },
    { opId: 'eng-1-1-b-enter_swap', kind: 'enter', step: 'enter_swap', state: 'confirmed', pool, tokenIn: 'USDT', tokenOut: 'USDC', amountIn: '5756781', amountOut: '5738297', txHash: '0xee6398156ac6bb56cc30c9aa428afbd5516443d33b2dad1ed5ddc1f6736ba5e7', updatedAt: at(604), facts: { at: at(604), gasWei: '5415984000000', gasUsdc: '12500', fees: [] } },
    { opId: 'eng-1-1-c-enter_mint', kind: 'enter', step: 'enter_mint', state: 'confirmed', pool, tokenId: '6358057', tickLower: 11, tickUpper: 52, txHash: '0xc1c079edf6d1c92509198cb2fb755d149dbd8dd23a02fff3d5e49f66c9541bea', updatedAt: at(603), facts: { at: at(603), gasWei: '7740558000000', gasUsdc: '17865', fees: [] } },
  ] as OpView[]
}
// ?report (dev only, otto/mamoru#475): the user_report flag on, so Portfolio shows REPORT and its dialog; &reportfail: the
// download answers 429 (a report was made a moment ago).
const userReport = param('report')
// ?settings (dev only, otto/mamoru#545): the settings_menu flag on: SETTINGS in place of LOG OUT, with Lock.
const settingsMenu = param('settings')
// ?security=l0|l1|l2|l3|waiting|held|unread|undeployed (dev only, otto/mamoru#493): the account_security flag on, and the Base
// Safe's guardian status as the operator reads it: l0 the passkey alone; l1 a wallet added; l2 a wallet and the recovery
// file (pair with &kitsaved for l3, or use l3); waiting: a recovery started on it; held: one ended with owners Mamoru does
// not know (otto/mamoru#613); unread / undeployed: no level.
// ?strategies=<case> (dev only, otto/mamoru#617): the strategies and account_security flags on, on an account that can choose
// (fixtures/strategies.ts lists the cases). &security=l0 leaves it with no second way back in.
const strategiesParam = liveGate && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('strategies') : null
const strategies = strategiesParam === null ? null : strategiesFixture((STRATEGY_CASES as readonly string[]).includes(strategiesParam) ? (strategiesParam as StrategyCase) : 'offered', delay, lateBy.approval ? Number(lateBy.approval) : undefined)
const securityParam = liveGate && typeof location !== 'undefined' ? (new URLSearchParams(location.search).get('security') ?? (strategies ? 'l2' : null)) : null
const securityFixture = securityParam && ['l0', 'l1', 'l2', 'l3', 'waiting', 'held', 'unread', 'undeployed'].includes(securityParam) ? securityParam : null
// ?recovery=base|monad|both (dev only, otto/mamoru#512): the recovery_alert_banner flag on, and a recovery request pending on
// the Base Safe (cancellable from Home), on the Monad one, or on both, started a day ago. A spec changes what the watch lists
// and holds the answer of the cancel with `window.fixtureRecovery`.
// `session`: what the session says from its next read on, as when another account signs in from another tab.
type FixtureRecovery = { requests?: RecoveryRequestsView['requests']; answer?: Promise<unknown>; session?: Partial<SessionView> }
const recoverySet = (): FixtureRecovery => (globalThis as { fixtureRecovery?: FixtureRecovery }).fixtureRecovery ?? {}
const recoveryParam = liveGate && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('recovery') : null
const recoveryFixture = recoveryParam && ['base', 'monad', 'both'].includes(recoveryParam) ? recoveryParam : null
// The fixture address has no valid checksum, and a cancel is checked for its Safe before the passkey is asked.
const RECOVERY_SAFE = FIXTURE_ADDRESS.toLowerCase() as Hex0x
// One moment for the whole visit: a request ends when it ends, however often it is read.
const RECOVERY_STARTED = Date.now() - 86_400_000
function recoveryRequestsFixture(): RecoveryRequestsView {
  const set = recoverySet().requests
  if (set) return { requests: set }
  const started = RECOVERY_STARTED
  const one = (chainId: number, chain: string, safe: string) => ({ accountKey: FIXTURE_ACCOUNT_KEY, chainId, chain, safe, module: RECOVERY_MODULE_ON_BASE.toLowerCase(), startedAt: new Date(started).toISOString(), executeAfter: new Date(started + 7 * 86_400_000).toISOString(), ours: false })
  const base = one(8453, 'Base', RECOVERY_SAFE)
  const monad = one(143, 'Monad', '0x4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e')
  return { requests: recoveryFixture === 'base' ? [base] : recoveryFixture === 'monad' ? [monad] : recoveryFixture === 'both' ? [base, monad] : [] }
}
// What the chain has of the one on Base: the cancel is of the module that holds it. The watch may still list one that was cancelled.
const cancelling = { asked: '', done: '' }
function recoveryOnChain() {
  const due = recoveryRequestsFixture().requests.find((r) => r.chainId === 8453)?.executeAfter
  if (!due || due === cancelling.done) return null
  cancelling.asked = due
  return { module: RECOVERY_MODULE_ON_BASE, newOwners: ['0x90f79bf6eb2c4f870365e785982e1f101e93b906'], newThreshold: '1', approvals: '1', executeAfter: String(Math.floor(Date.parse(due) / 1000)) }
}
const RECOVERY_MODULE_ON_BASE = '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2'
const FIXTURE_SIGNER = '0x94a4f6affbd8975951142c3999aeab7ecee555c2'
const FIXTURE_WALLET = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8'
const FIXTURE_FILE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc'
const FIXTURE_TEAM = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65'
const FIXTURE_FOUND = '0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc'
function securityStatus(): GuardianStatusJson {
  const at = { chainId: 8453, safe: FIXTURE_ADDRESS.toLowerCase() }
  // &waits (dev only, otto/mamoru#615): the account could not be read whole, and a recovery was seen on it.
  const waiting = { module: RECOVERY_MODULE_ON_BASE, newOwners: ['0x90f79bf6eb2c4f870365e785982e1f101e93b906'], newThreshold: '1', approvals: '1', executeAfter: String(Math.floor(RECOVERY_STARTED / 1000) + 7 * 86_400) }
  if (securityFixture === 'unread') return { state: 'not-read', ...at, ...(param('waits') ? { request: waiting, modulesNotRead: [FIXTURE_FOUND] } : {}) }
  if (securityFixture === 'undeployed') return { state: 'not-deployed', ...at }
  const wallet = securityFixture !== 'l0'
  const file = securityFixture === 'l2' || securityFixture === 'l3' || securityFixture === 'waiting'
  // &team (dev only, otto/mamoru#615): Mamoru's Safe is offered as a guardian; &team=on: it is one, beside the file or alone.
  const teamOn = param('team') && new URLSearchParams(location.search).get('team') === 'on'
  // &found (dev only, otto/mamoru#615): a guardian nobody has shown Mamoru whose it is.
  const found = param('found') ? FIXTURE_FOUND : null
  const guardians = [...(file ? [FIXTURE_FILE] : []), ...(found ? [found] : []), ...(teamOn ? [FIXTURE_TEAM] : [])]
  const owners = wallet ? [FIXTURE_WALLET, FIXTURE_SIGNER] : [FIXTURE_SIGNER]
  return {
    state: 'deployed',
    ...at,
    owners,
    threshold: '1',
    nonce: '7',
    moduleEnabled: guardians.length > 0,
    ...(guardians.length ? { waitSeconds: 14 * 86_400 } : {}),
    guardians,
    guardianThreshold: guardians.length ? '1' : '0',
    ...(param('team') ? { team: { offered: !teamOn && !found, address: FIXTURE_TEAM, on: teamOn } } : {}),
    ...(param('oddmodule') ? { moduleProblem: { code: 'UNKNOWN_MODULE' as const, modules: ['0x1234123412341234123412341234123412341234'] } } : {}),
    recoveryNonce: '0',
    request: securityFixture === 'waiting' ? waiting : recoveryOnChain(),
    methods: { signing: owners.length, recovery: guardians.length, ok: wallet || guardians.length > 0 },
    ...(found ? { foundGuardians: [found] } : {}),
    guardiansIndependent: true,
    ...(securityFixture === 'held' ? { heldByOthers: true } : {}),
    // &pkpending: the second owner is a passkey Mamoru cannot approve with yet (shown, not counted).
    ...(param('pkpending') && wallet ? { unusableOwners: [FIXTURE_WALLET.toLowerCase()] } : {}),
    // otto/mamoru#594: what the Worker knows of the owners it added (the signers list labels).
    ...(wallet ? { ownerKinds: { [FIXTURE_WALLET.toLowerCase()]: param('pkpending') ? 'passkey' : 'wallet' } } : {}),
  } as GuardianStatusJson
}
// &vsidlewait=<a>,<b>[,movement] (otto/mamoru#633): its first a reads answer whole, the next b say the cover is behind (`wait`; with `movement`, that a movement is inside the read's span, no net), then it answers whole.
const vsIdleWaitParts = liveGate && typeof location !== 'undefined' ? (new URLSearchParams(location.search).get('vsidlewait') ?? '').split(',') : []
const vsIdleWaitKind = vsIdleWaitParts[2] === 'movement' ? ('movement' as const) : ('cover-behind' as const)
const vsIdleWait = vsIdleWaitParts.slice(0, 2).map(Number)
let vsIdleWaitReads = 0
const vsIdleWaiting = (): boolean => vsIdleWait.length === 2 && vsIdleWait.every(Number.isFinite) && vsIdleWaitReads++ >= vsIdleWait[0]! && vsIdleWaitReads <= vsIdleWait[0]! + vsIdleWait[1]!
/** otto/mamoru#632: browser checks count the prepares the app sent (a tap kept for its code sends none once the owner left). */
const bump = (name: string): void => {
  const w = globalThis as { __fixtureCalls?: Record<string, number> }
  const c = (w.__fixtureCalls ??= {})
  c[name] = (c[name] ?? 0) + 1
}
const noSend = () => Promise.reject(new ApiRequestError(503, { error: 'Fixture data: nothing is sent.', code: 'FIXTURE' }))
// ?recover=<case> (dev only, otto/mamoru#497): the sign-in card offers to recover the account, and the attempt is in that
// state (fixtures/recovery.ts lists the cases). With the four tabs of &visitor, open SIGN IN; `?signin=true` opens the card.
const recoverParam = liveGate && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('recover') : null
const recoverCase: RecoveryCase = (RECOVERY_CASES as readonly string[]).includes(recoverParam ?? '') ? (recoverParam as RecoveryCase) : 'flow'
const recoveryScreens = recoveryScreensFixture(recoverCase, delay, param('nopasskey'), param('two'))
const reportFail = userReport && param('reportfail')
// ?depositfirst (dev only, otto/mamoru#521): a signed-in account with 0 USDC and the deposit_first_empty flag on.
// &withdrawn: it had money, all withdrawn (History keeps the rows). &inflight: Base is at 0 but USDC is on its way from
// Monad (the money map's transfer), so the dashboard shows as usual. With &renewdue: a signature waits on top.
const depositFirst = param('depositfirst')
// ?stopped (dev only, otto/mamoru#516): an account that ran and was stopped (Stop sent): 19.90 USDC idle, no position.
const stoppedOn = param('stopped')
const stoppedOps = (): OpView[] => [
  { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', txHash: `0x${'2'.repeat(64)}`, updatedAt: '2026-11-20T09:04:00.000Z' },
  { opId: 'own-2-exit', kind: 'exit', state: 'confirmed', txHash: `0x${'3'.repeat(64)}`, updatedAt: '2026-12-01T17:30:00.000Z' },
] as OpView[]
const dfWithdrawn = depositFirst && param('withdrawn')
const dfInflight = depositFirst && param('inflight')
const dfOps = (): OpView[] => {
  const tx = (n: number) => `0x${String(n).repeat(64)}` as Hex0x
  const me = `0x${'ab'.repeat(20)}` as Hex0x
  return [
    { opId: `dep-${tx(1)}-0`, kind: 'deposit', state: 'confirmed', amountUsdc: '20000000', asset: 'USDC', from: me, txHash: tx(1), block: 100, updatedAt: '2026-11-20T09:00:00.000Z' },
    { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', txHash: tx(2), block: 101, updatedAt: '2026-11-20T09:04:00.000Z' },
    { opId: 'own-2-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '20110000', to: me, txHash: tx(3), block: 140, updatedAt: '2026-12-01T17:30:00.000Z' },
  ] as OpView[]
}
const dfFunding = (): Partial<FundingView> => ({
  usdc: '0',
  ...(dfWithdrawn ? { active: true, deployed: true } : {}),
  ...(dfInflight
    ? {
        money: {
          totalUsdc: '15000000',
          complete: true,
          chains: [{ chainId: 8453, safe: FIXTURE_ADDRESS, explorerUrl: 'https://basescan.org', read: { block: 36_000_000, at: new Date().toISOString(), stale: false }, idle: [], positions: [], gas: { symbol: 'ETH', amount: '300000000000000' }, totalUsdc: '0' }],
          inFlight: [{ id: 'cctp-df-1', kind: 'cctp', from: 143, to: 8453, recipient: FIXTURE_ADDRESS, amountUsdc: '15000000', stage: 'burned', burnTx: `0x${'9'.repeat(64)}`, burnedAt: new Date(Date.now() - 5 * 60_000).toISOString(), eta: { from: new Date(Date.now() + 8 * 60_000).toISOString(), to: new Date(Date.now() + 14 * 60_000).toISOString(), late: false }, feeUsdc: '0', finality: 'standard' }],
        },
      }
    : {}),
})
const liveState = {
  funding: { ...structuredClone(fixtureFunding), ...(fresh ? { usdc: '0' } : {}), ...(overcap ? capState(OVER_CAP_USDC) : {}), ...(belowMin ? { usdc: '6930000', deployed: false, deployMinUsdc: '20000000', capUsdc: '100000000' } : {}), ...(unpriced ? { active: true, deployed: true, cbbtc: '50000' } : {}), ...(placing ? midEntry() : {}), ...(renewdue ? dueApproval() : {}), ...(signTwo ? signTwoApproval() : {}), ...(monadUpgrade ? upgradeApproval() : {}), ...(dashboard ? (statusLine ? statusLineAccount(statusLine as 'a' | 'b') : dashboardV7 ? placedV7() : placedThree()) : {}), ...(depositFirst ? dfFunding() : {}), ...(stoppedOn ? { deployed: true, active: false, positions: [], usdc: '19900000', money: undefined } : {}) } as FundingView,
  ops: (dfWithdrawn
    ? dfOps()
    : stoppedOn
    ? stoppedOps()
    : overcap
    ? [{ opId: 'own-1-activate', kind: 'activate', state: 'failed', code: 'DEPOSIT_OVER_CAP', amountUsdc: OVER_CAP_USDC, capUsdc: fixtureFunding.capUsdc, updatedAt: new Date().toISOString() }]
    : rowan === 'v23'
      ? // otto/mamoru#486: &plan=running|done adds a range move of the WETH / USDC pool (a plan in Working capital, then one History row).
        // otto/mamoru#510: &longhistory adds older weeks, for History past its first page of 10 rows.
        [...(planStage === 'running' || planStage === 'done' ? v23PlanOps(planStage) : []), ...v23Ops(), ...(param('longhistory') ? v23OlderOps() : [])]
    : historyOn
      ? historyV2 ? vaultHistory() : historyOps()
    : movesOn
      ? movedRange()
      : []) as OpView[],
  n: 0,
  prepared: '',
  // ?wrongchain: the 150 USDC on Ethereum until the owner moves it (#133).
  ethereumUsdc: '150000000',
  // ?wrongchaineth (#211): 0.05537835 ETH on Ethereum until the owner converts it.
  ethereumEth: param('wrongchaineth') ? '55378350000000000' : '0',
  bridge: { route: routeParam ? { state: routeParam, amountUsdc: '150000000', outputUsdc: '149980000', at: new Date().toISOString(), bridge: 'cctp' } : null, enabled: true } as BridgeOutView,
  // ?sibling (dev only, #311): Mamoru can take over what is on Ethereum with one approval (with ?wrongchaineth for the ETH).
  sibling: { state: 'none', offered: param('sibling') } as EthereumSiblingView,
  owner: !fresh,
  kitSaved: param('kitsaved'),
  passkeyBackup: param('pkbackup') || securityFixture === 'l3',
  transferUsdc: 0n,
  /** otto/mamoru#202: the last prepare's path and recipient, for the op the fixture submit records. */
  transferBody: null as TransferRequest | null,
}

if (historyOn && !historyV2)
  setTimeout(() => {
    liveState.ops.push({ opId: 'h-enter-2', kind: 'enter', state: 'confirmed', pool: 'pool:USDC/USDT/100', txHash: `0x${'3'.repeat(64)}`, updatedAt: new Date().toISOString() } as OpView)
  }, 4000)

// ?deposit (dev only, otto/mamoru#340): 6 s in, 25 USDC lands from a wallet with nothing of the account moving. Home
// shows the new balance and the history row (arriving) within one funding poll, with no refresh; 40 s in, its block
// is final and the row reads as added. ?deposit=<ms>: that much in.
if (param('deposit'))
  setTimeout(() => {
    liveState.funding = { ...liveState.funding, usdc: (BigInt(liveState.funding.usdc) + 25_000_000n).toString(), block: liveState.funding.block + 3 }
    liveState.ops.push({ opId: `dep-0x${'2'.repeat(64)}-0`, kind: 'deposit', state: 'submitted', amountUsdc: '25000000', asset: 'USDC', from: `0x${'ab'.repeat(20)}`, txHash: `0x${'2'.repeat(64)}`, block: liveState.funding.block, updatedAt: new Date().toISOString() })
    setTimeout(() => {
      const d = liveState.ops.find((o) => o.kind === 'deposit')
      if (d) d.state = 'confirmed'
    }, 34_000)
  }, Number(new URLSearchParams(location.search).get('deposit')) || 6000)

function fixtureTx(summary: string[]): OwnerTxToSign {
  liveState.n += 1
  return {
    safe: FIXTURE_ADDRESS,
    chainId: 8453,
    safeTxHash: `0x${String(liveState.n).padStart(64, 'a')}`,
    summary,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    prepareId: (liveState.prepared = fixtureApprovalId(liveState.n)),
  }
}

/**
 * otto/mamoru#202: a withdrawal sent with a path records what the operator stores on its op (the vault exit, the pool
 * unwound, the swap back) and stays in flight 12 s, so the notice area can be seen. Null without a path.
 */
function tieredTransfer(): OpView | null {
  const body = liveState.transferBody
  if (!body?.tier) return null
  const f = liveState.funding
  const amount = liveState.transferUsdc
  const idle = BigInt(f.usdc)
  const vault = f.positions.find((p) => p.vault)
  const fromVault = vault && amount > idle ? (amount - idle < BigInt(vault.valueUsdc ?? '0') ? amount - idle : BigInt(vault.valueUsdc ?? '0')) : 0n
  const lp = f.positions.find((p) => !p.vault)
  const short = amount - idle - fromVault
  const lpValue = lp ? BigInt(lp.valueUsdc ?? lp.amountUsdc) : 0n
  const bps = lp && short > 0n && lpValue > 0n ? Math.min(10_000, Number((short * 10_000n) / lpValue) + 1) : 0
  const volatile = lp?.amounts?.find((a) => a.token !== 'USDC')?.token
  liveState.n += 1
  const op: OpView = {
    opId: `own-${100 + liveState.n}-transfer`,
    kind: 'transfer',
    state: 'submitted',
    updatedAt: new Date().toISOString(),
    amountUsdc: amount.toString(),
    to: body.to,
    ...(body.asset && body.asset !== 'USDC' ? { asset: body.asset } : {}),
    tier: body.tier,
    ...(vault && fromVault > 0n ? { vaultOut: [{ vault: vault.pool, amountUsdc: fromVault.toString() }] } : {}),
    ...(lp && bps > 0 ? { unwind: [{ pool: lp.pool, tokenId: lp.tokenId, bps }], ...(volatile ? { swapBack: [{ token: volatile, pool: lp.pool }] } : {}) } : {}),
  }
  liveState.ops.push(op)
  setTimeout(() => {
    op.txHash ??= `0x${String(liveState.n).padStart(64, 'b')}`
  }, 2000)
  setTimeout(() => {
    if (op.state === 'confirmed') return
    op.state = 'confirmed'
    op.block = (liveState.funding.block += 3)
    op.updatedAt = new Date().toISOString()
    f.usdc = '0'
    f.positions = f.positions.flatMap((p) => (p === vault ? (BigInt(p.valueUsdc ?? '0') - fromVault > 0n ? [{ ...p, valueUsdc: (BigInt(p.valueUsdc ?? '0') - fromVault).toString(), amountUsdc: (BigInt(p.valueUsdc ?? '0') - fromVault).toString() }] : []) : p === lp && bps >= 10_000 ? [] : [p]))
  }, 12_000)
  return op
}

// &wtop=flight|done (with ?withdrawtiers&dashboard=v7): a 70 USDC withdrawal on the everything path already signed (the
// passkey cannot sign in a headless browser): in flight (it confirms 12 s in), or confirmed 20 minutes ago (History).
const wtop = withdrawTiers && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('wtop') : null
if (wtop === 'flight' || wtop === 'done') {
  liveState.transferUsdc = 70_000_000n
  liveState.transferBody = { to: '0x8ba1f109551bD432803012645Ac136ddd64DBA72', amountUsdc: '70000000', tier: 'all' }
  const op = tieredTransfer()!
  if (wtop === 'done') Object.assign(op, { state: 'confirmed', txHash: `0x${'b'.repeat(64)}`, updatedAt: new Date(Date.now() - 20 * 60_000).toISOString() })
}

// ?lost=landed|failed|never|unchecked (dev only, otto/mamoru#680): the answer to what the owner approved never comes, and for 6 s it is
// being worked on, also for a page that is loaded again or another tab. Then `landed`: it was taken; `failed`: so, and it did not go
// through; `never`: it was not sent. `unchecked`: nobody can say; &then=sent|failed|in-hand|never: 200 s after it left, somebody can. &slowly: that the answer never comes is known after a minute. &later=<ms>: in place of the 6 s.
// ?sent=failed: answered, and it did not go through. ?sent=refused: refused, and nothing left. ?slowsend=<ms>: the answer takes so long.
// ?sent=fails: it was taken, and 3 s later it did not go through. ?sent=first-fails: so the first one, after 14 s, and the ones after it do.
const answerAs = typeof location === 'undefined' ? null : new URLSearchParams(location.search)
const lostAs = answerAs?.get('lost') ?? null
const LATER_MS = Number(answerAs?.get('later') ?? 6_000)
const unanswered = <T>(): Promise<T> => later(null, answerAs?.has('slowly') ? 60_000 : 800).then(() => Promise.reject(new ApiRequestError(504, { error: 'Mamoru is checking it. Look at your account before you approve again.', code: 'SEND_UNKNOWN' })))
const SEND_MS = Number(answerAs?.get('slowsend') ?? 0)
const NO = { exit: { error: 'another operation of this account is still being settled from the chain: try again in a minute', code: 'OWNER_OP_SETTLING' }, renew: { error: 'the approval changed since this renewal was prepared: prepare it again', code: 'RENEWAL_STALE' }, activate: { error: 'the prepared transaction expired, prepare again', code: 'PREPARE_EXPIRED' }, other: { error: 'You can withdraw less than that right now.', code: 'INSUFFICIENT_FUNDS' } }
const refused = answerAs?.get('sent') === 'refused' ? <T>(kind?: OpView['kind']): Promise<T> => later(null, SEND_MS).then(() => Promise.reject(new ApiRequestError(409, kind === 'exit' || kind === 'renew' || kind === 'activate' ? NO[kind] : NO.other))) : null
function didNot(kind: OpView['kind'], prepareId: string, amountUsdc?: string): OpView {
  liveState.n += 1
  const op: OpView = { opId: `own-${100 + liveState.n}-${kind}`, prepareId, kind, state: 'failed', code: 'OWNER_TX_REVERTS', ...(amountUsdc ? { amountUsdc } : {}), updatedAt: new Date().toISOString() }
  liveState.ops.push(op)
  return op
}
/** When each approval of this page left; the ones of a page before it count from when this one was loaded. */
const leftAt = new Map<string, number>()
/** What `&then=sent|failed` makes of each. */
const thenOf = new Map<string, () => OpView>()
const loadedAt = Date.now()
let movedBy = ''
function answerTo(kind: OpView['kind'], take: () => OpView, ops: OpView[] = liveState.ops): Promise<OpView> {
  const id = liveState.prepared
  const amount = kind === 'transfer' ? String(liveState.transferUsdc) : undefined
  leftAt.set(id, Date.now())
  if (refused) return refused(kind)
  if (answerAs?.get('sent') === 'failed') return later(null, SEND_MS).then(() => delay(didNot(kind, id, amount)))
  const taken = () => {
    const fails = answerAs?.get('sent') === 'fails' ? 3_000 : answerAs?.get('sent') === 'first-fails' && leftAt.size === 1 ? 14_000 : 0
    const op = Object.assign(fails ? fixtureOp(kind, () => undefined, fails) : take(), { prepareId: id, ...(amount ? { amountUsdc: amount } : {}) })
    if (ops !== liveState.ops) ops.push(liveState.ops.pop()!)
    return op
  }
  if (!lostAs) return SEND_MS ? later(null, SEND_MS).then(() => delay(taken())) : delay(taken())
  if (lostAs === 'landed' || lostAs === 'failed') setTimeout(() => (lostAs === 'failed' ? didNot(kind, id, amount) : taken()), LATER_MS)
  const then = answerAs?.get('then')
  if (then === 'sent' || then === 'failed') thenOf.set(id, () => (then === 'failed' ? didNot(kind, id, amount) : taken()))
  return unanswered()
}
/** What the Worker says of an approval of this account. */
function cameOf(k: string, id: string): Promise<unknown> {
  const then = lostAs === 'unchecked' && Date.now() - (leftAt.get(id) ?? loadedAt) >= 200_000 ? answerAs?.get('then') : null
  if (then && thenOf.has(id)) {
    thenOf.get(id)!()
    thenOf.delete(id)
  }
  if (then === 'never' || then === 'in-hand') return delay({ state: then })
  const op = (isMonad(k) ? monadState.ops : [...liveState.ops, ...(strategies?.ops() ?? [])]).find((o) => o.prepareId === id)
  if (op) return delay({ state: 'sent', prepareId: id, op: { ...op } })
  if (movedBy === id) return delay({ state: 'sent', prepareId: id, move: { kind: 'bridge-out', state: liveState.bridge.route!.state } })
  if (lostAs === 'unchecked') return delay(null).then(() => Promise.reject(new ApiRequestError(502, { error: 'Mamoru could not check that approval.', code: 'APPROVAL_NOT_CHECKED' })))
  const over = lostAs === 'never' ? Date.now() - (leftAt.get(id) ?? loadedAt) >= LATER_MS : !lostAs && !strategies
  return delay({ state: over ? 'never' : 'in-hand' })
}
// A page loaded again, or another tab: what was sent before it is in the history too.
if ((lostAs === 'landed' || lostAs === 'failed') && typeof localStorage !== 'undefined') {
  const before = Object.keys(localStorage).filter((k) => k.startsWith('mamoru:lost:')).map((k) => JSON.parse(localStorage.getItem(k)!) as LostSend)
  setTimeout(() => {
    for (const l of before) {
      if (isMove(l.kind) || l.state === 'asked' || liveState.ops.some((o) => o.prepareId === l.id)) continue
      const op = lostAs === 'failed' ? didNot(ROW[l.kind], l.id, l.amountUsdc) : Object.assign(fixtureOp(ROW[l.kind], () => undefined), { prepareId: l.id })
      if (l.amountUsdc) op.amountUsdc = l.amountUsdc
      if (isMonad(l.accountKey)) monadState.ops.push(liveState.ops.pop()!)
    }
  }, LATER_MS)
}
// What another tab approved, or this one before it was loaded again, is in the history of this one too, and ends as it does there (otto/mamoru#682).
function fromOthers(): void {
  if (typeof localStorage === 'undefined') return
  for (const key of Object.keys(localStorage).filter((k) => k.startsWith('mamoru:lost:'))) {
    const l = JSON.parse(localStorage.getItem(key)!) as Answered | LostSend
    if (l.state !== 'answered' || leftAt.has(l.id) || isMonad(l.accountKey) || liveState.ops.some((o) => o.prepareId === l.id)) continue
    const op: OpView = { ...l.op, prepareId: l.id }
    liveState.ops.push(op)
    if (op.state === 'confirmed' || op.state === 'failed') continue
    setTimeout(() => {
      Object.assign(op, { state: 'confirmed', block: (liveState.funding.block += 3), txHash: `0x${'e'.repeat(64)}`, updatedAt: new Date().toISOString() })
      if (op.kind === 'transfer') spend(BigInt(op.amountUsdc ?? 0))
    },Math.max(0, Date.parse(op.updatedAt) + 5_000 - Date.now()))
  }
}
/** A withdrawal is out of the demo's money: of the USDC that sits idle, and the rest of the vault. */
function spend(amount: bigint): void {
  const f = liveState.funding
  const idle = BigInt(f.usdc)
  const cut = (v: string, by: bigint) => String(BigInt(v) > by ? BigInt(v) - by : 0n)
  const rest = amount > idle ? amount - idle : 0n
  f.usdc = cut(f.usdc, amount)
  if (f.idle) f.idle = f.idle.map((t) => (t.token === 'USDC' && !t.held ? { ...t, amount: cut(t.amount, amount), valueUsdc: cut(t.valueUsdc, amount) } : t))
  f.positions = f.positions.map((p) => (p.vault ? { ...p, amountUsdc: cut(p.amountUsdc, rest), valueUsdc: cut(p.valueUsdc ?? p.amountUsdc, rest), amounts: p.amounts?.map((a) => ({ ...a, amount: cut(a.amount, rest), valueUsdc: cut(a.valueUsdc ?? '0', rest) })), vault: { ...p.vault, withdrawableUsdc: cut(p.vault.withdrawableUsdc ?? '0', rest) } } : p))
}
function fixtureOp(kind: OpView['kind'], after: () => void, fails = 0): OpView {
  liveState.n += 1
  const op: OpView = { opId: `own-${100 + liveState.n}-${kind}`, kind, state: 'submitted', updatedAt: new Date().toISOString() }
  liveState.ops.push(op)
  setTimeout(() => {
    if (fails) return void Object.assign(op, { state: 'failed', code: 'OWNER_TX_ERROR', updatedAt: new Date().toISOString() })
    op.state = 'confirmed'
    op.block = (liveState.funding.block += 3)
    op.txHash = `0x${String(liveState.n).padStart(64, 'b')}`
    op.updatedAt = new Date().toISOString()
    after()
  }, fails || 5000)
  return op
}

// Fixed quotes per 1 USDC (base units of the output asset), 0.5% slippage floor.
const FIXTURE_QUOTE: Record<Exclude<WithdrawAsset, 'USDC'>, { perUsdc: bigint; decimals: number; route: string }> = {
  EURC: { perUsdc: 921_000n, decimals: 6, route: 'Uniswap v3 · USDC → EURC 0.05% · Base' },
  ETH: { perUsdc: 384_615_384_615_384n, decimals: 18, route: 'Uniswap v3 · USDC → WETH 0.05% · unwrapped to ETH · Base' },
  JPYC: { perUsdc: 161_600_000n, decimals: 6, route: 'Uniswap v3 · USDC → JPYT 0.30% · Base' },
}

export function fixtureReceive(asset: Exclude<WithdrawAsset, 'USDC'>, amountUsdc: bigint): NonNullable<TransferPlan['receive']> {
  const q = FIXTURE_QUOTE[asset]
  const quoted = (amountUsdc * q.perUsdc) / 1_000_000n
  return { asset, quoted: String(quoted), minimum: String((quoted * 995n) / 1000n), decimals: q.decimals, route: q.route }
}

// ?divergence (dev only, otto/mamoru#155): the withdrawal's swap-back (selling cbBTC into USDC) would floor
// 2.5% below a made-up "fair" amount, regardless of the asset picked. A fresh quoteId every call, as a real
// operator must mint (never reused across two prepares) — enough to exercise the warning's rendering without
// modeling a real TWAP in a fixture.
let fixtureDivergenceCalls = 0
export function fixtureDivergence(amountUsdc: bigint): PriceDivergenceWarning {
  fixtureDivergenceCalls += 1
  const fairAmount = amountUsdc
  const minAmount = (amountUsdc * 975n) / 1000n // the router floor this leg's signed calldata carries
  const quotedAmount = (amountUsdc * 985n) / 1000n // the live quote, between minAmount and fairAmount; informational only
  const shortfall = fairAmount - minAmount
  return {
    code: 'PRICE_DIVERGENCE',
    legs: [
      {
        kind: 'swap-back',
        token: 'USDC',
        sellToken: 'cbBTC',
        decimals: 6,
        fairAmount: String(fairAmount),
        quotedAmount: String(quotedAmount),
        minAmount: String(minAmount),
        shortfall: String(shortfall),
        shortfallBps: 250,
      },
    ],
    shortfallUsdc: String(shortfall),
    quoteId: `qd_fixture_${Date.now()}_${fixtureDivergenceCalls}`,
  }
}

export const fixtureClient: ApiClient = {
  config: () => later(liveGate ? { ...fixtureConfig, fundsGate: 'live', dryRun: false, capUsdc: '25000000', ...(envHint ? { envHint } : {}), ...(visitorOn ? { visitorExample: true as const } : {}), ...(kitCopyOn ? { recoveryKitCopy: true as const } : {}), ...(recoverParam === null ? {} : { recovery: true as const }) } : fixtureConfig, configDelayMs),
  session: () => read('session', () => (liveState.owner ? marked(sessionNow()) : null)),
  dashboard: () => delay(emptyAccount),
  pools: () => (unpriced ? Promise.reject(new ApiRequestError(503, { error: 'No prices right now.', code: 'POOLS_UNAVAILABLE' })) : delay(poolsResponse)),
  apy: () =>
    delay({
      pool: 'conservador-live-v2',
      currentPct: 6.4,
      currentWindow: '24h' as const,
      currentSource: 'Plan pools, fee APR · GeckoTerminal/DefiLlama',
      monthlyPct: 5.9,
      monthlySource: 'Plan pools, 30-day mean · DefiLlama',
      byPool: [
        { pool: 'pool:USDC/USDT/100', weight: 5000, currentPct: 3.1, monthlyPct: 2.8 },
        { pool: 'pool:USDC/cbBTC/500', weight: 4000, currentPct: 9.2, monthlyPct: 8.1 },
        { pool: 'pool:WETH/USDC/3000', weight: 1000, currentPct: 14.6, monthlyPct: 12.9 },
        { pool: 'vault:gtUSDCp', weight: 0, currentPct: 4.84, monthlyPct: 4.61 },
      ],
      asOf: new Date().toISOString(),
    }),
  registrationChallenge: () => delay({ challenge: 'Zml4dHVyZS1jaGFsbGVuZ2UtMzItYnl0ZXMtbG9uZy0wMDI', token: 'fixture', rpId: 'localhost', expiresAt: new Date(Date.now() + 300_000).toISOString() }),
  possessionChallenge: () => delay({ challenge: 'Zml4dHVyZS1jaGFsbGVuZ2UtMzItYnl0ZXMtbG9uZy0wMDM', token: 'fixture', rpId: 'localhost', expiresAt: new Date(Date.now() + 300_000).toISOString() }),
  createOwner: () => {
    liveState.owner = true
    return delay(fixtureOwner)
  },
  // otto/mamoru#495: fixtures create the account in one step (no second way in to prove offline).
  secondMethodPending: () => delay(null),
  secondMethodChallenge: () => Promise.reject(new Error('fixtures: no second method')),
  secondMethod: () => {
    liveState.owner = true
    return delay(fixtureOwner)
  },
  signInChallenge: () => delay({ challenge: 'Zml4dHVyZS1jaGFsbGVuZ2UtMzItYnl0ZXMtbG9uZy0wMDE', token: 'fixture', rpId: 'localhost', expiresAt: new Date(Date.now() + 300_000).toISOString() }),
  signIn: () => {
    liveState.owner = true
    return delay(fixtureSession)
  },
  supportChallenge: () =>
    delay({ challenge: 'Zml4dHVyZS1jaGFsbGVuZ2UtMzItYnl0ZXMtbG9uZy0wMDQ', token: 'fixture', rpId: 'localhost', credentialId: 'Zml4dHVyZS1jcmVkZW50aWFs', expiresAt: new Date(Date.now() + 300_000).toISOString() }),
  supportSignIn: () => {
    liveState.owner = true
    return delay(fixtureSession)
  },
  recoveryKit: () => delay({ chainId: 8453, address: FIXTURE_ADDRESS, fixture: true }),
  ackRecovery: () => {
    liveState.kitSaved = true
    return delay({ ok: true as const })
  },
  opsView: () => delay({ readOnly: true as const }),
  endOpsView: () => delay({ ok: true as const }),
  signOut: () => {
    liveState.owner = false
    return delay({ ok: true as const })
  },
  funding: (k) =>
    operatorDown || (operatorLate && fundingReads++ > 0)
      ? new Promise((_, reject) => setTimeout(() => reject(new ApiRequestError(503, { error: 'Mamoru is not answering. Try again in a minute.', code: 'OPERATOR_UNAVAILABLE' })), 150))
      : operatorChain || operatorChainIdle
        ? read('funding', chainView)
        : read('funding', () => (isMonad(k) ? monadState.funding : (strategies?.funding() ?? rowanView() ?? liveState.funding))),
  // ?wrongchain (dev only): 150 USDC was sent on Ethereum to the Base address.
  otherChains: () =>
    later({
      address: FIXTURE_ADDRESS,
      accountChainId: 8453,
      chains: onArbitrum
        ? [{ chainId: 42161, name: 'Arbitrum', status: 'observed' as const, block: 300_000_000, usdc: '4000000', eth: '0', observedAt: new Date().toISOString() }]
        : param('wrongchain') || param('wrongchaineth')
        ? [{ chainId: 1, name: 'Ethereum', status: 'observed' as const, block: 21_000_000, usdc: param('wrongchain') ? liveState.ethereumUsdc : liveState.ethereumUsdc === '150000000' ? '0' : liveState.ethereumUsdc, eth: liveState.ethereumEth, observedAt: new Date().toISOString() }]
        : depositFirst
          ? // ?depositfirst: Ethereum read and empty, so the deposit card shows (a chain not observed keeps the dashboard).
            [{ chainId: 1, name: 'Ethereum', status: 'observed' as const, block: 21_000_000, usdc: '0', eth: '0', observedAt: new Date().toISOString() }]
          : [{ chainId: 1, name: 'Ethereum', status: 'not_observed' as const, observedAt: new Date().toISOString() }],
    }, awayDelayMs),
  // otto/mamoru#129: a few cents of uncollected fees, nothing collected yet (true of every live account on 15 Oct).
  // ?stalestats (otto/mamoru#518): the 30-day APR withheld now, its last published value from yesterday.
  // &aprgap (otto/mamoru#518): one incomplete day inside the series; &aprshort: too few days for the 30-day APR.
  stats: () => delay(((v) => (param('aprshort') ? shortFixtureStats(v) : param('aprgap') ? gapFixtureStats(v) : v))(param('stalestats') ? staleFixtureStats(Date.now(), param('stalehero')) : fixtureStats)),
  // Spec 013: a month of closes, deposits on three days and a slow rise from fees and vault yield.
  valueSeries: () => {
    const start = Date.UTC(2026, 9, 12)
    const points = Array.from({ length: 26 }, (_, i) => {
      const base = 1000 + (i >= 6 ? 400 : 0) + (i >= 13 ? 300 : 0) + (i >= 21 ? 800 : 0)
      return { day: new Date(start + i * 864e5).toISOString().slice(0, 10), usd: Math.round((base * (1 + i * 0.0009) + (i % 4) * 0.6) * 100) / 100, deposited: base }
    })
    return delay({ asOf: new Date().toISOString(), points, chains: [8453], netDeposited: { usd: 2500, status: 'complete' as const, since: points[0]!.day } })
  },
  // otto/mamoru#468: the vs-idle read as prototype v23: 43 days to today, Total value 1,039.16 = deposited 1,020.00 +
  // 19.16, and the rows of every day (yield, network, fee; price move the residual) so 1W / 1M / ALL add up.
  // ?vsidle=down: the same account below its baseline (red pill, red zone). ?braismoney=v23: Working capital's pools and savings.
  // ?vsidle=partial (otto/mamoru#481): net deposited not vouched yet: no net series, the chart is Total value by day.
  report: async (_k, q) => {
    await new Promise((r) => setTimeout(r, 900))
    if (reportFail) throw new ApiRequestError(429, { error: 'A report was made a moment ago. Wait a minute and try again.', code: 'READ_RATE_LIMITED' })
    return { blob: new Blob(['%PDF-1.4\n% fixture\n'], { type: 'application/pdf' }), filename: `mamoru-report-${q.from}-${q.to}.pdf` }
  },
  vsIdle: (_k, benchmarks) =>
    vsIdleReadFails() ? later(null, vsIdleDelayMs).then(() => Promise.reject(new ApiRequestError(503, null))) : later<VsIdleView>({
      ...(liveGate && typeof location !== 'undefined' && new URLSearchParams(location.search).get('vsidle') === 'partial' ? vsIdlePartial() : vsIdleFixture(liveGate && typeof location !== 'undefined' && new URLSearchParams(location.search).get('vsidle') === 'down')),
      savingsUsd: rowan === 'v23' ? V23_SAVINGS_USD : 0,
      // &twovaults (otto/mamoru#469): a second Stable vault (Aave) beside Morpho; the savings figure shows once.
      pools: rowan === 'v23' ? [...V23_POOLS, ...(param('twovaults') ? V23_TWO_VAULT_POOLS : [])] : [],
      // ?bench (otto/mamoru#519): the /ops flag vs_benchmarks on: the pill's select with ETH, BTC and mix.
      ...(benchmarks && param('bench') ? { benchmarks: fixtureBenchmarks(vsIdleFixture(param('vsidle') && new URLSearchParams(location.search).get('vsidle') === 'down')), ...fixtureMixUnavailable() } : {}),
    }, vsIdleDelayMs).then((v) => (vsIdleWaiting() ? { ...v, wait: ((globalThis as { __vsIdleWait?: string }).__vsIdleWait = vsIdleWaitKind), netDeposited: { ...v.netDeposited, status: 'partial' as const }, breakdown: v.breakdown ? { ...v.breakdown, netUsd: null } : null } : v)),
  yieldLedger: () =>
    delay({
      asOf: new Date().toISOString(),
      accruedUsd: '42000',
      collectedUsd: null,
      earnedSoFarUsd: '42000',
      gasPaidWei: null,
      valueVsHoldUsd: '15000',
      feeAccruedUsd: null,
      // otto/mamoru#234: two weeks of closes, rising with a flat weekend, for the line by "earned so far".
      earnedDaily: Array.from({ length: 14 }, (_, i) => ({ day: new Date(Date.now() - (14 - i) * 86_400_000).toISOString().slice(0, 10), earnedUsd: String(Math.round(2800 * i + (i > 6 && i < 9 ? -1200 : 0) + 300 * Math.sin(i))) })),
      lastBalance: { totalUsd: '24873120', readAt: new Date(Date.now() - (operatorDown ? 3 * 60 : 1) * 60_000).toISOString() },
    }),
  ops: (k) => read('ops', () => (fromOthers(), { ops: isMonad(k) ? monadState.ops : strategies ? [...liveState.ops, ...strategies.ops()] : liveState.ops })),
  ...(strategies ?? strategiesFixture('kept', delay)).methods,
  activatePrepare: (k) =>
    delay(
      fixtureTx(
        ['Deploy your Safe on Base', 'Enable the engine session for up to 20 USDC', 'Top up gas reserve to 0.0003 ETH'],
      ),
    ),
  activate: (k) => {
    if (fresh && BigInt(liveState.funding.usdc) === 0n) {
      liveState.n += 1
      const op: OpView = { opId: `own-${100 + liveState.n}-activate`, kind: 'activate', state: 'proposed', code: 'ARMED', updatedAt: new Date().toISOString() }
      liveState.ops.push(op)
      setTimeout(() => {
        liveState.funding.usdc = '20000000'
        setTimeout(() => {
          op.state = 'confirmed'
          op.txHash = `0x${'c'.repeat(64)}`
          op.updatedAt = new Date().toISOString()
          Object.assign(liveState.funding, { deployed: true, active: true, usdc: '10000000' })
          liveState.funding.positions = [{ tokenId: '4242', pool: '0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef', liquidity: '1000', inRange: true, amountUsdc: '5000000', amountCbbtc: '7641' }]
          liveState.ops.push({ opId: 'op_enter', kind: 'enter', state: 'confirmed', txHash: `0x${'d'.repeat(64)}`, updatedAt: new Date().toISOString() })
        }, 6000)
      }, 8000)
      return delay(op)
    }
    return answerTo('activate', () =>
      fixtureOp('activate', () => {
        const f = liveState.funding
        f.deployed = true
        f.active = true
        f.usdc = '10000000'
        f.positions = [{ tokenId: '4242', pool: '0x0000000000000000000000000000000000000abc', liquidity: '1000', inRange: true, amountUsdc: '5000000', amountCbbtc: '5000' }]
      }),
    )
  },
  withdrawAssets: () =>
    delay({
      assets: [
        { asset: 'USDC' as const, available: true },
        { asset: 'EURC' as const, available: true },
        { asset: 'ETH' as const, available: true },
        { asset: 'JPYC' as const, available: true, reason: 'Dephaser JPYT, backed by USDC. Not a regulated issuer.' },
      ],
    }),
  transferPrepare: (_k, body) => {
    if (typeof window !== 'undefined') (window as { transferAsked?: TransferRequest }).transferAsked = body
    liveState.transferUsdc = BigInt(body.amountUsdc)
    liveState.transferBody = body
    // otto/mamoru#202: with a path, the savings figure decides (the operator's rule); a savings path never unwinds.
    const savings = body.tier ? savingsMax(liveState.funding) : BigInt(liveState.funding.usdc)
    if (body.tier === 'savings' && BigInt(body.amountUsdc) > savings) return Promise.reject(new ApiRequestError(409, { error: `savings can pay about ${usd(savings)} USDC right now, less than ${usd(body.amountUsdc)}; nothing is unwound on this path`, code: 'SAVINGS_SHORT' }))
    return delay({
      reduce: body.tier !== 'savings' && BigInt(body.amountUsdc) > savings ? [{ tokenId: '4242', liquidityBps: 5000 }] : [],
      ...(body.asset && body.asset !== 'USDC' ? { receive: fixtureReceive(body.asset, BigInt(body.amountUsdc)) } : {}),
      ...(divergenceOn ? { divergence: fixtureDivergence(BigInt(body.amountUsdc)) } : {}),
      ownerTx: fixtureTx([
        ...(liveState.funding.deployed ? [] : ['Create your Safe on Base']),
        `Transfer ${Number(body.amountUsdc) / 1e6} USDC to ${body.to}${body.asset && body.asset !== 'USDC' ? ` as ${body.asset}` : ''}`,
      ]),
    })
  },
  transfer: () =>
    answerTo(
      'transfer',
      () =>
        tieredTransfer() ??
        fixtureOp('transfer', () => {
          const f = liveState.funding
          spend(liveState.transferUsdc)
          Object.assign(f, { deployed: true }, f.active ? {} : capState(f.usdc))
        }),
    ),
  stopPrepare: () => delay(fixtureTx(['Revoke every engine grant', 'Close every position', 'Swap cbBTC to USDC. USDC stays in the Safe'])),
  stop: () =>
    answerTo('exit', () =>
      fixtureOp('exit', () => {
        const f = liveState.funding
        f.active = false
        f.positions = []
        f.usdc = '19900000'
      }),
    ),
  bridgeOutPrepare: () =>
    delay({ ...fixtureTx(['Move 150.00 USDC from Ethereum to this same account on Base', 'You receive 149.98 USDC on Base, in about 2 s', 'Bridge: Across, fee 0.02 USDC. Mamoru pays the Ethereum gas']), chainId: 1, route: { outputUsdc: '149980000', feeUsdc: '20000', fillSec: 2 } }),
  bridgeOut: () => {
    leftAt.set(liveState.prepared, Date.now())
    if (refused) return refused()
    if (lostAs === 'never' || lostAs === 'unchecked') return unanswered()
    movedBy = liveState.prepared
    liveState.ethereumUsdc = '0'
    liveState.bridge = { enabled: true, route: { state: 'deposited', amountUsdc: '150000000', outputUsdc: '149980000', at: new Date().toISOString(), l1Tx: `0x${'1'.repeat(64)}`, depositId: '1' } }
    setTimeout(() => {
      liveState.bridge = { enabled: true, route: { ...liveState.bridge.route!, state: 'filled', fillTx: `0x${'2'.repeat(64)}`, at: new Date().toISOString() } }
      liveState.funding = { ...liveState.funding, usdc: (BigInt(liveState.funding.usdc) + 149_980_000n).toString() }
    }, 4_000)
    if (lostAs === 'failed') liveState.bridge = { enabled: true, route: { ...liveState.bridge.route!, state: 'failed' } }
    return lostAs ? unanswered() : delay(liveState.bridge)
  },
  bridgeOutStatus: () => delay(liveState.bridge),
  approval: cameOf,
  ethConvertPrepare: () =>
    delay({
      ...fixtureTx(['Convert 0.05537835 ETH to USDC, in this same account on Ethereum', 'You get about 128.14 USDC, at least 127.50 or nothing changes', 'Swap: Uniswap, ETH/USDC 0.05% pool. Mamoru pays the Ethereum gas. Then Move to Base takes the USDC']),
      chainId: 1,
      convert: { ethWei: '55378350000000000', quotedUsdc: '128145513', minUsdc: '127504785' },
    }),
  ethConvert: () => {
    liveState.ethereumEth = '0'
    liveState.ethereumUsdc = '128145513'
    liveState.bridge = { ...liveState.bridge, convert: { state: 'done', ethWei: '55378350000000000', minUsdc: '127504785', usdcOut: '128145513', l1Tx: `0x${'3'.repeat(64)}`, at: new Date().toISOString() } }
    return delay(liveState.bridge)
  },
  ethereumSiblingStatus: () => delay(liveState.sibling),
  // The operator's lines (bridge-out.ts siblingStepLines) for the ETH of ?wrongchaineth and a 125 USDC limit.
  ethereumSiblingPrepare: () =>
    liveState.sibling.offered
      ? delay({
          ...fixtureTx([
            `Lets Mamoru move what your Safe on Ethereum holds (${Number(liveState.ethereumEth) / 1e18} ETH) to your own Safe on Base, the same address, with no further signature`,
            'Mamoru may only turn ETH into USDC there (Uniswap, under the same price limits as on Base) and send the USDC to your Safe on Base. It can send it nowhere else',
            "At most 125 USDC of value a day, and nothing leaves until Mamoru's guardian has checked your Safe on Base",
            'Mamoru pays the Ethereum gas to set this up; the moves after it are paid from the ETH in this Safe',
          ]),
          chainId: 1,
          built: { input: {} as never, safeTxHash: `0x${'e'.repeat(64)}` as const },
        })
      : Promise.reject(new ApiRequestError(404, { error: 'Mamoru on Ethereum is not available for this account yet', code: 'SIBLING_NOT_OFFERED' })),
  ethereumSibling: () => {
    liveState.sibling = { state: 'sending', offered: false, safe: FIXTURE_ADDRESS }
    setTimeout(() => {
      liveState.sibling = { ...liveState.sibling, state: 'done', l1Tx: `0x${'4'.repeat(64)}` }
    }, 4_000)
    return delay(liveState.sibling)
  },
  // The real lines of a v6 renewal and a v5 -> v6 move (operator planRenew on main, #225), so the dialog is reviewed on the text it gets.
  renewPrepare: () =>
    delay(
      monadUpgrade
        ? {
            // The shape of a real v5 -> v6 move (operator planRenew with remoteLines, #251): one approval, one transaction.
            ...fixtureTx([
              `Renew Mamoru's approval on your Safe ${FIXTURE_ADDRESS} and move it to on-chain limits`,
              `Mamoru can now trade only near the market price, and only the positions it opened`,
              `15% of your savings (Growth) goes to your own Safe on Monad, ${FIXTURE_MONAD_SAFE}: same owner (your passkey), created by Mamoru with no other signature`,
              `On Monad Mamoru may only swap and provide liquidity in WMON/USDC 0.30%, near the market price, paid only to that Safe, until 2027-09-21`,
              `USDC crosses only to that Safe, through Circle's bridge (CCTP), at no fee`,
              `USDC/cbBTC is only wound down, nothing new goes into it`,
              `Engine key 0x7d3E1bA2c4F5a6B7c8D9e0F1a2B3c4D5e6F7a8B9 may keep doing the same kinds of actions for 365 more days, within new limits counted from zero, sized for deposits up to 100.00 USDC (your cap):`,
              `In USDC/USDT 0.01%: swaps, new positions and withdrawals only within 0.10% of the 30- and 5-minute average price and within 0.40% of 1:1; swaps and new positions worth at most 250.00 USDC a day and 500.00 USDC in total on this approval`,
              `In WETH/USDC 0.30%: swaps, new positions and withdrawals only within 1.00% of the 30- and 5-minute average price; swaps and new positions worth at most 70.00 USDC a day and 350.00 USDC in total on this approval`,
              `In USDC/cbBTC 0.05%: swaps, new positions and withdrawals only within 1.00% of the 30- and 5-minute average price; swaps and new positions worth at most 80.00 USDC a day and 400.00 USDC in total on this approval`,
              `Bridge: it may burn USDC with Circle's CCTP only to your own address on Monad (never to another address, never any fee), at most 20.00 USDC a time and 50.00 USDC in total on this approval; a guardian pause stops it`,
              `Each engine transaction pays at most 0.00052 ETH of network fee (at most 0.1 gwei per gas), from your Safe's ETH; these grants allow 104,064 transactions in all`,
              `The approval it replaces is revoked in the same transaction`,
              `Nothing is moved: your positions stay as they are`,
              `Whatever it collects, mints or swaps is paid to your Safe, never to anyone else`,
            ]),
            policyId: 'conservador-live-v6',
            move: true,
            remote: { chainId: 143, address: FIXTURE_MONAD_SAFE, spec: { chainId: 143, policyId: 'live-wmon-usdc-monad-v6', sessionKey: '0x00000000000000000000000000000000005e5510', validAfter: 1_790_000_000, validUntil: 1_821_536_000, capUsdc: '500000000' } },
          }
        : fixtureTx([
          `Renew Mamoru's approval on your Safe ${FIXTURE_ADDRESS}`,
          `15% of your savings (Growth) goes to your own Safe on Monad, ${FIXTURE_MONAD_SAFE}: same owner (your passkey), created by Mamoru with no other signature`,
          `On Monad Mamoru may only swap and provide liquidity in WMON/USDC 0.30%, near the market price, paid only to that Safe, until 2027-09-21`,
          `USDC crosses only to that Safe, through Circle's bridge (CCTP), at no fee`,
          `Engine key 0x7d3E1bA2c4F5a6B7c8D9e0F1a2B3c4D5e6F7a8B9 may keep doing the same kinds of actions for 365 more days, within new limits counted from zero, sized for deposits up to 100.00 USDC (your cap):`,
          `In USDC/USDT 0.01%: swaps, new positions and withdrawals only within 0.10% of the 30- and 5-minute average price and within 0.40% of 1:1; swaps and new positions worth at most 250.00 USDC a day and 500.00 USDC in total on this approval`,
          `In WETH/USDC 0.30%: swaps, new positions and withdrawals only within 1.00% of the 30- and 5-minute average price; swaps and new positions worth at most 70.00 USDC a day and 350.00 USDC in total on this approval`,
          `In USDC/cbBTC 0.05%: swaps, new positions and withdrawals only within 1.00% of the 30- and 5-minute average price; swaps and new positions worth at most 80.00 USDC a day and 400.00 USDC in total on this approval`,
          `Bridge: it may burn USDC with Circle's CCTP only to your own address on Monad (never to another address, never any fee), at most 20.00 USDC a time and 50.00 USDC in total on this approval; a guardian pause stops it`,
          `Each engine transaction pays at most 0.00052 ETH of network fee (at most 0.1 gwei per gas), from your Safe's ETH; these grants allow 104,064 transactions in all`,
          `The approval it replaces is revoked in the same transaction`,
          `Nothing is moved: your positions stay as they are`,
          `Whatever it collects, mints or swaps is paid to your Safe, never to anyone else`,
      ]),
    ),
  renew: () =>
    answerTo('renew', () =>
      fixtureOp('renew', () => {
        liveState.funding.approval = { validUntil: Math.floor(Date.now() / 1000) + 365 * 86_400, renewDue: false, expired: false }
      }),
    ),
  // otto/mamoru#428: the operator's own lines for a return home and for the owner sale before it (spec 014, copy C4).
  returnHomePrepare: (_k, home) =>
    delay(fixtureTx(["Revoke the engine's 1 session grant(s) on your Safe on Monad: Mamoru stops working there", `Send 449.55 USDC from your Safe on Monad to your Safe on Base ${home}, through Circle's CCTP (about 15-20 minutes, no fee)`, 'On Base, Mamoru puts it to work in your positions there', 'The MON left for gas stays in this Safe'])),
  returnHome: () => answerTo('exit', () => fixtureOp('exit', () => {}), monadState.ops),
  monadSellPrepare: () => delay(fixtureTx(['Sell 120 WMON in your Safe on Monad for at least 3.58 USDC, so all of it can come home'])),
  monadSell: () => answerTo('reduce', () => fixtureOp('reduce', () => {}), monadState.ops),
  feedback: () => delay({ id: `fixture_fb_${liveState.n++}`, received: true as const }),
  guardianStatus: () => delay(signerWorldOn() ? signerStatus(securityStatus()) : securityStatus()),
  // ?behind: the account takes a wallet's proof, and refuses the add because another network is behind.
  backupOwnerChallenge: async (_, { address: backup }) => {
    if (!param('behind')) return noSend()
    const { backupOwnerChallenge } = await import('@mamoru/account/backup-owner')
    const nonce = 'fixture-nonce'
    const issuedAt = new Date().toISOString()
    return { backup: backup as Hex0x, nonce, issuedAt, expiresAt: new Date(Date.now() + 600_000).toISOString(), message: backupOwnerChallenge({ account: FIXTURE_ADDRESS, backup: backup as Hex0x, nonce, issuedAt }) }
  },
  backupOwnerPrepare: () => (param('behind') ? (refusedBehind++, Promise.reject(new ApiRequestError(409, { error: 'Finish adding your last signer on Ethereum first.', code: 'BACKUP_FOLLOWERS_BEHIND' }))) : noSend()),
  backupOwner: noSend,
  // ?behind: known once the add was refused. ?followdiffers: that network has other signers. ?followfails: they could not be read; with &followfailsonce, until the test sets `followAnswers`.
  signerNetworks: () => (param('followfails') && !(param('followfailsonce') && (globalThis as { followAnswers?: boolean }).followAnswers) ? noSend() : delay({ signer: { address: EARLIER, kind: 'wallet' as const, onBase: true }, networks: [{ chainId: 1, ...(refusedBehind ? { state: 'behind' as const, adds: EARLIER } : { state: param('followdiffers') ? ('diverged' as const) : ('in-sync' as const) }) }] })),
  // ?behind: that network cannot be asked the first time after a refusal, and has the signer by the next.
  backupOwnerFollow: (_, { chainId }) => (refusedBehind && followAsked++ % 2 === 0 ? noSend() : ((refusedBehind = 0), delay({ state: 'in-sync' as const, chainId, owners: [EARLIER] }))),
  backupOwnerFollowSubmit: noSend,
  signerRemovePrepare: () => (bump('signerRemovePrepare'), noSend()),
  signerRemove: noSend,
  guardianRemovePrepare: () => (bump('guardianRemovePrepare'), noSend()),
  guardianRemove: noSend,
  guardianCancelPrepare: async (_k, { module = RECOVERY_MODULE_ON_BASE }) => {
    bump('guardianCancelPrepare')
    // As the operator: nothing is built for a module where none waits.
    if (!recoveryFixture || !recoveryRequestsFixture().requests.some((r) => r.chainId === 8453 && r.module === module.toLowerCase())) return noSend()
    const [{ cancelRecoveryTx }, { safeTxHashOf }] = await Promise.all([import('@mamoru/account/guardian'), import('@mamoru/account/backup-owner')])
    const c = cancelRecoveryTx(7n, module as Hex0x)
    return delay({ prepareId: 'fixture', action: 'cancel' as const, module: module as Hex0x, executeAfter: recoveryOnChain()?.executeAfter, safe: RECOVERY_SAFE, chainId: 8453, safeTxHash: safeTxHashOf(RECOVERY_SAFE, 8453, c), tx: { to: c.to, value: '0' as const, data: c.data, operation: c.operation, nonce: '7' }, expiresAt: new Date(Date.now() + 3_600_000).toISOString() })
  },
  guardianCancel: async () => {
    if (!recoveryFixture) return noSend()
    const { asked } = cancelling
    await recoverySet().answer
    cancelling.done = asked
    return delay({ state: 'done' as const, status: securityStatus() })
  },
  recovery: () => Promise.resolve(recoveryScreens),
  recoveryRequests: () => delay(recoveryRequestsFixture()),
  setPasskeyBackup: (_k, done) => {
    liveState.passkeyBackup = done
    return delay({ done })
  },
  recordSecondPasskey: noSend,
  ...(signerWorldOn() ? signerWorld : {}),
}

// ?replay=<prefix> (dev only, otto/mamoru#481): one real account as its owner sees it, from the payloads
// scripts/replay.ts built by running the API loaders over that account's D1 rows (served by the Vite dev server only).
// Funding is the operator's last snapshot; approval, engine state and history are not in D1, so none are shown.
const replayKey = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('replay') : null
if (replayKey) {
  type Replay = { apy: unknown; pools: unknown; session: SessionView; funding: Record<string, FundingView>; yieldLedger: Record<string, unknown>; valueSeries: unknown; vsIdle: unknown }
  const data: Promise<Replay> = fetch(`/__replay/${encodeURIComponent(replayKey)}.json`).then((r) => {
    if (!r.ok) throw new Error(`no replay for ${replayKey}: run bun scripts/replay.ts ${replayKey}`)
    return r.json() as Promise<Replay>
  })
  const notFound = () => new ApiRequestError(404, { error: 'Not found', code: 'ACCOUNT_NOT_FOUND' })
  Object.assign(fixtureClient, {
    config: () => delay({ ...fixtureConfig, fundsGate: 'live', dryRun: false }),
    session: () => data.then((d) => d.session),
    funding: (k: string) => data.then((d) => d.funding[k] ?? Promise.reject(notFound())),
    yieldLedger: (k: string) => data.then((d) => d.yieldLedger[k] ?? Promise.reject(notFound())),
    valueSeries: () => data.then((d) => d.valueSeries),
    vsIdle: () => data.then((d) => d.vsIdle),
    apy: () => data.then((d) => d.apy ?? Promise.reject(notFound())),
    pools: () => data.then((d) => d.pools ?? Promise.reject(notFound())),
    ops: () => delay({ ops: [] }),
  } as Partial<ApiClient>)
}

/** otto/mamoru#481: the v23 account before the operator vouches for its flows: the net and its series are not known. */
export function vsIdlePartial() {
  const v = vsIdleFixture()
  return {
    ...v,
    netDeposited: { ...v.netDeposited, status: 'partial' as const },
    breakdown: { ...v.breakdown, priceMoveUsd: null, netUsd: null },
    status: 'partial' as const,
    notCounted: ['flows' as const],
    values: v.values,
    series: [],
  }
}

/** otto/mamoru#468: see `vsIdle` above. Every figure is in cents, so the rows add up exactly. */
export function vsIdleFixture(down = false) {
  const n = 43
  const today = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate())
  const r2 = (x: number) => Math.round(x * 100) / 100
  const end = down ? -6.4 : 19.16
  const series = Array.from({ length: n }, (_, i) => {
    const t = i / (n - 1)
    const wave = 5.2 * Math.sin(t * 7.5) * (1 - t) - 2.4 * Math.sin(t * 15) * t * (1 - t) * 2 + (((i * 7919) % 13) - 6) * 0.14 + 0.5 * Math.sin(i * 1.7)
    const net = i === n - 1 ? end : r2(end * t + (down ? -wave : wave))
    const feeFrom = 18
    return { day: new Date(today - (n - 1 - i) * 864e5).toISOString().slice(0, 10), netUsd: net, yieldUsd: r2(31.6 * t), costsUsd: r2(-0.84 * t), feeUsd: i < feeFrom ? 0 : r2((-3.16 * (i - feeFrom)) / (n - 1 - feeFrom)) }
  })
  const last = series[n - 1]!
  const deposited = 1020
  // otto/mamoru#486: net deposited by day, a step on each flow: 920 in, 150 more on day 20, 50 out on day 33.
  const depAt = (i: number) => (i < 20 ? 920 : i < 33 ? 1070 : deposited)
  const values = series.map((p, i) => ({ day: p.day, usd: r2(depAt(i) + p.netUsd) }))
  return {
    asOf: new Date().toISOString(),
    totalUsd: r2(deposited + end + 3.16),
    valueUsd: r2(deposited + end),
    netDeposited: { usd: deposited, status: 'complete' as const, since: series[0]!.day },
    since: series[0]!.day,
    breakdown: { feesUsd: last.yieldUsd, priceMoveUsd: r2(end - last.yieldUsd - last.costsUsd - last.feeUsd), costsUsd: last.costsUsd, mamoruFeeUsd: last.feeUsd, netUsd: end },
    pendingUsd: 0,
    savingsUsd: 0,
    pools: [],
    apr: { pct: 14.8, reason: null },
    apr24h: { pct: 17.2, reason: null },
    status: 'complete' as const,
    notCounted: [],
    series,
    values,
  }
}

/**
 * otto/mamoru#519: the benchmarks of the vs-idle fixture, by the same math as the API (web/lib/benchmark.ts), on made-up
 * prices: ETH falls 18 % over the 43 days (the account beats it), BTC rises 9 % (it does not). The flows are the fixture's
 * steps (920 in, 150 more on day 20, 50 out on day 33); for the mix, the day-20 deposit came as ETH.
 */
export function fixtureBenchmarks(v: ReturnType<typeof vsIdleFixture>) {
  const days = v.series.map((p) => p.day)
  const noon = (i: number) => Date.parse(`${days[i]!}T12:00:00.000Z`) / 1000
  const n = days.length - 1
  const path = (start: number, drift: number, wob: number) => new Map(days.map((d, i) => [d, Math.round(start * (1 + (drift * i) / n + wob * Math.sin(i * 0.6)) * 100) / 100]))
  const prices = new Map([['ETH', path(3200, -0.18, 0.02)], ['BTC', path(91_000, 0.09, 0.012)]])
  const flows: BenchFlow[] = [
    { t_s: noon(0), kind: 'in', usd: 920 },
    { t_s: noon(20), kind: 'in', usd: 150 },
    { t_s: noon(33), kind: 'out', usd: 50 },
  ]
  const out: { asset: 'ETH' | 'BTC' | 'mix'; series: { day: string; netUsd: number; holdUsd: number }[] }[] = (['ETH', 'BTC'] as const).flatMap((asset) => {
    const series = benchmarkSeries(asset, flows, v.values, prices)
    return series ? [{ asset, series }] : []
  })
  // vs. mix (Revert-style, #519): day 0 a WETH/USDC position entered with 0.12 ETH + 300 USDC from the deposit, day 20 a
  // re-range funded by its own exit (no change to the basket), day 33 the withdrawal. ?benchmix=na: provenance missing.
  if (mixParam() === 'na') return out
  const eth = (i: number) => prices.get('ETH')!.get(days[i]!)!
  const events: MixEvent[] = [
    { t: noon(0) - 3600, kind: 'deposit', usd: 920 },
    { t: noon(0), kind: 'in', tokens: [['ETH', 0.12], ['USDC', 300]] },
    { t: noon(20) - 3600, kind: 'deposit', usd: 150 },
    { t: noon(20), ord: 1, kind: 'out', tokens: [['ETH', 0.09], ['USDC', 410]] },
    { t: noon(20), ord: 2, kind: 'in', tokens: [['ETH', 0.15], ['USDC', 410 - 0.06 * eth(20)]] },
    { t: noon(33), kind: 'withdrawal', usd: 50 },
  ]
  const mix = mixSeries(events, v.values, prices)
  if (mix) out.push({ asset: 'mix', series: mix })
  return out
}

/** ?benchmix=na: the mix's provenance does not cover the history (the select lists it disabled, with why). */
const mixParam = () => (liveGate && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('benchmix') : null)
export const fixtureMixUnavailable = () => (mixParam() === 'na' ? { mixUnavailable: 'provenance' as const } : {})
