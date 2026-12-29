// otto/mamoru#623: two observations field by field. Lists of the observation are compared by what names their items, so an
// order that differs is no difference, and a path names a field whatever its pool, token or position is.
const KEY: Record<string, string> = { pools: 'name', positions: 'tokenId', sessions: 'grant', vaults: 'name', recentReranges: 'at' }
/** Maps whose keys are names: `*` in a path. */
const NAMED = new Set(['balances', 'guard.pools', 'harvested', 'savings.shares', 'poolStats', 'poolDepth'])

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]))
  if (!isMap(a) || !isMap(b)) return false
  const ka = Object.keys(a).filter((k) => a[k] !== undefined)
  return ka.length === Object.keys(b).filter((k) => b[k] !== undefined).length && ka.every((k) => same(a[k], b[k]))
}

/** Undefined on one side: only the other has it. `name`: of the item of a list or map it is in. */
export type Diff = { path: string; live: unknown; lab: unknown; name?: string }

/**
 * `live` with the Lab's value wherever `take` says so. Every place the two differ goes to `diffs`, as deep as both sides
 * have the field: one that only one side has is one difference, whatever is under it. A list that names an item twice is
 * a difference of its own, which nothing can take: one of the two would hide the other.
 */
export function merge(live: unknown, lab: unknown, take: (d: Diff) => boolean, diffs?: Diff[], path = '', name?: string): unknown {
  const key = KEY[path]
  if (key && [live, lab].some((l) => Array.isArray(l) && new Set(l.map((x) => x?.[key])).size !== l.length)) {
    diffs?.push({ path: `${path}[] named twice`, live, lab })
    return live
  }
  if (same(live, lab)) return live
  if (key && Array.isArray(live) && Array.isArray(lab)) {
    const by = new Map(lab.map((x: Record<string, unknown>) => [x[key], x]))
    const out: unknown[] = []
    for (const x of live as Record<string, unknown>[]) {
      const m = merge(x, by.get(x[key]), take, diffs, `${path}[]`, String(x[key]))
      by.delete(x[key])
      if (m !== undefined) out.push(m)
    }
    for (const x of by.values()) {
      const m = merge(undefined, x, take, diffs, `${path}[]`, String(x[key]))
      if (m !== undefined) out.push(m)
    }
    return out
  }
  if (isMap(live) && isMap(lab)) {
    const out: Record<string, unknown> = {}
    for (const k of new Set([...Object.keys(live), ...Object.keys(lab)])) {
      const named = NAMED.has(path)
      const m = merge(live[k], lab[k], take, diffs, `${path}${path ? '.' : ''}${named ? '*' : k}`, named ? k : name)
      if (m !== undefined) out[k] = m
    }
    return out
  }
  const d: Diff = { path, live, lab, ...(name === undefined ? {} : { name }) }
  diffs?.push(d)
  return take(d) ? lab : live
}
