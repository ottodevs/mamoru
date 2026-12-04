import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, parseAbi, zeroAddress, type Address, type Hex, type Log } from 'viem'
import { address, baseRegistry } from '@mamoru/registry'
import { principalFromLogs, type PrincipalMove } from '../../../mamoru-operator/src/principal.ts'
import { writePrincipal, type PrincipalWire } from '../../src/api/principal-ledger.ts'
import { mixSeries, type MixEvent } from '../../src/web/lib/mix-basket.ts'
import { memoryD1 } from './d1.ts'

// otto/mamoru#519: "vs. mix", Revert-style. The ticket's worked fixtures, the rebalance proven from receipt fixtures (the
// events a real mint and re-range emit, read by the operator's own principalFromLogs), and the D1 recording.

const t = (day: string, h = 12) => Date.parse(`${day}T${String(h).padStart(2, '0')}:00:00.000Z`) / 1000
const prices = (byDay: Record<string, { ETH?: number; BTC?: number }>) => {
  const m = new Map<string, Map<string, number>>([['ETH', new Map()], ['BTC', new Map()]])
  for (const [d, p] of Object.entries(byDay)) for (const [a, v] of Object.entries(p)) m.get(a)!.set(d, v!)
  return m
}
const vals = (byDay: Record<string, number>) => Object.entries(byDay).map(([day, usd]) => ({ day, usd }))
const P = prices({ '2026-11-01': { ETH: 2000, BTC: 60_000 }, '2026-11-02': { ETH: 2000, BTC: 60_000 }, '2026-11-03': { ETH: 2400, BTC: 70_000 }, '2026-11-04': { ETH: 2400, BTC: 70_000 } })

// (1) two positions from two deposits; (2) a re-range of A funded by A's exit; (3) a withdrawal; (4) fees re-entered.
const base: MixEvent[] = [
  { t: t('2026-11-01', 9), kind: 'deposit', usd: 1000 },
  { t: t('2026-11-01', 10), kind: 'in', tokens: [['ETH', 0.25], ['USDC', 500]] }, // A
  { t: t('2026-11-02', 9), kind: 'deposit', usd: 600 },
  { t: t('2026-11-02', 10), kind: 'in', tokens: [['BTC', 0.005], ['USDC', 300]] }, // B
]

describe('mixSeries (otto/mamoru#519)', () => {
  test('(1) two positions from fresh capital: the basket is their entry amounts plus the idle USDC', () => {
    const s = mixSeries(base, vals({ '2026-11-01': 1000, '2026-11-02': 1600, '2026-11-03': 1700 }), P)!
    expect(s.map((p) => p.holdUsd)).toEqual([1000, 1600, 1750])
    expect(s.at(-1)!.netUsd).toBe(-50)
  })

  test('(2) a re-range of A funded by A\'s exit changes nothing: no double count', () => {
    const rerange: MixEvent[] = [
      ...base,
      { t: t('2026-11-03', 10), ord: 1, kind: 'out', tokens: [['ETH', 0.2], ['USDC', 600]] }, // A closes: worth 1,080
      { t: t('2026-11-03', 10), ord: 2, kind: 'in', tokens: [['ETH', 0.3], ['USDC', 360]] }, // A' opens from it: 1,080
    ]
    expect(mixSeries(rerange, vals({ '2026-11-03': 1700 }), P)!.at(-1)!.holdUsd).toBe(1750)
    // Counted as fresh it would add A' on top of A's entry: the double count this rule forbids.
    const naive: MixEvent[] = [...base, { t: t('2026-11-03', 10), kind: 'deposit', usd: 1080 }, { t: t('2026-11-03', 11), kind: 'in', tokens: [['ETH', 0.3], ['USDC', 360]] }]
    expect(mixSeries(naive, vals({ '2026-11-03': 1700 }), P)!.at(-1)!.holdUsd).toBe(2830)
  })

  test('(3) a withdrawal sells the basket pro rata, worth exactly what was withdrawn', () => {
    const s = mixSeries([...base, { t: t('2026-11-04', 10), kind: 'withdrawal', usd: 175 }], vals({ '2026-11-04': 1500 }), P)!
    expect(s.at(-1)!.holdUsd).toBe(1575)
  })

  test('(4) collected fees re-entered are recycled, never fresh capital', () => {
    const s = mixSeries([...base, { t: t('2026-11-03', 9), kind: 'fee', usd: 30 }, { t: t('2026-11-03', 10), kind: 'in', tokens: [['ETH', 0.00625], ['USDC', 15]] }], vals({ '2026-11-03': 1730 }), P)!
    expect(s.at(-1)!.holdUsd).toBe(1750)
  })

  test('a top-up larger than what came back: only the excess is fresh', () => {
    // A exits for 1,080; A' enters with 1,580 (500 more, from idle fresh USDC: the 2nd deposit before B).
    const ev: MixEvent[] = [
      { t: t('2026-11-01', 9), kind: 'deposit', usd: 1500 },
      { t: t('2026-11-01', 10), kind: 'in', tokens: [['ETH', 0.25], ['USDC', 500]] },
      { t: t('2026-11-03', 10), ord: 1, kind: 'out', tokens: [['ETH', 0.2], ['USDC', 600]] },
      { t: t('2026-11-03', 10), ord: 2, kind: 'in', tokens: [['ETH', 0.5], ['USDC', 380]] }, // 1,580
    ]
    // Basket: 0.25 ETH + 500 USDC (A) + 500 fresh of A' = 0.5/1580·500 ETH + 380/1580·500 USDC; idle 0.
    const eth = 0.25 + (0.5 * 500) / 1580
    const usdc = 500 + (380 * 500) / 1580
    expect(mixSeries(ev, vals({ '2026-11-03': 2000 }), P)!.at(-1)!.holdUsd).toBe(Math.round((eth * 2400 + usdc) * 100) / 100)
  })

  test('review #538 P1: same-second events in any input order: out and fee reach R before the entry (no double count)', () => {
    const at = t('2026-11-03', 10)
    const scrambled: MixEvent[] = [
      ...base,
      { t: at, ord: 20, kind: 'in', tokens: [['ETH', 0.3], ['USDC', 390]] }, // A' from A's exit + 30 of fees: 1,110
      { t: at, kind: 'fee', usd: 30 },
      { t: at, ord: 10, kind: 'out', tokens: [['ETH', 0.2], ['USDC', 600]] }, // 1,080
    ]
    for (const order of [scrambled, [...scrambled].reverse()]) expect(mixSeries(order, vals({ '2026-11-03': 1700 }), P)!.at(-1)!.holdUsd).toBe(1750)
  })

  test('a token without a price: no mix (never a figure on a wrong price)', () => {
    expect(mixSeries([{ t: t('2026-11-01'), kind: 'deposit', usd: 10 }, { t: t('2026-11-01', 13), kind: 'in', tokens: [['MON', 100]] }], vals({ '2026-11-01': 10 }), P)).toBeNull()
  })
})

