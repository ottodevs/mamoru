// otto/mamoru#617 (dev and tests only): the strategies on a fixture account, ?strategies=<case> with VITE_FIXTURE_GATE=live.
//   offered   half in the vault, 40 % in WETH / USDC, nothing chosen: the notice on Portfolio (add &security=l0 for none)
//   kept      the same, after `Keep my pools`
//   vault     on `100% vault`; mix: on `70 / 30`
//   nocost    offered, with a history that says nothing of what an operation costs
//   refused   the Worker says no before the approval; expired: it says no to the first approval
//   unsure    the first approval is taken and its answer is lost; silent: it is lost and nothing was taken
//   unread    the first approval is taken, and the strategy cannot be read just after it
//   slow      an approval takes five seconds to be answered (&late=approval:<ms> for another time); slowno: it is refused then (the first one; `70 / 30` with &lost=never)
//   never     the first approval is cut with no answer, after five seconds here and the client's own limit in the app (&late=approval:<ms>)
//   fails     the first `70 / 30` is taken, and it does not go through a few seconds later; beaten: because a Stop got there first, and Mamoru runs again some seconds after that
//   failed    a `70 / 30` approved an hour ago did not go through (an approval takes as long as with `slow`); failedno: and the next approval is refused; later: and `100% vault` was chosen after it.
//             The first read of the strategy comes some seconds after the rest
//   adrift    the first `100% vault` is cut with no answer at once, and it gets there as late as an answer with `slow`; failedadrift: the same, after a `70 / 30` that failed
//   fallen    the first `70 / 30` is answered, as late as with `slow`, as one that did not go through, and the history does not have it
//   stops     the account stops while its approval is on its way, which takes as long as with `slow`
//   paused    a guardian had paused Mamoru: signing `70 / 30` ends that
// An approval runs its change in front of you: a few steps, then the new mix. `window.strategyCalls` lists what was asked for.
// `window.strategyWorld`: `elsewhere(s)` is a choice of another device; `deaf`: the strategy cannot be read; `turnsUp(id)`: the history has an earlier `70 / 30`, and the account runs on its policy
// if it is confirmed, while its choice is not stored; `halts()`: it does not run any more, with no Stop in the history.
import type { FundingView, Hex0x, OpView, OwnerTxToSign, StrategyChoiceView, StrategyMoveInput, StrategyView } from '@mamoru/domain'
import { ApiRequestError, type ApiClient } from '../api/client.ts'
import { choiceOf, idOf, MIX_POLICY } from '../lib/strategy-choice.ts'
import type { StrategyId } from '../lib/strategies.ts'
import { FIXTURE_ADDRESS } from './empty-account.ts'
import { dashboardHeld, dashboardV23, heldOps, strategyOps, v23Ops } from './money.ts'

export const STRATEGY_CASES = ['offered', 'kept', 'vault', 'mix', 'nocost', 'refused', 'expired', 'unsure', 'silent', 'unread', 'slow', 'slowno', 'never', 'fails', 'beaten', 'failed', 'failedno', 'failedadrift', 'later', 'adrift', 'fallen', 'stops', 'paused'] as const
export type StrategyCase = (typeof STRATEGY_CASES)[number]

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()

/** The account of the v23 dashboard on Base alone, before a choice: a vault, a WETH / USDC position and some USDC. */
export function strategyFunding(at: 'pools' | StrategyId, now: number = Date.now()): FundingView {
  const { money: _money, ...pools } = dashboardV23(now)
  const f = { ...pools, approval: { ...pools.approval!, policyId: 'conservador-live-v8' } }
  if (at === 'pools') return f
  const vault = (usdc: string) => ({ ...f.positions[0]!, amountUsdc: usdc, valueUsdc: usdc, amounts: [{ token: 'USDC', amount: usdc, decimals: 6, valueUsdc: usdc }] })
  if (at === 'vault') return { ...f, positions: [vault('867300000')] }
  const held = dashboardHeld(now)
  return {
    ...f,
    approval: held.approval!,
    cbbtc: '260200',
    idle: [...f.idle!, { token: 'cbBTC', amount: '260200', decimals: 8, valueUsdc: '260200000', held: true }],
    positions: [vault('606900000')],
  }
}

