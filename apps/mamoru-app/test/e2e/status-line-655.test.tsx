import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { statusLineAccount } from '../../src/web/fixtures/money.ts'
import { clockTime, dateAndClock } from '../../src/web/lib/time.ts'
import { engineStatus, IdleNote } from '../../src/web/routes/home.tsx'
import { split } from '../../src/web/lib/money.ts'
import { CASES } from './status-line-655.cases.ts'
import { render } from './render.ts'

// otto/mamoru#655: one shape for every account, `{state} {amount} USDC waits {why}. Next check at {HH:MM}.`

describe('the Portfolio status line, every case', () => {
  for (const c of CASES) {
    test(c.name, () => {
      expect(engineStatus(c.f, c.rejoin ?? null)?.line).toBe(c.after)
    })
  }
  test('the dot follows the state: working only when the line says the money is working', () => {
    for (const c of CASES) {
      const s = engineStatus(c.f, c.rejoin ?? null)!
      expect(s.tier).toBe(s.line.startsWith('Your money is working.') ? 'working' : 'waiting')
    }
  })
  test('one shape: the state, at most one middle sentence, the next check; never "waiting to be placed"', () => {
    const owner = /(above your|can't read|for your approval|it needs your approval)/
    for (const c of CASES) {
      const line = engineStatus(c.f, c.rejoin ?? null)!.line
      expect(line).not.toContain('to be placed')
      if (owner.test(line) || line.includes('out of range')) continue
      expect(line).toMatch(/^(Your money is working\. )?(\d+\.\d\d USDC (waits .+?|is not placed yet)\. )?(Next check at \d\d:\d\d\.|Checked at \d\d:\d\d\.)$/)
    }
  })
  test('the two accounts of the ticket read alike', () => {
    const a = engineStatus(statusLineAccount('a'))!.line
    const b = engineStatus(statusLineAccount('b'))!.line
    expect(a.replace(/0\.26/, 'X').replace(/12:53/, 'T')).toBe(b.replace(/0\.66/, 'X').replace(/12:23/, 'T'))
  })
})

describe('what no longer fits on the line stays under Positions', () => {
  test('the fees and the idle USDC under the minimum are both named by the idle note', () => {
    const f = CASES.find((c) => c.name.startsWith('fees and idle under the minimum together'))!.f
    const { text } = render(<IdleNote s={split(f, null)} savingsWait={f.engine!.savingsWait} savingsFloorUsdc={f.engine!.savingsFloorUsdc} />)
    expect(text).toContain('0.66 USDC of collected fees waits to reach 1.00 USDC, then goes to savings.')
    expect(text).toContain('Idle 0.26 USDC waits to reach 1.00 USDC, then goes to savings.')
  })
  test('without the minimum (an older operator) the idle note says what it said', () => {
    const f = statusLineAccount('a')
    expect(render(<IdleNote s={split(f, null)} />).text).toContain('Idle 0.26 USDC waits for the next move.')
  })
  test('with it, account A says why', () => {
    const f = statusLineAccount('a')
    expect(render(<IdleNote s={split(f, null)} savingsFloorUsdc={f.engine!.savingsFloorUsdc} />).text).toContain('Idle 0.26 USDC waits to reach 1.00 USDC, then goes to savings.')
  })
})

describe('the hour is always 24 h, whatever the browser', () => {
  test('a browser in 12 h reads the same line, the same helper serves History-style dates', () => {
    // A child process with a 12 h default locale: its own formatter writes "02:05 PM", ours "14:05".
    const probe = `
      import { clockTime, dateAndClock } from ${JSON.stringify(join(import.meta.dir, '../../src/web/lib/time.ts'))}
      const iso = '2026-12-30T14:05:00Z'
      const own = new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
      console.log(JSON.stringify({ own, clock: clockTime(iso), dated: dateAndClock(new Date(iso)), night: clockTime('2026-12-30T00:07:00Z') }))
    `
    const r = spawnSync(process.execPath, ['-e', probe], { env: { ...process.env, TZ: 'UTC', LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8' }, encoding: 'utf8' })
    expect(r.status).toBe(0)
    const out = JSON.parse(r.stdout.trim()) as { own: string; clock: string; dated: string; night: string }
    expect(out.own).toMatch(/PM$/)
    expect(out.clock).toBe('14:05')
    expect(out.dated).toMatch(/14:05$/)
    expect(out.night).toBe('00:07')
  })
  test('here too, whatever this machine uses', () => {
    const iso = new Date(2026, 11, 30, 14, 5).toISOString()
    expect(clockTime(iso)).toBe('14:05')
    expect(clockTime(new Date(2026, 11, 30, 0, 7).toISOString())).toBe('00:07')
    expect(dateAndClock(new Date(2026, 11, 30, 9, 3))).toMatch(/09:03$/)
  })
})