// The rebalance from receipt fixtures, through the operator's reader.
const NPM = address('NonfungiblePositionManager', baseRegistry)
const POOL_NAME = 'pool:WETH/USDC/3000'
const POOL = address(POOL_NAME, baseRegistry)
const SAFE = '0x1111111111111111111111111111111111111111' as Address
const npmAbi = parseAbi([
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
const poolAbi = parseAbi([
  'event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
  'event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
])
let idx = 0
const log = (addr: Address, topics: Hex[], data: Hex): Log => ({ address: addr, topics: topics as [Hex, ...Hex[]], data, logIndex: idx++, blockNumber: 1n, blockHash: '0x01', transactionHash: '0x02', transactionIndex: 0, removed: false }) as Log
const amounts = (a0: bigint, a1: bigint) => encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1])
const mintTx = (id: bigint, a0: bigint, a1: bigint) => [
  log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, a0, a1])),
  log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to: SAFE, tokenId: id } }) as Hex[], '0x'),
  log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId: id } }) as Hex[], amounts(a0, a1)),
]
const exitLogs = (id: bigint, a0: bigint, a1: bigint) => [
  log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Burn', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], amounts(a0, a1)),
  log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'DecreaseLiquidity', args: { tokenId: id } }) as Hex[], amounts(a0, a1)),
]
// WETH/USDC/3000: token0 WETH (18 decimals), token1 USDC (6).
const E = 10n ** 18n
const toEvents = (moves: PrincipalMove[], at: number): MixEvent[] =>
  moves.map((m, i) => ({ t: at, ord: i, kind: m.dir, tokens: [['ETH', Number(BigInt(m.amount0) * 1_000_000n / E) / 1e6], ['USDC', Number(m.amount1) / 1e6]] }))

describe('rebalance from receipts (otto/mamoru#519)', () => {
  test('mint A from a deposit, then one re-range transaction (A out, B minted from it): the basket stays A\'s entry', () => {
    const open = principalFromLogs(mintTx(7n, E / 4n, 500_000_000n), SAFE, baseRegistry)
    const rerange = principalFromLogs([...exitLogs(7n, E / 5n, 600_000_000n), ...mintTx(8n, (3n * E) / 10n, 360_000_000n)], SAFE, baseRegistry)
    expect(rerange.map((m) => `${m.tokenId}:${m.dir}`)).toEqual(['7:out', '8:in'])
    const ev: MixEvent[] = [{ t: t('2026-11-01', 9), kind: 'deposit', usd: 1000 }, ...toEvents(open, t('2026-11-01', 10)), ...toEvents(rerange, t('2026-11-03', 10))]
    const s = mixSeries(ev, vals({ '2026-11-01': 1000, '2026-11-03': 1090 }), P)!
    // 0.25 ETH + 500 USDC at 2,400: 1,100.00, as before the re-range.
    expect(s.map((p) => p.holdUsd)).toEqual([1000, 1100])
  })
})

