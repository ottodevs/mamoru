import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { statusLineAccount } from '../../src/web/fixtures/money.ts'
import { clockTime, dateAndClock } from '../../src/web/lib/time.ts'
import { engineStatus, idleFacts, IdleNote } from '../../src/web/routes/home.tsx'
import { split } from '../../src/web/lib/money.ts'
import { asMonad, CASES } from './status-line-655.cases.ts'
import { render } from './render.ts'

// otto/mamoru#655: one shape for every account, `{state} {amount} USDC waits {why}. Next check at {HH:MM}.`

describe('the Portfolio status line, every case', () => {
  for (const c of CASES) {
    test(c.name, () => {
      expect(engineStatus(c.f, c.rejoin ?? null)?.line ?? null).toBe(c.after)
      // The idle note under Positions shares the figures: what it says and what it never says.
      if (c.note || c.notNote) {
        const text = render(<IdleNote s={split(c.f, null)} facts={idleFacts(c.f, c.rejoin ?? null)} />).text
        for (const n of c.note ?? []) expect(text).toContain(n)
        for (const n of c.notNote ?? []) expect(text).not.toContain(n)
      }
    })
  }
  test('the dot follows the state: working only when the line says the money is working', () => {
    for (const c of CASES) {
      const s = engineStatus(c.f, c.rejoin ?? null)
      if (!s) continue
      expect(s.tier).toBe(s.line.startsWith('Your money is working.') ? 'working' : 'waiting')
    }
  })
  test('one shape: the state, at most one middle sentence, the next check; never "waiting to be placed"', () => {
    const owner = /(above your|can't read|for your approval|it needs your approval)/
    for (const c of CASES) {
      const line = engineStatus(c.f, c.rejoin ?? null)?.line
      if (!line) continue
      expect(line).not.toContain('to be placed')
      if (owner.test(line) || line.includes('out of range')) continue
      expect(line).toMatch(/^(Your money is working\. )?(\d+\.\d\d USDC (waits .+?|of \w+ left to (buy|sell).*?|is not placed yet)\. )?(Next check at \d\d:\d\d\.|Checked at \d\d:\d\d\.)$/)
    }
  })
  test('the two accounts of the ticket read alike', () => {
    const a = engineStatus(statusLineAccount('a'))!.line
    const b = engineStatus(statusLineAccount('b'))!.line
    expect(a.replace(/0\.26/, 'X').replace(/12:53/, 'T')).toBe(b.replace(/0\.66/, 'X').replace(/12:23/, 'T'))
  })
})

describe('every chain has the same accounting: the rows of Base, run with the money on Monad', () => {
  const eligible = CASES.flatMap((c) => {
    const f = asMonad(c)
    return f ? [{ c, f }] : []
  })
  test('a good part of the table qualifies', () => {
    expect(eligible.length).toBeGreaterThan(30)
  })
  for (const { c, f } of eligible) {
    test(c.name, () => {
      expect(engineStatus(f, c.rejoin ?? null)?.line ?? null).toBe(c.after)
      if (c.note || c.notNote) {
        const text = render(<IdleNote s={split(f, null)} facts={idleFacts(f)} />).text
        for (const n of c.note ?? []) expect(text).toContain(n)
        for (const n of c.notNote ?? []) expect(text).not.toContain(n)
      }
    })
  }
})

describe('what no longer fits on the line stays under Positions', () => {
  test('without the vault minimum (an older operator) the idle note names no minimum', () => {
    const f = CASES.find((c) => c.name.startsWith('A against an older operator'))!.f
    expect(render(<IdleNote s={split(f, null)} facts={idleFacts(f)} />).text).toContain('Idle 0.26 USDC waits for the next move.')
  })
  test('the line and the note use the same amount: account A, read off the text and off the rendered note', () => {
    const f = statusLineAccount('a')
    const line = engineStatus(f)!.line.match(/(\d+\.\d\d) USDC waits to reach the 1\.00 minimum/)![1]
    const note = render(<IdleNote s={split(f, null)} facts={idleFacts(f)} />).text.match(/Idle (\d+\.\d\d) USDC waits to reach the 1\.00 USDC minimum/)![1]
    expect(note).toBe(line)
    expect(line).toBe('0.26')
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
