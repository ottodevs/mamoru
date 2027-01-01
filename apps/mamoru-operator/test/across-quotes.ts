// otto/mamoru#684: what Across quotes in a given minute is not the script's business. E2E_ACROSS_EXCLUSIVITY=long answers every
// suggested-fees call with a named relayer whose exclusivity lasts as long as the fill deadline, so the script runs the deposit with no
// exclusive relayer and no exclusivity whatever Across says; unset, the quote is as Across gave it (the named-relayer path when it names one).
import type { Fetch } from '../src/bridge-out.ts'

/** The relayer the quote names in `long` mode: any address, the deposit drops it. */
const RELAYER = '0xFD03AbCAdaF3F930fA4E37Eb2f6ea3A44a41b7F0'

export function acrossQuotes(inner: Fetch): Fetch {
  if (process.env.E2E_ACROSS_EXCLUSIVITY !== 'long') return inner
  return async (url, init) => {
    const res = await inner(url, init)
    if (!url.includes('/suggested-fees') || !res.ok) return res
    const q = (await res.json()) as { fillDeadline: string; exclusiveRelayer: string; exclusivityDeadline: number }
    return Response.json({ ...q, exclusiveRelayer: RELAYER, exclusivityDeadline: Number(q.fillDeadline) })
  }
}
