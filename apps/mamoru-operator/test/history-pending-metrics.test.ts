// otto/mamoru#486: an account's engine entering and leaving history-pending is one log line each, and /metrics engines[]
// says how many positions are pending and since when (the coordinator rolls back on > 1 h after a deploy).
import { describe, expect, test } from 'bun:test'
import { EngineHealthTracker, historyTransitionLine } from '../src/metrics.ts'

describe('history pending in the engine health (otto/mamoru#486)', () => {
  test('one line on entering, none while it stays, one on leaving; the snapshot counts it and says since when', () => {
    const t = new EngineHealthTracker()
    const t0 = Date.parse('2026-12-03T20:00:00Z')
    expect(t.snapshot('acc-1', t0)).toMatchObject({ historyPending: 0, historyPendingSince: null })
    const lines: string[] = []
    const review = (count: number, at: number, why = 'mint unknown') => {
      const line = historyTransitionLine('acc-1', t.history('acc-1', count, at), count, why)
      if (line) lines.push(line)
    }
    review(0, t0)
    review(3, t0 + 1_000)
    expect(t.snapshot('acc-1', t0 + 2_000)).toMatchObject({ historyPending: 3, historyPendingSince: '2026-12-03T20:00:01.000Z' })
    // Fewer pending, still pending: no line, same since.
    review(1, t0 + 60_000, 'pre-activation history')
    expect(t.snapshot('acc-1', t0 + 61_000)).toMatchObject({ historyPending: 1, historyPendingSince: '2026-12-03T20:00:01.000Z' })
    review(0, t0 + 301_000)
    review(0, t0 + 400_000)
    expect(t.snapshot('acc-1', t0 + 401_000)).toMatchObject({ historyPending: 0, historyPendingSince: null })
    expect(lines).toEqual(['[engine acc-1] history pending: 3 positions (mint unknown)', '[engine acc-1] history complete after 300 s'])
    // Another account is its own.
    expect(t.snapshot('acc-2', t0)).toMatchObject({ historyPending: 0, historyPendingSince: null })
  })
})
