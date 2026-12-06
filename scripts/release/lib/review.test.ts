import { describe, expect, it } from 'bun:test'
import { namesModel, readSettledPr, redactNames, reviewComment, verdictComment } from './review.ts'

type Pr = { headRefOid: string; title: string }

/** A fake GitHub whose head answers come from a script, one per `gh` read, in call order. */
function fakeGh(views: string[], heads: string[], diffs: (string | Error)[] = []) {
  const calls: string[] = []
  const slept: number[] = []
  let v = 0
  let h = 0
  let d = 0
  return {
    calls,
    slept,
    io: {
      view: async (): Promise<Pr> => {
        calls.push('view')
        return { headRefOid: views[v++]!, title: 't' }
      },
      // Bound to the PR it is given, as review-pr.ts asks GitHub for the diff of that head's sha.
      diff: async (pr: Pr) => {
        calls.push('diff')
        const x = diffs[d++] ?? `diff@${pr.headRefOid}`
        if (x instanceof Error) throw x
        return x
      },
      head: async () => {
        calls.push('head')
        return `${heads[h++]!}\n`
      },
      sleep: async (ms: number) => {
        slept.push(ms)
      },
    },
  }
}

describe('readSettledPr (otto/mamoru#509)', () => {
  it('a head that does not move is read once, with no wait', async () => {
    const gh = fakeGh(['aaa1111'], ['aaa1111'])
    const r = await readSettledPr(gh.io)
    expect(r).toEqual({ pr: { headRefOid: 'aaa1111', title: 't' }, diff: 'diff@aaa1111' })
    expect(gh.calls).toEqual(['view', 'diff', 'head'])
    expect(gh.slept).toEqual([])
  })

  it('right after a push: the head moves between the reads, it waits and pairs the new head with the new diff', async () => {
    // First view still sees the old head; GitHub moves it before the second read. The next attempt is consistent.
    const gh = fakeGh(['old0000', 'new1111'], ['new1111', 'new1111'])
    const r = await readSettledPr(gh.io, { tries: 6, waitMs: 5_000 })
    expect(r).toEqual({ pr: { headRefOid: 'new1111', title: 't' }, diff: 'diff@new1111' })
    expect(gh.calls).toEqual(['view', 'diff', 'head', 'view', 'diff', 'head'])
    expect(gh.slept).toEqual([5_000])
  })

  it('a gh read that fails is retried the same way', async () => {
    const failed = Object.assign(new Error('Failed with exit code 1'), { stderr: Buffer.from('gh: HTTP 502\nmore') })
    const gh = fakeGh(['abc1234', 'abc1234'], ['abc1234'], [failed, 'the diff'])
    const lines: string[] = []
    const r = await readSettledPr({ ...gh.io, log: (l) => lines.push(l) }, { tries: 3, waitMs: 10 })
    expect(r).toEqual({ pr: { headRefOid: 'abc1234', title: 't' }, diff: 'the diff' })
    expect(gh.slept).toEqual([10])
    // gh's stderr, not Bun's "Failed with exit code 1", names the failure.
    expect(lines[0]).toContain('read failed: gh: HTTP 502 while reading the PR')
  })

  it('a head that keeps moving stops after `tries` reads, with every move in the reason and no wait after the last', async () => {
    const gh = fakeGh(['a000000', 'b000000', 'c000000'], ['b000000', 'c000000', 'd000000'])
    const r = await readSettledPr(gh.io, { tries: 3, waitMs: 1 })
    expect('error' in r).toBe(true)
    if (!('error' in r)) return
    expect(r.error).toContain('no stable head after 3 reads')
    expect(r.error).toContain('a000000 -> b000000')
    expect(r.error).toContain('c000000 -> d000000')
    expect(gh.slept).toEqual([1, 1])
  })

  it('logs each wait so the operator sees why it is slow', async () => {
    const lines: string[] = []
    const gh = fakeGh(['old0000', 'new1111'], ['new1111', 'new1111'])
    await readSettledPr({ ...gh.io, log: (l) => lines.push(l) }, { tries: 2, waitMs: 5_000 })
    expect(lines).toEqual(['head moved old0000 -> new1111 while reading the PR: waiting 5s for GitHub to settle (1/2)'])
  })
})