describe('writePrincipal (otto/mamoru#519)', () => {
  const seed = () => {
    const db = memoryD1()
    db.raw.exec(`INSERT INTO yield_ledger_position_entry (chain_id, token_id, account_key, address, env, pool, entry_day, entry_block, entry_amount0, entry_amount1, captured_at) VALUES (8453, 5, 'base-u1', 'a', 'prod', '${POOL_NAME}', '2026-10-20', 1, '9', '9', 'x')`)
    return db
  }
  const move = (id: string, tokenId: string, dir: 'in' | 'out', mint = false): PrincipalWire => ({ id, t: t('2026-11-01'), block: 10, tokenId, pool: POOL_NAME, dir, amount0: '1', amount1: '2', logIndex: 3, ...(mint ? { mint: true as const } : {}) })
  const resolve = async () => ({ accountKey: 'base-u1' })
  const snap = (moves: PrincipalWire[], complete: boolean) => ({ chainId: 8453, receipts: [{ safe: '0xSAFE', principal: { moves, complete } }] })
  const counting = (db: ReturnType<typeof seed>) => {
    const sql: string[] = []
    const prepare = db.prepare
    db.prepare = (q: string) => (sql.push(q), prepare(q))
    return sql
  }

  test('moves written once, the cover with them; a recorded mint marks its position, its observed amounts untouched (also when its row comes later)', async () => {
    const db = seed()
    expect(await writePrincipal(db, snap([move('0x1:3', '7', 'in', true), move('0x2:4', '5', 'out')], false), new Date('2026-11-01T13:00:00Z'), resolve)).toBe(2)
    expect(await writePrincipal(db, snap([move('0x1:3', '7', 'in', true), move('0x2:4', '5', 'out')], true), new Date('2026-11-01T13:10:00Z'), resolve)).toBe(0)
    expect((db.raw.query('SELECT COUNT(*) AS n FROM yield_ledger_principal').get() as { n: number }).n).toBe(2)
    expect(db.raw.query('SELECT complete FROM yield_ledger_principal_cover').get()).toEqual({ complete: 1 })
    db.raw.exec(`INSERT INTO yield_ledger_position_entry (chain_id, token_id, account_key, address, env, pool, entry_day, entry_block, entry_amount0, entry_amount1, captured_at) VALUES (8453, 7, 'base-u1', 'a', 'prod', '${POOL_NAME}', '2026-11-02', 20, '8', '8', 'x')`)
    await writePrincipal(db, snap([move('0x1:3', '7', 'in', true), move('0x2:4', '5', 'out')], true), new Date('2026-11-01T13:20:00Z'), resolve)
    expect(db.raw.query('SELECT token_id, mint_recorded, entry_amount0 FROM yield_ledger_position_entry ORDER BY token_id').all()).toEqual([
      { token_id: 5, mint_recorded: 0, entry_amount0: '9' },
      { token_id: 7, mint_recorded: 1, entry_amount0: '8' },
    ])
  })

  test('review #538 P1: a pull with nothing new writes nothing (one read); many new moves go in batches', async () => {
    const db = seed()
    const many = Array.from({ length: 120 }, (_, i) => move(`0x${i}:1`, String(100 + i), 'in', true))
    const batches: number[] = []
    const batch = db.batch
    db.batch = (st) => (batches.push(st.length), batch(st))
    expect(await writePrincipal(db, snap(many, true), new Date('2026-11-01T13:00:00Z'), resolve)).toBe(120)
    expect(Math.max(...batches)).toBeLessThanOrEqual(50)
    batches.length = 0
    const sql = counting(db)
    expect(await writePrincipal(db, snap(many, true), new Date('2026-11-01T13:10:00Z'), resolve)).toBe(0)
    expect(batches).toEqual([])
    expect(sql.length).toBe(1)
  })

  test('a move that is not one is not written; an unknown account writes nothing', async () => {
    const db = seed()
    const bad = { ...move('0x9:1', '7', 'in'), amount0: '-1' }
    expect(await writePrincipal(db, { chainId: 8453, receipts: [{ safe: '0xS', principal: { moves: [bad], complete: true } }] }, new Date(), resolve)).toBe(0)
    expect(await writePrincipal(db, { chainId: 8453, receipts: [{ safe: '0xS', principal: { moves: [move('0x9:2', '7', 'in')], complete: true } }] }, new Date(), async () => null)).toBe(0)
  })
})
