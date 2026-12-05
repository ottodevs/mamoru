// otto/mamoru#476: every word of the account report, in one place, so a wording or a language change touches only this
// file. English, as the app (mockup of 4 Dec, mocks/2026-12-04-report: the PDF follows the app's language).

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "1,039.16" from cents. */
export const money = (c: number) => (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
/** "+14.86" / "–5.30" (the en dash is the minus the standard fonts have). */
export const signed = (c: number) => `${c < 0 ? '–' : '+'}${money(c)}`
/** "30 Oct" from a UTC day. */
export const dayLabel = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`
/** "30 Oct 2026". */
export const dateLabel = (day: string) => `${dayLabel(day)} ${day.slice(0, 4)}`
const pct = (n: number) => `${n.toLocaleString('en-US', { maximumFractionDigits: 1 })}%`
/** "ETH", "BTC and MON", "ETH, BTC and MON". */
export const andList = (xs: readonly string[]) => (xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)
const hours = (h: number) => (h >= 72 ? `${(Math.round(h / 2.4) / 10).toLocaleString('en-US')} days` : `${Math.round(h)} h`)

export const copy = {
  title: 'Report',
  wordmark: 'Mamoru',
  subtitle: (days: number, preset: 'last' | 'custom' | 'start') => (preset === 'start' ? 'Report · since start' : preset === 'last' ? `Report · last ${days} days` : 'Report'),
  rangeLine: (from: string, to: string, days: number) => `${dateLabel(from)} -> ${dateLabel(to)} UTC · ${days} ${days === 1 ? 'day' : 'days'}`,
  accountLine: (key: string, chains: string[], preset: string) => `Account ${key} · ${chains.join(' + ')} · ${preset} · figures in USDC`,
  partialLine: 'Some figures are not complete yet: see the note at the bottom',

  lead: (d: { yieldC: number; priceC: number; feeC: number; networkC: number; resultC: number; resultPct: number | null; depC: number; wdC: number }) => {
    const parts = [`Your money made ${money(d.yieldC)} USDC in fees and yield; price ${d.priceC < 0 ? `took ${money(d.priceC)}` : `added ${money(d.priceC)}`} and Mamoru's fee ${money(d.feeC)}${d.networkC ? `, network costs ${money(d.networkC)}` : ''}.`]
    parts.push(`Result: ${signed(d.resultC)} USDC${d.resultPct !== null ? ` (${d.resultPct >= 0 ? '+' : '–'}${pct(Math.abs(d.resultPct))})` : ''}.`)
    if (d.depC || d.wdC) {
      const moved = [d.depC ? `added ${money(d.depC)}` : null, d.wdC ? `withdrew ${money(d.wdC)}` : null].filter(Boolean).join(' and ')
      parts.push(`You also ${moved}: that moves your balance, but it is not a gain or a loss.`)
    }
    return parts.join(' ')
  },
  leadNoRows: (why: string) => `No result for this period yet: ${why} The balance and your moves are below.`,
  leadRecorded: 'Counted from the deposits and withdrawals on record for this period; the full record is not confirmed yet.',
  /** Why the result cannot be given (data.ts Unavailable), in words: never a bare n/a. */
  why: (u: { reason: string; since?: string } | null) =>
    u?.reason === 'before'
      ? `it needs every deposit on record, and the ones before ${u.since ? dateLabel(u.since) : 'the first recorded one'} are not confirmed yet.`
      : u?.reason === 'gap'
        ? 'a deposit or withdrawal of this period is not on record yet.'
        : u?.reason === 'unvouched'
          ? 'the deposits and withdrawals of this period are not confirmed on record yet.'
          : u?.reason === 'income'
          ? 'the income of one network is not read yet.'
          : u?.reason === 'no-value'
            ? 'no balance was read for these days.'
            : 'it is not on record yet.',

  kpi: {
    balance: (today: boolean, to: string) => (today ? 'Balance today' : `Balance ${dayLabel(to)}`),
    balanceEx: (start: number) => `Started at ${money(start)}. Pending fee already taken off.`,
    result: 'Result',
    resultEx: (p: number | null) => `${p !== null ? `${p >= 0 ? '+' : '–'}${pct(Math.abs(p))} on the period's average capital. ` : ''}Same as "vs. idle USDC".`,
    yield: 'Yield',
    yieldEx: (savings: number | null) => `Pool fees (collected or not yet) and vault growth.${savings !== null && savings > 0 ? ` Savings grew by ${money(savings)}.` : ''}`,
    price: 'Price effect',
    priceEx: (assets: readonly string[]) => (assets.length ? `What ${andList(assets)} prices did to your positions, each in USDC at its day's close.` : "What token prices did to your money, each in USDC at its day's close."),
    moves: 'Deposits · withdrawals',
    movesEx: 'Your money coming in and going out. Not part of the result.',
    cost: 'Cost to you',
    costEx: (network: number) => `Mamoru's 10% fee (taken at withdrawal). Mamoru pays the gas.${network ? ` Network costs ${money(network)}.` : ''}`,
    /** In place of a figure that is not known; the line under it says why. */
    pending: 'not yet',
    noRead: 'not read',
  },

  daily: { title: 'Daily balance', ex: "Total value at each day's close (UTC). The dashed line is what you put in, net: it steps up with a deposit and down with a withdrawal. The gap between the lines is your result.", deposit: 'deposit', withdrawal: 'withdrawal', netIn: 'put in, net' },
  how: {
    title: 'How the result adds up',
    ex: 'Top: your money in and out. Bottom: what your money did. Same scale.',
    yours: 'YOUR MOVES',
    money: 'WHAT YOUR MONEY DID',
    deposits: 'Deposits',
    withdrawals: 'Withdrawals',
    count: (n: number, kind: 'deposit' | 'withdrawal', day: string | null) => (n === 0 ? 'none' : `${n} ${kind}${n === 1 ? '' : 's'}${day ? ` · ${day}` : ''}`),
    earned: 'Earned',
    earnedSub: 'fees and vault',
    price: 'Price',
    priceSub: (assets: readonly string[]) => (assets.length ? andList(assets) : 'token prices'),
    network: 'Network',
    networkSub: 'gas and swap costs',
    fee: 'Mamoru fee',
    feeSub: '10% of earnings',
    result: 'Result',
    resultSub: 'what changes your balance',
  },
  perDay: { title: 'Yield per day', ex: 'Fees collected and vault growth, day by day.' },
  perPosition: { title: 'Where the yield comes from', ex: 'By position.', other: (n: number, rest: boolean) => `${n} more position${n === 1 ? '' : 's'}${rest ? ' and fees not collected yet' : ''}`, rest: 'Fees not collected yet', restSub: 'change in the period', total: 'Total', none: 'No yield in this period.' },
  money: { title: 'Where your money is today', ex: (total: number, fee: number | null) =>
      fee
        ? `Split of the ${money(total)} your account holds; less Mamoru's fee not charged yet (${money(fee)}), that is your balance today, ${money(total - fee)}. Savings sit inside the vault, outside the 50/35/15 split.`
        : `Split of the ${money(total)}. Savings sit inside the vault, outside the 50/35/15 split.`, savings: (c: number) => `+${money(c)} savings`, more: (n: number) => `${n} more place${n === 1 ? '' : 's'}`, none: 'Nothing invested right now.' },
  engine: {
    title: 'What the engine did',
    ex: 'Automatic moves. You signed nothing.',
    collects: 'Fee collections',
    reRanges: 'Range moves',
    savings: 'Savings, net change',
    bridges: 'Moves between networks',
    gas: 'Gas paid from your account',
    gasOf: (token: string) => `Gas paid, ${token}`,
    none: 'none',
    notRecorded: 'not recorded',
  },
  inRange: {
    outLead: 'Out of range earns nothing.',
    title: 'Time in range',
    ex: 'Share of the time each position was earning fees.',
    none: 'No position was open in this period.',
    notMeasured: 'Not measured for this period: the time-in-range samples are kept for 31 days.',
    notMeasuredOn: (chains: string[]) => `Not measured on ${chains.join(' and ')}: samples are kept for 31 days.`,
    allIn: 'Your positions earned fees the whole time.',
    out: (rows: { label: string; outHours: number }[], missed: number | null, back: number) =>
      `When the price leaves a pool's range, the pool stops earning fees until Mamoru moves it. ${rows.map((r) => `${r.label.replace(/ pool$/, '')} was out for ${hours(r.outHours)}`).join(' and ')}${missed !== null ? `: about ${money(missed)} USDC in fees missed (estimated from what each position earned while in range)` : ''}. ${back ? `Back in range ${back} time${back === 1 ? '' : 's'}.` : ''}`.trim(),
  },
  market: { title: 'Market', ex: (assets: readonly string[]) => (assets.length ? `Daily close of ${andList(assets)} over the period, in USD.` : 'Daily close of the tokens in your positions, in USD.'), none: 'No daily close recorded for this period.', from: (a: string, b: string) => `${a} -> ${b}` },
  foot: {
    howTitle: 'How it is computed.',
    how: 'Balance = idle tokens + LP positions + vault (with savings), all in USDC (ETH, BTC and MON at each day\'s close), net of the Mamoru fee not charged yet. The gas reserve (ETH or MON kept for network fees) is not counted. Result = end balance - start balance - deposits + withdrawals. Yield = fees collected and the growth of your vault shares. Price effect is the difference that is left (it includes impermanent loss). Moves between networks are not withdrawals: the money stays in your account.',
    srcTitle: 'Sources.',
    src: (generated: string) => `Our own figures, read from the blockchain: fees collected, vault growth, deposits and withdrawals, each with its transaction. Made on ${generated}, for this account only.`,
    partial: (what: string[]) => `Not complete yet: ${what.join(', ')}.`,
    notCounted: { flows: 'deposits and withdrawals before the first recorded one', fees: 'fees of a network not read yet', 'vault-yield': 'vault growth not read yet', history: 'older days', costs: 'gas not priced yet', value: 'a balance not read recently', moves: 'deposits and withdrawals of the period', recorded: 'the full record of deposits and withdrawals (the result counts the ones on record)', placement: 'a transfer between networks not placed yet' } as Record<string, string>,
  },
}
