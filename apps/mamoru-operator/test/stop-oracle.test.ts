// otto/mamoru#649 (spec 023 SP-11): the automatic stop beside histories whose truth is known. The long run is by hand:
// stop-oracle.run.ts.
import { expect, test } from 'bun:test'
import { closeOf, historyOf, NONE, play, shortest, told, type History, type Step } from './stop-oracle.ts'

/** Null, or what broke and the history that breaks it. */
const broken = async (h: History, seen = { ...NONE }) => {
  const f = await play(h, seen)
  return f && `${f.rule}, step ${f.step}: ${f.said}\n${told(h)}`
}

const READ: Step = { do: 'read', how: 'whole', seconds: 60 }

/** The shortest history of each thing that this found, in the code of `d0374fa4f` or on the way from it. The last ones took 200,000. */
const FOUND: [string, History][] = [
  ['a deposit that was seen, beside a fall and a withdrawal', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 8, steps: [READ, { do: 'out', part: 0.5, how: 'mamoru' }, { do: 'edge', limit: 95 }, { do: 'in', part: 4, how: 'seen' }, READ] }],
  ['the receipt of a harvest, late, at `hand` with a share of 0', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [{ do: 'harvest', part: 1, late: true }, READ, { do: 'trade', who: 'engine', part: 'share', cost: 0 }, { do: 'edge', limit: 48 }, READ, READ, { do: 'out', part: 0.95, how: 'sent' }, READ, { do: 'receipt' }, READ] }],
  ['a read that could not be written, of an account that was emptied', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [READ, { do: 'edge', limit: 4772 }, { do: 'disk', fails: true }, { do: 'out', part: 1, how: 'other' }, READ, { do: 'in', part: 0.3, how: 'seen' }, { do: 'disk', fails: false }, READ] }],
  ['all of it in a token with no price, out for good', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [{ do: 'usdt', back: false }, READ, { do: 'edge', limit: 24 }, READ, { do: 'price', ticks: -3000 }, { do: 'read', how: 'again', seconds: 60 }, { do: 'out', part: 1, how: 'sent' }, READ] }],
  ['the same, taken out through Mamoru', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [READ, { do: 'usdt', back: false }, { do: 'price', ticks: -8000 }, READ, READ, { do: 'out', part: 1, how: 'mamoru' }, READ] }],
  ['a restart after a read that nothing had written', { reentry: 'ema', stable: 700, weth: 300, each: 0, owed: 200, steps: [READ, { do: 'edge', limit: 2355 }, READ, { do: 'edge', limit: 463 }, READ, { do: 'price', ticks: 140 }, READ, { do: 'crash' }, READ] }],
  ['a second zero, while the share in force is not one', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [READ, { do: 'edge', limit: 507 }, READ, { do: 'trade', who: 'engine', part: 'share', cost: 0 }, READ, { do: 'price', ticks: -100 }, READ, { do: 'reverted' }, { do: 'read', how: 'again', seconds: 60 }] }],
  ['the engine trades, the price falls and somebody sells', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [READ, { do: 'trade', who: 'engine', part: 'share', cost: 0 }, { do: 'edge', limit: 331 }, { do: 'trade', who: 'other', part: -0.2, cost: 0.0041404046514071525 }, READ] }],
  ['the same, at a share that should be 0', { reentry: 'ema', stable: 700, weth: 300, each: 0, owed: 0, steps: [{ do: 'read', how: 'behind', seconds: 60 }, { do: 'price', ticks: -4000 }, READ, { do: 'trade', who: 'engine', part: -0.04, cost: 0.003902287708595395 }, { do: 'edge', limit: 447 }, { do: 'trade', who: 'other', part: -0.3, cost: 0.00041611190768890086 }, READ] }],
  ['the engine sells on its way out, after a read that did not count', { reentry: 'ema', stable: 700, weth: 300, each: 0, owed: 0, steps: [{ do: 'read', how: 'again', seconds: 60 }, { do: 'read', how: 'behind', seconds: 60 }, { do: 'edge', limit: 484 }, { do: 'trade', who: 'exit', part: -0.3, cost: 0.003058706060051918 }, READ] }],
  ['a sale whose hash nobody has yet, beside WETH that somebody sent and a rise', { reentry: 'ema', stable: 831, weth: 169, each: 0, owed: 0, steps: [{ do: 'token', part: 0.04 }, READ, { do: 'trade', who: 'engine', part: 0.09604972200468187, cost: 0 }, { do: 'edge', limit: 357 }, { do: 'trade', who: 'other', part: -0.08, cost: 0.0011500270990654827 }, { do: 'price', ticks: -1000 }, READ, { do: 'trade', who: 'engine', part: -0.1, cost: 0.0006348197227343917, late: true }, { do: 'price', ticks: 4000 }, { do: 'token', part: 0.13 }, READ] }],
  ['a restart after a rise and a withdrawal', { reentry: 'hand', stable: 700, weth: 300, each: 166, owed: 0, steps: [READ, { do: 'edge', limit: 272 }, READ, READ, { do: 'price', ticks: 5000 }, { do: 'out', part: 0.8, how: 'mamoru' }, READ, { do: 'price', ticks: -6000 }, { do: 'crash' }, READ] }],
  ['the first price of a token beside a rise', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [{ do: 'usdt', back: false }, READ, { do: 'twap' }, { do: 'price', ticks: 5000 }, { do: 'out', part: 0.4, how: 'other' }, READ] }],
  ['a harvest of the engine, a fall, and a sale with another wallet that is worth less than what an operation may cost', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 333, steps: [READ, { do: 'trade', who: 'engine', part: 'share', cost: 0 }, READ, { do: 'harvest', part: 0.3, late: true }, { do: 'receipt' }, { do: 'edge', limit: 173 }, { do: 'trade', who: 'other', part: -0.02, cost: 0.0010015306260902435 }, READ] }],
  ['cash turned into a token that has its first price, beside a rise and a harvest', { reentry: 'hand', stable: 700, weth: 300, each: 25, owed: 200, steps: [{ do: 'out', part: 0.5, how: 'other' }, { do: 'out', part: 0.2, how: 'mamoru' }, READ, { do: 'edge', limit: 3505 }, { do: 'read', how: 'again', seconds: 60 }, { do: 'twap' }, { do: 'in', part: 4, how: 'seen' }, { do: 'edge', limit: 4288 }, { do: 'usdt', back: false }, { do: 'harvest', part: 1, late: false }, READ] }],
  ['stable tokens that went out, and WETH that somebody sent, before a fall', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 0, steps: [READ, { do: 'usdt', back: false }, READ, { do: 'trade', who: 'engine', part: 'share', cost: 0 }, { do: 'price', ticks: -300 }, READ, { do: 'twap' }, READ, { do: 'trade', who: 'engine', part: 'share', cost: 0, late: true }, READ, { do: 'trade', who: 'other', part: -0.16, cost: 0.0034794269665144387 }, { do: 'edge', limit: 5214 }, READ, { do: 'disk', fails: true }, { do: 'out', part: 1, how: 'other' }, { do: 'token', part: 0.2 }, { do: 'edge', limit: 588 }, { do: 'in', part: 0.1, how: 'seen' }, { do: 'disk', fails: false }, { do: 'trade', who: 'other', part: -0.29, cost: 0.0030404326098505408 }, READ] }],
  ['all of it out, WETH that somebody sent, a fall, and a sale on the way out', { reentry: 'hand', stable: 700, weth: 137, each: 82, owed: 200, steps: [READ, { do: 'out', part: 1, how: 'mamoru' }, { do: 'token', part: 0.1 }, { do: 'edge', limit: 3338 }, { do: 'read', how: 'throws', seconds: 60 }, { do: 'trade', who: 'exit', part: -0.3, cost: 0.0009318014932796359 }, READ] }],
  ['cents under 0.10 for a price alone, beside a token with no price, at `hand`', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 3, steps: [READ, { do: 'price', ticks: -7000 }, { do: 'harvest', part: 0.5, late: true }, READ, { do: 'trade', who: 'engine', part: 'share', cost: 0 }, { do: 'harvest', part: 0.9, late: true }, { do: 'usdt', back: false }, READ, { do: 'token', part: 0.1 }, { do: 'price', ticks: -7000 }, READ] }],
  ['beside a sale of the engine, WETH sent before a rise and bought after it', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [READ, { do: 'trade', who: 'engine', part: 'share', cost: 0 }, { do: 'token', part: 0.03 }, { do: 'price', ticks: 2000 }, { do: 'trade', who: 'other', part: 0.14, cost: 0.002552944662747905 }, READ] }],
  ['an account that was emptied, whose dust rose', { reentry: 'hand', stable: 700, weth: 300, each: 0, owed: 200, steps: [{ do: 'out', part: 1, how: 'other' }, { do: 'token', part: 0.002759550872491673 }, { do: 'out', part: 0.9, how: 'mamoru' }, READ, { do: 'price', ticks: 6000 }, { do: 'token', part: 0.1 }, READ] }],
]
for (const [name, h] of FOUND) test(`found: ${name}`, async () => expect(await broken(h)).toBeNull())

test('histories at random: the share and the high are the ones of the truth, it never buys at a true 0 and never opens `hand` by itself', async () => {
  const seen = { ...NONE }
  for (const [of, many] of [[historyOf, 250], [closeOf, 250]] as const)
    for (let seed = 1; seed <= many; seed++) {
      const h = of(seed)
      const f = await play(h, seen)
      if (f) expect(`${of.name} ${seed}: ${await broken((await shortest(h, f)).history)}`).toBeNull()
    }
  // They reach what the rules are about.
  expect(seen.counted).toBeGreaterThan(2_500)
  expect(seen.zeros).toBeGreaterThan(300)
  expect(seen.locked).toBeGreaterThan(120)
}, 180_000)
