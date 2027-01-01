// otto/mamoru#667: the sign-up is paid from the first deposit. The cost is said before the signature (the most it can be),
// exactly on the deposit screen, and in the history once paid; with the flag off every screen reads as before.
import { describe, expect, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import { activateLine, activateNever, signatureCopy } from '../../src/web/lib/signature.ts'
import { historyRows } from '../../src/web/lib/history.ts'
import { addCopy, DepositDetails } from '../../src/web/routes/add-money.tsx'
import { ActivateScope } from '../../src/web/routes/home.tsx'
import { CreateAccount } from '../../src/web/routes/onboarding.tsx'
import { render } from './render.ts'

const noop = () => {}
const RELAYER = `0x${'11'.repeat(20)}`
/** The line as the operator writes it (apps/mamoru-operator/src/operator.ts, planActivate). */
const PAID = [
  'Create your Safe 0x5Af7f6b6D7bD4c8B1a1a1a1a1a1a1a1a1a1a1a1a on Base',
  `Pay 1.53 USDC from your first deposit to Mamoru's relayer ${RELAYER}, once: 0.18 USDC for the network fees of creating your account and 1.35 USDC for the ETH it puts in your Safe as its gas reserve`,
]
const create = (x: Partial<Parameters<typeof CreateAccount>[0]> = {}) => render(<CreateAccount phase="idle" error={null} summary={null} onStart={noop} onSignIn={noop} {...x} />)

describe('the create card', () => {
  test('says the most it can cost, in view and not behind "What you sign"', () => {
    const { html } = create({ startCostMaxUsdc: '3000000' })
    const line = signatureCopy.create.costUpTo('3000000')
    expect(line).toContain('up to 3 USDC')
    expect(html.indexOf('data-testid="start-cost"')).toBeGreaterThan(0)
    expect(html.indexOf('data-testid="start-cost"')).toBeLessThan(html.indexOf('data-testid="sign-details"'))
  })

  test('with the lines to sign, the exact figure, and the promise is about the rest', () => {
    const { text } = create({ phase: 'retry', startCostMaxUsdc: '3000000', summary: PAID, startCostUsdc: '1530000' })
    expect(text).toContain(signatureCopy.create.cost('1.53'))
    expect(text).not.toContain('up to 3 USDC')
    expect(text).toContain(signatureCopy.activate.neverElse)
    expect(text).not.toContain(signatureCopy.activate.never)
  })

  test('nothing about a cost with the flag off, nor when the signed lines pay none', () => {
    expect(create().html).not.toContain('start-cost')
    const unpriced = create({ phase: 'retry', startCostMaxUsdc: '3000000', summary: [PAID[0]!] })
    expect(unpriced.html).not.toContain('start-cost')
    expect(unpriced.text).toContain(signatureCopy.activate.never)
  })
})

describe('what the approval pays', () => {
  test('comes from the prepared approval, never read out of its prose', () => {
    expect(activateLine(PAID, '1530000')).toContain(signatureCopy.activate.cost('1.53'))
    expect(activateLine(PAID)).not.toContain(signatureCopy.activate.cost('1.53'))
    expect(activateNever('1530000')).toBe(signatureCopy.activate.neverElse)
    expect(activateNever()).toBe(signatureCopy.activate.never)
  })

  test('a start from the Portfolio says it too', () => {
    const { text } = render(<ActivateScope summary={PAID} startCostUsdc="1530000" />)
    expect(text).toContain(signatureCopy.activate.cost('1.53'))
    expect(text).toContain(signatureCopy.activate.neverElse)
    expect(text).not.toContain(signatureCopy.activate.never)
  })
})

describe('the deposit screen', () => {
  const address = `0x${'5a'.repeat(20)}`
  test('the exact cost, what of it stays in the account, and the least to send', () => {
    const { text } = render(<DepositDetails address={address} start={{ startCostUsdc: '1530000', startReserveUsdc: '1350000', deployMinUsdc: '2530000' }} />)
    expect(text).toContain('1.53 USDC of your first deposit sets up your account, once: 0.18 USDC of network fees, and 1.35 USDC that stays in your account for the next ones.')
    expect(text).toContain('Send at least 2.53 USDC to start.')
  })

  test('only fees when nothing stays; nothing at all when the approval pays none', () => {
    expect(addCopy.startCost('180000', undefined)).toBe('0.18 USDC of your first deposit sets up your account, once, in network fees.')
    expect(render(<DepositDetails address={address} start={{ deployMinUsdc: '1000000' }} />).html).not.toContain('start-cost')
  })
})

describe('the history', () => {
  const op = (x: Partial<OpView> = {}): OpView => ({ opId: 'own-1', kind: 'activate', state: 'confirmed', updatedAt: '2027-01-02T10:00:00.000Z', startCostUsdc: '1530000', startReserveUsdc: '1350000', ...x })
  const detail = (o: OpView) => historyRows([o]).map((r) => r.detail)

  test('a paid sign-up says what it took and what stayed; one that failed or paid none says nothing', () => {
    expect(detail(op())).toEqual(['Set-up 1.53 USDC · 1.35 of it kept in your account for network fees'])
    expect(detail(op({ state: 'failed' }))).toEqual([null])
    expect(detail(op({ startCostUsdc: undefined, startReserveUsdc: undefined }))).toEqual([null])
  })
})
