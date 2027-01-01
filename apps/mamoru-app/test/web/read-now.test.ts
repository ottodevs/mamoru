import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { expect, test } from 'bun:test'
import { readNow } from '../../src/web/api/queries.ts'

// "Check again" reads the account and its history, and Home asks for them too as the answers come. otto/mamoru#682.
const KEY = ['ops', 'acct_5a7e'] as const
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A page that shows KEY; `reads`: how long each read takes, or null for one that fails. */
async function page(reads: (number | null)[]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let n = 0
  const queryFn = async () => {
    const mine = ++n
    const ms = reads[mine - 1]
    if (ms === null || ms === undefined) throw new Error('down')
    await wait(ms)
    return mine
  }
  const off = new QueryObserver(qc, { queryKey: KEY, queryFn }).subscribe(() => undefined)
  while (qc.getQueryData(KEY) === undefined) await wait(1)
  await wait(2)
  return { qc, off, shown: () => qc.getQueryData<number>(KEY) }
}

test('asked for again twice before it came, the last one counts', async () => {
  const { qc, off, shown } = await page([1, 30, 30, 30])
  const read = readNow(qc, KEY)
  for (let i = 0; i < 2; i++) {
    await wait(8)
    void qc.invalidateQueries({ queryKey: KEY })
  }
  expect([await read, shown()]).toEqual([true, 4])
  off()
})

test('one that left before is not it', async () => {
  const { qc, off, shown } = await page([1, 20, 20])
  void qc.refetchQueries({ queryKey: KEY })
  await wait(5)
  expect([await readNow(qc, KEY), shown()]).toEqual([true, 3])
  off()
})

test('one that fails in the millisecond of the one before it is not that one', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const now = Date.now
  Date.now = () => 1_800_000_000_000
  try {
    let n = 0
    const queryFn = async () => (n++ ? Promise.reject(new Error('down')) : 1)
    const off = new QueryObserver(qc, { queryKey: KEY, queryFn }).subscribe(() => undefined)
    while (qc.getQueryData(KEY) === undefined) await wait(1)
    expect(await readNow(qc, KEY)).toBe(false)
    off()
  } finally {
    Date.now = now
  }
})

test('one that nobody can ask for now, with another on its way, is waited for and not asked about over and over', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let answer: (v: number) => void = () => undefined
  void qc.fetchQuery({ queryKey: KEY, queryFn: () => new Promise<number>((r) => (answer = r)) })
  // Its screen is off, so nothing is asked again for it.
  const off = new QueryObserver(qc, { queryKey: KEY, queryFn: async () => 2, enabled: false }).subscribe(() => undefined)
  let asked = 0
  const refetch = qc.refetchQueries.bind(qc)
  qc.refetchQueries = ((...a: Parameters<typeof refetch>) => (asked++, refetch(...a))) as never
  const read = readNow(qc, KEY)
  await wait(20)
  answer(7)
  expect([await read, asked]).toEqual([true, 1])
  off()
})

test('one that fails is said, once', async () => {
  const { qc, off, shown } = await page([1, null, 1])
  expect([await readNow(qc, KEY), shown()]).toEqual([false, 1])
  off()
})