/** Two operations of the last days with what they cost, as the operator reads it from their receipts. */
const paid = (): OpView[] =>
  v23Ops().map((o) => (o.opId.includes('op-16') || o.opId.includes('op-18') ? { ...o, facts: { at: o.updatedAt, gasWei: '1', gasUsdc: '14000', fees: [] } } : { ...o, facts: undefined }))

const no = (status: number, code: string, error: string) => Promise.reject(new ApiRequestError(status, { error, code }))
const lost = () => Promise.reject(new TypeError('Failed to fetch'))

type Methods = Pick<ApiClient, 'strategy' | 'strategyKeep' | 'strategyChallenge' | 'strategyChoose' | 'strategyMovePrepare' | 'strategyMove'>

/** As the operator makes them: the time first, so a later one is greater. */
export const fixtureApprovalId = (n: number, at: number = Date.now()): string => at.toString(16).padStart(12, '0') + n.toString(16).padStart(32, '5a7e')

export function strategiesFixture(start: StrategyCase, delay: <T>(v: T) => Promise<T>, lateMs = 5_000): { methods: Methods; funding: () => FundingView; ops: () => OpView[] } {
  const row = (id: number, s: StrategyId, min: number): StrategyChoiceView => {
    const c = choiceOf(s)
    return { id, strategy: c.strategy, policyId: c.strategy === 'policy' ? c.policyId : null, approvedAt: ago(min) }
  }
  let mix: 'pools' | StrategyId = start === 'vault' || start === 'later' ? 'vault' : start === 'mix' ? 'mix' : 'pools'
  let ops: OpView[] = start === 'vault' ? [...strategyOps('done'), ...v23Ops()] : start === 'mix' ? heldOps() : start === 'nocost' ? v23Ops().map((o) => ({ ...o, facts: undefined })) : paid()
  let choices: StrategyChoiceView[] = start === 'vault' ? [row(7, 'vault', 14)] : start === 'mix' ? [row(11, 'mix', 56), row(9, 'vault', 60 * 24 * 9)] : start === 'failed' || start === 'failedno' || start === 'failedadrift' ? [row(19, 'mix', 60)] : start === 'later' ? [row(20, 'vault', 30), row(19, 'mix', 60)] : []
  let kept = start === 'kept'
  let first = true
  /** The owner's transaction for `70 / 30` is on chain; its trades are not. */
  let signed = false
  let stopped = false
  const calls: string[] = []
  const late = <T>(v: () => T | Promise<T>) => new Promise<void>((r) => setTimeout(r, lateMs)).then(v)
  /** Refused on its way: nothing was taken. */
  const refusedLate = () => {
    first = false
    return late(() => no(409, 'BRIDGE_IN_FLIGHT', 'USDC is on its way between your networks. Choose once it lands.'))
  }
  if (typeof window !== 'undefined') (window as { strategyCalls?: string[] }).strategyCalls = calls
  let unread = 0
  let slowRead = start === 'failed' || start === 'later'
  const view = (): StrategyView => ({ choice: choices[0] ?? null, keptPools: kept, choices })
  // Its choice was kept, as the Worker keeps it once the operator has the transaction.
  if (start.startsWith('failed') || start === 'later') ops = [{ opId: 'own-98-renew', prepareId: fixtureApprovalId(98, Date.now() - 61 * 60_000), kind: 'renew', state: 'failed', code: 'OWNER_TX_REVERTS', strategyMove: true, updatedAt: ago(59) }, ...ops]
  /** What stays in it while the engine works. */
  let base = ops

  const take = (s: StrategyId) => {
    const c = { ...row((choices[0]?.id ?? 20) + 1, s, 0), approvedAt: new Date().toISOString() }
    choices = [c, ...choices]
    return c
  }
  /** The engine's part, step by step, tied to the row of the choice. */
  const run = (c: StrategyChoiceView, after = 0) => {
    const s = idOf(c)
    if (mix === s) return
    const own = (list: OpView[], state: 'running' | 'done') => list.filter((o) => o.choice).map((o) => ({ ...o, updatedAt: new Date().toISOString(), choice: { id: c.id, strategy: c.strategy, [state]: true as const } }))
    const steps = s === 'vault' ? strategyOps : () => heldOps()
    setTimeout(() => {
      if (choices[0]?.id === c.id) ops = [...own(steps('running'), 'running'), ...base]
    }, after + 1500)
    setTimeout(() => {
      if (choices[0]?.id !== c.id) return
      ops = [...own(steps('done'), 'done'), ...base]
      mix = s
    }, after + 9000)
  }

  const world: { elsewhere: (s: StrategyId) => void; turnsUp: (id: string, state?: 'submitted' | 'failed') => void; halts: () => void; deaf: boolean } = {
    elsewhere: (s) => void take(s),
    turnsUp: (id, state) => {
      const op: OpView = { opId: 'own-97-renew', prepareId: id, kind: 'renew', state: state ?? 'confirmed', ...(state === 'failed' ? { code: 'OWNER_TX_REVERTS' } : {}), strategyMove: true, updatedAt: ago(state ? 0 : 9) }
      base = [op, ...base]
      ops = [op, ...ops]
      if (!state) signed = true
    },
    halts: () => void (stopped = true),
    deaf: false,
  }
  if (typeof window !== 'undefined') (window as { strategyWorld?: typeof world }).strategyWorld = world

  const methods: Methods = {
    strategy: () => {
      calls.push('strategy')
      if (world.deaf) return delay(null).then(() => no(503, 'UNAVAILABLE', 'Mamoru could not read your strategy just now.'))
      if (unread > 0) {
        unread--
        return delay(null).then(() => no(503, 'UNAVAILABLE', 'Mamoru could not read your strategy just now.'))
      }
      if (slowRead) {
        slowRead = false
        return new Promise<void>((r) => setTimeout(r, 2_500)).then(() => delay(view()))
      }
      return delay(view())
    },
    strategyKeep: () => {
      calls.push('keep')
      kept = true
      return delay(view())
    },
    strategyChallenge: (_k, choice) => {
      calls.push(`challenge:${choice.strategy}`)
      if (choices[0] && choices[0].strategy === choice.strategy) return delay(null).then(() => no(409, 'STRATEGY_IN_FORCE', 'Your account already runs this strategy.'))
      if (start === 'refused' && first) {
        first = false
        return delay(null).then(() => no(409, 'BRIDGE_IN_FLIGHT', 'USDC is on its way between your networks. Choose once it lands.'))
      }
      return delay({ challenge: 'Zml4dHVyZS1jaGFsbGVuZ2UtMzItYnl0ZXMtbG9uZy0wMDk', token: 'fixture', rpId: 'localhost', expiresAt: new Date(Date.now() + 300_000).toISOString(), credentialIds: ['Zml4dHVyZQ'] })
    },
    strategyChoose: (_k, body) => {
      calls.push(`choose:${body.strategy}`)
      const s: StrategyId = body.strategy === 'vault' ? 'vault' : 'mix'
      if (first && start === 'expired') {
        first = false
        return delay(null).then(() => no(409, 'STRATEGY_CHALLENGE_EXPIRED', 'This approval expired. Nothing changed. Approve it again.'))
      }
      if (first && start === 'silent') {
        first = false
        return delay(null).then(lost)
      }
      if (first && (start === 'slowno' || start === 'failedno')) return refusedLate()
      if (first && start === 'never') {
        first = false
        return late(() => Promise.reject(new DOMException('signal timed out', 'TimeoutError')))
      }
      if (first && start.endsWith('adrift')) {
        first = false
        setTimeout(() => run(take(s)), lateMs)
        return delay(null).then(lost)
      }
      const c = take(s)
      if (start === 'stops') stopped = true
      // The engine begins once it was answered.
      run(c, start === 'slow' || start === 'failed' ? lateMs : 0)
      if (first && start === 'unsure') {
        first = false
        return delay(null).then(lost)
      }
      if (first && start === 'unread') {
        first = false
        unread = 3
      }
      return ['slow', 'stops', 'failed'].includes(start) ? late(view) : delay(view())
    },
    strategyMovePrepare: () => {
      calls.push('move-prepare')
      const tx: OwnerTxToSign = {
        safe: FIXTURE_ADDRESS,
        chainId: 8453,
        // Its salts are new each time, so its hash is too.
        safeTxHash: `0x${calls.length.toString(16).padStart(64, 'c')}` as Hex0x,
        credentialIds: ['Zml4dHVyZQ'],
        summary: [
          ...(start === 'paused' ? ['A guardian key has paused Mamoru on this Safe. This approval ends that pause: approve it only if you know why it was paused'] : []),
          `Change the strategy of your Safe ${FIXTURE_ADDRESS} to 70 / 30: 70% USDC lent in the vaults, 30% bitcoin, held as cbBTC`,
          'Engine key 0x5a7e000000000000000000000000000000000001 may act for 365 days, within limits sized for deposits up to 5,000.00 USDC (your cap)',
          'It may buy and sell cbBTC only within 1.00% of the average market price, at most 3,000.00 USDC a day and 15,000.00 USDC in total',
          'It opens no position in any pool',
          'It closes your 1 open position',
          'The approval it replaces is revoked in the same transaction',
          'Whatever it takes out, buys or sells stays in your Safe, never with anyone else',
        ],
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        prepareId: fixtureApprovalId(calls.length),
        policyId: MIX_POLICY,
        strategyMove: { policyId: MIX_POLICY, ...(start === 'paused' ? { pauseEnds: true } : {}) } as StrategyMoveInput,
      }
      return delay(tx)
    },
    strategyMove: (_k, body) => {
      calls.push('move')
      const unknown = () => no(504, 'SEND_UNKNOWN', 'Mamoru is checking it. Look at your account before you approve again.')
      if (first && start === 'silent') {
        first = false
        return delay(null).then(unknown)
      }
      if (first && (start === 'slowno' || start === 'failedno')) return refusedLate()
      if (first && start === 'fallen') {
        first = false
        return late(() => ({ opId: 'own-130-renew', prepareId: body.prepareId, kind: 'renew', state: 'failed', code: 'OWNER_TX_REVERTS', strategyMove: true, updatedAt: new Date().toISOString() }) as OpView)
      }
      const c = take('mix')
      if (first && (start === 'fails' || start === 'beaten')) {
        first = false
        const op: OpView = { opId: `own-${100 + c.id}-renew`, prepareId: body.prepareId, kind: 'renew', state: 'submitted', strategyMove: true, updatedAt: new Date().toISOString() }
        ops = [op, ...base]
        setTimeout(() => {
          stopped = start === 'beaten'
          setTimeout(() => (stopped = false), 10_000)
          const at = new Date().toISOString()
          ops = [
            ...(stopped ? [{ opId: `own-${101 + c.id}-exit`, prepareId: fixtureApprovalId(calls.length), kind: 'exit', state: 'confirmed', txHash: `0x${'e'.repeat(64)}`, updatedAt: at } as OpView] : []),
            { ...op, state: 'failed', code: stopped ? 'SAFE_NONCE_MOVED' : 'OWNER_TX_REVERTS', updatedAt: at },
            ...base,
          ]
        }, 4000)
        return delay(op)
      }
      if (start === 'stops') stopped = true
      setTimeout(() => {
        signed = true
        op.state = 'confirmed'
        op.txHash = `0x${'d'.repeat(64)}` as Hex0x
        op.updatedAt = new Date().toISOString()
      }, 4000)
      const op: OpView = { opId: `own-${100 + c.id}-renew`, prepareId: body.prepareId, kind: 'renew', state: 'submitted', strategyMove: true, choice: { id: c.id, strategy: 'policy', running: true }, updatedAt: new Date().toISOString() }
      ops = [op, ...base]
      run(c, 4000)
      // Lost on its way back: the history has it.
      if (first && start === 'unsure') {
        first = false
        return delay(null).then(unknown)
      }
      return start === 'slow' || start === 'stops' ? late(() => op) : delay(op)
    },
  }
  return { methods, funding: () => ({ ...strategyFunding(mix), ...(signed ? { approval: strategyFunding('mix').approval! } : {}), ...(stopped ? { active: false } : {}) }), ops: () => ops }
}
