import { describe, expect, test } from 'bun:test'
import type { FundingView } from '@mamoru/domain'
import { ApprovalRow, signCases } from '../../src/web/routes/home.tsx'
import { SignBanner } from '../../src/web/components/sign-banner.tsx'
import { render } from './render.ts'

// otto/mamoru#470: NEEDS YOUR SIGNATURE, one at a time, the most urgent first.
type Approval = NonNullable<FundingView['approval']>
const a = (over: Partial<Approval> = {}): Approval => ({ validUntil: Math.floor(Date.now() / 1000) + 86_400 * 9, ...over }) as Approval

describe('signCases', () => {
  test('an approval that has stopped Mamoru goes before Start; one running out before Leave Monad; a mix change last', () => {
    for (const stopped of [a({ paused: true }), a({ expired: true }), a({ usage: { action: 'collect', pool: null, spent: true } as Approval['usage'] })]) {
      expect(signCases({ approval: stopped, start: true, one: false, leave: true })).toEqual(['approval', 'start', 'leave'])
    }
    expect(signCases({ approval: a({ renewDue: true }), start: false, one: false, leave: true })).toEqual(['approval', 'leave'])
    expect(signCases({ approval: a({ upgrade: true }), start: false, one: false, leave: true })).toEqual(['leave', 'approval'])
    expect(signCases({ approval: a({ missing: 2 }), start: true, one: false, leave: false })).toEqual(['start', 'approval'])
    expect(signCases({ approval: null, start: false, one: true, leave: false })).toEqual(['one'])
    expect(signCases({ approval: null, start: false, one: false, leave: false })).toEqual([])
  })
  test('otto/mamoru#516: a stopped account comes after an approval that has stopped Mamoru, before renewals due', () => {
    expect(signCases({ approval: a({ paused: true }), stopped: true, start: false, one: false, leave: false })).toEqual(['approval', 'stopped'])
    expect(signCases({ approval: a({ expired: true }), stopped: true, start: false, one: false, leave: true })).toEqual(['approval', 'stopped', 'leave'])
    expect(signCases({ approval: a({ renewDue: true }), stopped: true, start: false, one: false, leave: false })).toEqual(['stopped', 'approval'])
    expect(signCases({ approval: null, stopped: true, start: false, one: false, leave: false })).toEqual(['stopped'])
    // Start's one approval still open goes first; the stopped note then stays in the frame (see tabs.test.tsx).
    expect(signCases({ approval: null, stopped: true, start: false, one: true, leave: false })).toEqual(['one', 'stopped'])
    expect(signCases({ approval: null, stopped: false, start: false, one: false, leave: false })).toEqual([])
  })
})

describe('the band', () => {
  test('kicker, sentence, the line under it and one SIGN; "1 of 2" only with two waiting', () => {
    const one = render(<ApprovalRow approval={a({ renewDue: true })} onOpen={() => {}} pos={{ i: 1, n: 1 }} />)
    expect(one.text).toMatch(/^Needs your signature Mamoru's approval ends on .+\. Renew it so your money keeps working\. One tap with your passkey\. Nothing moves\. Sign$/)
    expect(one.text).not.toContain('of 1')
    const two = render(<ApprovalRow approval={a({ renewDue: true })} onOpen={() => {}} pos={{ i: 1, n: 2 }} />)
    expect(two.text).toContain('Needs your signature 1 of 2')
  })
  test('no green or red in it; nothing to close it with', () => {
    const { html } = render(<SignBanner sentence="x" sub="y" onSign={() => {}} />)
    expect(html).not.toMatch(/emerald|alert|pos|neg/)
    expect(html).not.toMatch(/Close|Later|×/)
    expect(html.match(/<button/g)).toHaveLength(1)
  })
})
