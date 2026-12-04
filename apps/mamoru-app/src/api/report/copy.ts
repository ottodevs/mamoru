// otto/mamoru#476: every word of the account report, in one place, so a wording or a language change touches only this
// file. English, as the app (the mockup of 29 Nov is in Spanish; the language is an open point of the ticket).

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "1,039.16" from cents. */
export const money = (c: number) => (Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
/** "+14.86" / "–5.30" (the en dash is the minus the standard fonts have). */
export const signed = (c: number) => `${c < 0 ? '–' : '+'}${money(c)}`
/** "30 Oct" from a UTC day. */
export const dayLabel = (day: string) => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`
/** "30 Oct 2026". */
export const dateLabel = (day: string) => `${dayLabel(day)} ${day.slice(0, 4)}`
const pct = (n: number) => `${n.toLocaleString('en-US', { maximumFractionDigits: 1 })} %`
const hours = (h: number) => (h >= 72 ? `${(Math.round(h / 2.4) / 10).toLocaleString('en-US')} days` : `${Math.round(h)} h`)

export const copy = {
  title: 'Report',
  wordmark: 'Mamoru',
  subtitle: (days: number, preset: 'last' | 'custom' | 'start') => (preset === 'start' ? 'Report · since start' : preset === 'last' ? `Report · last ${days} days` : 'Report'),
  rangeLine: (from: string, to: string, days: number) => `${dateLabel(from)} -> ${dateLabel(to)} UTC · ${days} ${days === 1 ? 'day' : 'days'}`,
  accountLine: (key: string, chains: string[], preset: string) => `Account ${key} · ${chains.join(' + ')} · ${preset}`,
  partialLine: 'Some figures are not complete yet: see the note at the bottom',

  lead: (d: { yieldC: number; priceC: number; feeC: number; networkC: number; resultC: number; resultPct: number | null; depC: number; wdC: number }) => {
    const parts = [`Your money earned ${money(d.yieldC)} USDC in fees and yield; prices ${d.priceC < 0 ? `took ${money(d.priceC)}` : `added ${money(d.priceC)}`} and the Mamoru fee was ${money(d.feeC)}${d.networkC ? `, network costs ${money(d.networkC)}` : ''}.`]
    parts.push(`Result: ${signed(d.resultC)} USDC${d.resultPct !== null ? ` (${d.resultPct >= 0 ? '+' : '–'}${pct(Math.abs(d.resultPct))})` : ''}.`)
    if (d.depC || d.wdC) {
      const moved = [d.depC ? `deposited ${money(d.depC)}` : null, d.wdC ? `withdrew ${money(d.wdC)}` : null].filter(Boolean).join(' and ')
      parts.push(`You also ${moved} USDC: that moves your balance, but it is neither a gain nor a loss.`)
    }
    return parts.join(' ')
  },
  leadNoRows: 'The result needs everything you deposited and withdrew to be on record, and it is not yet for this account: the balance and your moves are below; the rest will follow.',

  kpi: {
    balance: (today: boolean, to: string) => (today ? 'Balance today' : `Balance ${dayLabel(to)}`),
    balanceEx: (start: number) => `Start ${money(start)}. Net of the Mamoru fee not charged yet.`,
    result: 'Result',
    resultEx: (p: number | null) => `${p !== null ? `${p >= 0 ? '+' : '–'}${pct(Math.abs(p))} on the average capital. ` : ''}The same as "vs. idle USDC".`,
    yield: 'Yield',
    yieldEx: (savings: number | null) => `Pool fees and vault growth.${savings !== null && savings > 0 ? ` Savings grew by ${money(savings)}.` : ''}`,
    price: 'Price effect',
    priceEx: 'What the prices of ETH and MON did to your positions.',
    moves: 'Deposits · withdrawals',
    movesEx: 'Your money coming in and going out. Not part of the result.',
    cost: 'Cost to you',
    costEx: (network: number) => `The 10 % Mamoru fee on what you earned, charged when you withdraw. Gas is paid by Mamoru.${network ? ` Network costs ${money(network)}.` : ''}`,
    na: 'n/a',
  },

  daily: { title: 'Daily balance', ex: 'Total value at the close of each day (UTC). The dashed line is what you put in, net: it rises with a deposit and falls with a withdrawal. The gap between the two lines is your result.', deposit: 'deposit', withdrawal: 'withdrawal', netIn: 'put in, net' },
  how: {
    title: 'How the result adds up',
    ex: 'Above, your money coming in and going out; below, what your money did. Same scale.',
    yours: 'YOUR MOVES',
    money: 'WHAT YOUR MONEY DID',
    deposits: 'Deposits',
    withdrawals: 'Withdrawals',
    count: (n: number, kind: 'deposit' | 'withdrawal', day: string | null) => (n === 0 ? 'none' : `${n} ${kind}${n === 1 ? '' : 's'}${day ? ` · ${day}` : ''}`),
    earned: 'Earned',
    earnedSub: 'pool fees and vault',
    price: 'Price',
    priceSub: 'ETH and MON',
    network: 'Network',
    networkSub: 'gas and swap costs',
    fee: 'Mamoru fee',
    feeSub: '10 % of what you earned',
    result: 'Result',
    resultSub: 'what changes your balance',
  },
  perDay: { title: 'Yield per day', ex: 'Fees collected and vault growth, day by day (USDC).' },
  perPosition: { title: 'Where the yield comes from', ex: 'By position.', other: (n: number, rest: boolean) => `${n} more position${n === 1 ? '' : 's'}${rest ? ' and fees not collected yet' : ''}`, rest: 'Fees not collected yet', restSub: 'change in the period', total: 'Total', none: 'No yield in this period.' },
  money: { title: 'Where your money is today', ex: (total: number) => `How the ${money(total)} USDC is split. Savings sit inside the vault, outside the 50/35/15 split.`, savings: (c: number) => `+${money(c)} savings`, none: 'Nothing invested right now.' },
  engine: {
    title: 'What the engine did',
    ex: 'Automatic operations, nothing for you to sign.',
    collects: 'Fee collections',
    reRanges: 'Re-ranges',
    savings: 'Savings, net change',
    bridges: 'Moves between networks',
    gas: 'Gas paid from your account',
    none: 'none',
  },
  inRange: {
    title: 'Time in range',
    ex: 'Share of the time each position was earning fees.',
    none: 'No position was open in this period.',
    notMeasured: 'Not measured for this period: the time-in-range samples are kept for 31 days.',
    notMeasuredOn: (chains: string[]) => `Not measured on ${chains.join(' and ')}: samples are kept for 31 days.`,
    allIn: 'Your positions earned fees the whole time.',
    out: (rows: { label: string; outHours: number }[], missed: number | null, back: number) =>
      `Out of range earns nothing. When the price leaves an LP's range it stops earning fees until Mamoru moves it. ${rows.map((r) => `${r.label} was out ${hours(r.outHours)}`).join(', ')}${missed !== null ? `: you missed about ${money(missed)} USDC (estimated with what each position earned while in range)` : ''}. ${back ? `It came back into range ${back} time${back === 1 ? '' : 's'}.` : ''}`.trim(),
  },
  market: { title: 'Market', ex: 'Daily close of ETH and MON in the period.', none: 'No daily close recorded for this period.', from: (a: string, b: string) => `${a} -> ${b}` },
  foot: {
    howTitle: 'How it is computed.',
    how: 'Balance = idle USDC + LP positions + vault (with savings), all in USDC, net of the Mamoru fee not charged yet. Result = end balance - start balance - deposits + withdrawals. Yield = fees collected and the growth of your vault shares. Price effect is the difference that is left (it includes impermanent loss). Moves between networks are not withdrawals: the money stays in your account.',
    srcTitle: 'Sources.',
    src: (generated: string) => `Your own figures, read from the blockchain: fees collected, vault growth, deposits and withdrawals, each with its transaction. Generated on ${generated}, for this account only.`,
    partial: (what: string[]) => `Not complete yet: ${what.join(', ')}.`,
    notCounted: { flows: 'deposits and withdrawals before the first recorded one', fees: 'fees of a network not read yet', 'vault-yield': 'vault growth not read yet', history: 'older days', costs: 'gas not priced yet', value: 'a balance not read recently', moves: 'deposits and withdrawals of the period', placement: 'a transfer between networks not placed yet' } as Record<string, string>,
  },
}