describe('invisible characters and extra names', () => {
  const classes: Record<string, string> = { zwsp: '\u200B', cgj: '\u034F', vs: '\uFE0F', vs2: '\u{E0100}', fillerHangul: '\u3164', fillerFFA0: '\uFFA0', softHyphen: '\u00AD', ctrl: '\u0007', combining: '\u0301', zwj: '\u200D', bidi: '\u202E' }
  for (const [name, ch] of Object.entries(classes)) {
    it(`a name split by ${name} is caught and redacted`, () => {
      const t = `Clau${ch}de and gem${ch}ini`
      expect(namesModel(t)).toBe(true)
      expect(namesModel(redactNames(t))).toBe(false)
    })
  }
  it('a name split by an odd space is caught', () => {
    expect(namesModel('Claude\u1680x')).toBe(true)
    expect(namesModel('Cla\u2060ude')).toBe(true)
  })
  it('google, llm and ai match as words only', () => {
    expect(redactNames("Google's model, an LLM, the AI.")).toBe("reviewer's model, an reviewer, the reviewer.")
    for (const bad of ['AI', 'LLMs', 'AIs', 'an llm.']) expect(namesModel(bad)).toBe(true)
    for (const ok of ['said', 'maintain', 'fail', 'solution', 'neonatal', 'paid', 'https://googleapis.com/x']) expect(namesModel(ok)).toBe(false)
  })
  it('non-ASCII text is published as written; only the name is cut', () => {
    expect(redactNames('año revisión ガ パ 1️⃣ and Claúde')).toBe('año revisión ガ パ 1️⃣ and reviewer')
    expect(redactNames('a\u2028b\u2029 Cla\u200Bude c')).toBe('a\u2028b\u2029 reviewer c')
  })
  it('line and paragraph separators are spaces, so words never merge', () => {
    expect(namesModel('x\u2028AI')).toBe(true)
    expect(namesModel('x\u2029ai\u2028')).toBe(true)
    expect(namesModel('m\u2028ai\u2029n')).toBe(true)
    expect(namesModel('m\u2028ain')).toBe(false)
  })
  it('google is caught inside identifiers, never in URLs or hostnames', () => {
    for (const bad of ['google_x', 'googleGemini', "Google's", 'ask google']) expect(namesModel(bad)).toBe(true)
    for (const ok of ['https://google.com/x', 'www.google.com', 'https://storage.googleapis.com/b', 'lh3.googleusercontent.com', 'https://accounts.google.com']) expect(redactNames(ok)).toBe(ok)
  })
  it('dotless i is read as i for detection', () => {
    expect(namesModel('Gemını')).toBe(true)
    expect(namesModel('Cla\u0131\u0131')).toBe(false)
  })
  it('newlines survive redaction', () => {
    expect(redactNames('a\nClaude\n\nb')).toBe('a\nreviewer\n\nb')
  })
})

describe('public verdict text', () => {
  const sha = 'a'.repeat(40)
  it('review:pr and verdict comments name no model, vendor or tool', () => {
    for (const v of ['APTO', 'NO-GO'] as const) {
      expect(namesModel(reviewComment(v, sha, 'Findings: none.'))).toBe(false)
      expect(namesModel(verdictComment(v, 'peer gate', sha, '2', 'one line'))).toBe(false)
    }
  })
  it('the full review body is redacted, the verdict kept', () => {
    const c = reviewComment('NO-GO', sha, 'Codex said gpt-6-sol, ChatGPT, opus4.5, claude_code, Clau\u200Bde, ｇｅｍｉｎｉ, o4-mini, deepseek.\n\nVERDICT: NO-GO')
    expect(namesModel(c)).toBe(false)
    expect(c).toContain('**Independent review: NO-GO**')
    expect(c).toContain('VERDICT: NO-GO')
  })
  it('--via is an allowlist; --note and --round are guarded', () => {
    for (const bad of ['Codex gpt-6-sol', 'peer gate: opus', 'merge gate, at `' + sha + '`', 'cursor', '']) expect(() => verdictComment('APTO', bad, sha)).toThrow()
    for (const bad of ['Claude4', 'ChatGPT', 'o3', 'a\nb']) expect(() => verdictComment('APTO', 'peer gate', sha, undefined, bad)).toThrow()
    for (const bad of ['2 (Claude Opus)', 'x', '']) expect(() => verdictComment('APTO', 'peer gate', sha, bad || 'x')).toThrow()
  })
})
