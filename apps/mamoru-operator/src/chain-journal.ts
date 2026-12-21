// otto/mamoru#547: the chain journal. The chain tail's blocks, logs, cursor and coverage, kept in SQLite in the state dir
// so that a log read once is never read again: not after the tail's memory window moves past it, not after a restart.
// One writer per chain (the operator process of that chain holds the file with an exclusive lock); every write of a tick
// is one transaction, the cursor in it, so a crash leaves the journal at the end of the last tick it committed.
//
// What it holds is only what the fleet asks for (the tail's selections): a few logs a block at most. Nothing below the
// first block a selection was asked from is read, nothing is ever pruned but blocks without logs below the window.
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'
import type { RpcLog, Selection } from './hypersync.ts'

type Env = Record<string, string | undefined>

export type JournalMode = 'off' | 'shadow' | 'on'

/**
 * MAMORU_CHAIN_JOURNAL: off (default; the tail keeps its cursor in a JSON file as before), shadow (the journal is
 * written and filled, and its answers below the tail's window are compared with the providers', never served), on (they
 * are served, with the tail's checks). Anything else is off, said (read once, at boot).
 */
export function journalModeFromEnv(env: Env = process.env): JournalMode {
  const v = env.MAMORU_CHAIN_JOURNAL?.trim().toLowerCase()
  if (!v || v === 'off') return 'off'
  if (v === 'shadow' || v === 'on') return v
  console.error(`[journal] MAMORU_CHAIN_JOURNAL=${JSON.stringify(env.MAMORU_CHAIN_JOURNAL)} is not off, shadow or on: off`)
  return 'off'
}

/**
 * What the journal holds of one selection. Covered: every log it selects in [since, through] is in the journal (through
 * is the cursor of the commit that wrote it while the tail read the selection). Archive: a fill of [archFrom, since − 1]
 * under way, read up to archTo. askFrom: the first block it was ever asked from.
 */
export type JournalSelection = {
  key: string
  sel: Selection
  since: bigint | null
  /** The first block of what the tail read itself without a gap to `through` (served in `on`); `since` may be lower (archive). */
  live: bigint | null
  through: bigint | null
  askFrom: bigint
  archFrom: bigint | null
  archTo: bigint | null
  lastAsked: number
  active: boolean
}

export type JournalBlock = { n: bigint; hash: string; anchor: boolean }

/** One tick's writes. `dropAbove`: a rollback (blocks and logs above it go first). */
export type JournalCommit = {
  cursor: { n: bigint; hash: string }
  dropAbove?: bigint | null
  blocks?: readonly JournalBlock[]
  logs?: readonly RpcLog[]
  /** Logs the archive fill read (kept apart: never served in `on` mode, only compared). */
  archived?: readonly RpcLog[]
  selections?: readonly JournalSelection[]
  settled?: bigint | null
  /** Blocks without logs below this go (the window's start). */
  pruneBelow?: bigint | null
}

export type JournalStats = { blocks: number; logs: number; selections: number; commits: number; failures: number }

const SCHEMA_VERSION = 1
/** Addresses bound in one log query (SQLite's cap on a statement's variables is 32,766 now, 999 in old builds). */
const ADDRESS_CHUNK = 500

const big = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(v as string | number))
const num = (n: bigint): number => {
  if (n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`block ${n} out of range`)
  return Number(n)
}
// A fill from block zero has read up to block −1 before its first page.
const optNum = (n: bigint | null | undefined): number | null => (n === null || n === undefined ? null : n === -1n ? -1 : num(n))

export class JournalError extends Error {}

function selectionRow(r: any): JournalSelection {
  return {
    key: r.key,
    sel: JSON.parse(r.sel) as Selection,
    since: big(r.since),
    live: big(r.live_since),
    through: big(r.through),
    askFrom: BigInt(r.ask_from),
    archFrom: big(r.arch_from),
    archTo: big(r.arch_to),
    lastAsked: Number(r.last_asked),
    active: r.active === 1,
  }
}

export class ChainJournal {
  private readonly db: Database
  private commits = 0
  private failures = 0

  private constructor(
    db: Database,
    readonly chainId: number,
    readonly path: string,
  ) {
    this.db = db
  }

  /**
   * Opens (or creates) the journal of `chainId` at `path`. Throws when the file is another chain's, of a newer schema,
   * or held by another process.
   */
  static open(path: string, chainId: number): ChainJournal {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const db = new Database(path, { create: true, strict: true })
    try {
      // Review #628: an existing file too (a restored copy, a crash before the first chmod).
      if (path !== ':memory:') chmodSync(path, 0o600)
      db.run('PRAGMA journal_mode = WAL')
      db.run('PRAGMA synchronous = NORMAL')
      // One writer per chain: a second process opening the same file fails on its first write, never interleaves.
      db.run('PRAGMA locking_mode = EXCLUSIVE')
      db.run('PRAGMA busy_timeout = 0')
      db.run('BEGIN IMMEDIATE')
      db.run(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT`)
      db.run(`CREATE TABLE IF NOT EXISTS blocks (n INTEGER PRIMARY KEY, hash TEXT NOT NULL, anchor INTEGER NOT NULL) STRICT`)
      db.run(`CREATE TABLE IF NOT EXISTS logs (n INTEGER NOT NULL, idx INTEGER NOT NULL, address TEXT NOT NULL, hash TEXT NOT NULL, log TEXT NOT NULL, live INTEGER NOT NULL, PRIMARY KEY (n, idx)) STRICT`)
      db.run(`CREATE INDEX IF NOT EXISTS logs_address ON logs (address, n)`)
      db.run(
        `CREATE TABLE IF NOT EXISTS selections (key TEXT PRIMARY KEY, sel TEXT NOT NULL, since INTEGER, live_since INTEGER, through INTEGER, ask_from INTEGER NOT NULL, arch_from INTEGER, arch_to INTEGER, last_asked INTEGER NOT NULL, active INTEGER NOT NULL) STRICT`,
      )
      const get = db.query<{ v: string }, [string]>('SELECT v FROM meta WHERE k = ?')
      const version = get.get('version')?.v
      const chain = get.get('chain')?.v
      if (version !== undefined && Number(version) > SCHEMA_VERSION) throw new JournalError(`journal ${path} is of schema ${version}, newer than ${SCHEMA_VERSION}`)
      if (chain !== undefined && Number(chain) !== chainId) throw new JournalError(`journal ${path} is of chain ${chain}, not ${chainId}`)
      const put = db.query('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)')
      put.run('version', String(SCHEMA_VERSION))
      put.run('chain', String(chainId))
      db.run('COMMIT')
      // The WAL and its index hold the same rows (the fleet's addresses and tokenIds): the file's mode too.
      if (path !== ':memory:') for (const f of [`${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600)
    } catch (e) {
      try {
        db.close()
      } catch {}
      if (e instanceof JournalError) throw e
      throw new JournalError(`journal ${path} could not be opened: ${(e as Error)?.message ?? 'error'}`)
    }
    return new ChainJournal(db, chainId, path)
  }

  close(): void {
    try {
      this.db.close()
    } catch {}
  }

  private meta(k: string): string | null {
    return this.db.query<{ v: string }, [string]>('SELECT v FROM meta WHERE k = ?').get(k)?.v ?? null
  }

  /** The cursor of the last commit, and when it was written. */
  cursor(): { n: bigint; hash: string; savedAt: number } | null {
    const n = this.meta('cursor_n')
    const hash = this.meta('cursor_hash')
    const at = this.meta('saved_at')
    return n !== null && hash !== null ? { n: BigInt(n), hash, savedAt: at === null ? 0 : Number(at) } : null
  }

  /** The newest block the keyed providers called finalized when a commit was written (nothing at or below it reorgs). */
  settled(): bigint | null {
    const s = this.meta('settled')
    return s === null ? null : BigInt(s)
  }

  selections(): JournalSelection[] {
    return this.db.query<any, []>('SELECT * FROM selections').all().map(selectionRow)
  }

  selection(key: string): JournalSelection | null {
    const r = this.db.query<any, [string]>('SELECT * FROM selections WHERE key = ?').get(key)
    return r ? selectionRow(r) : null
  }

  /** Kept blocks at or above `from` (the tail's memory on resume). */
  blocksFrom(from: bigint): JournalBlock[] {
    return this.db
      .query<any, [number]>('SELECT n, hash, anchor FROM blocks WHERE n >= ? ORDER BY n')
      .all(num(from))
      .map((r) => ({ n: BigInt(r.n), hash: r.hash, anchor: r.anchor === 1 }))
  }

  /** The hash the journal holds for block `n` (from a header or a log of it), or null. */
  hashOf(n: bigint): string | null {
    const b = this.db.query<{ hash: string }, [number]>('SELECT hash FROM blocks WHERE n = ?').get(num(n))
    if (b) return b.hash
    return this.db.query<{ hash: string }, [number]>('SELECT hash FROM logs WHERE n = ? LIMIT 1').get(num(n))?.hash ?? null
  }

  /**
   * Every log kept in [from, to] of any of `addresses` (none: of any address), in chain order. `liveOnly`: only logs the
   * tail read itself (what `on` mode serves), not those only the archive fill gave.
   */
  logsIn(addresses: readonly string[], from: bigint, to: bigint, liveOnly = false): RpcLog[] {
    if (to < from) return []
    const live = liveOnly ? ' AND live = 1' : ''
    if (!addresses.length) return this.db.query<{ log: string }, [number, number]>(`SELECT log FROM logs WHERE n BETWEEN ? AND ?${live} ORDER BY n, idx`).all(num(from), num(to)).map((r) => JSON.parse(r.log) as RpcLog)
    // Review #628: a request with many addresses is read in chunks (SQLite caps the variables of one statement), never
    // an error that turns the journal off. A log has one address: the chunks hold no row twice.
    const all = [...new Set(addresses.map((a) => a.toLowerCase()))]
    const rows: { n: number; idx: number; log: string }[] = []
    for (let i = 0; i < all.length; i += ADDRESS_CHUNK) {
      const part = all.slice(i, i + ADDRESS_CHUNK)
      rows.push(...this.db.query<{ n: number; idx: number; log: string }, any[]>(`SELECT n, idx, log FROM logs WHERE address IN (${part.map(() => '?').join(',')}) AND n BETWEEN ? AND ?${live} ORDER BY n, idx`).all(...part, num(from), num(to)))
    }
    if (all.length > ADDRESS_CHUNK) rows.sort((a, b) => a.n - b.n || a.idx - b.idx)
    return rows.map((r) => JSON.parse(r.log) as RpcLog)
  }

  /** A tick's writes in one transaction; false (said, counted) when it could not be written: nothing of it was. */
  commit(c: JournalCommit): boolean {
    try {
      this.db.transaction(() => {
        if (c.dropAbove !== null && c.dropAbove !== undefined) {
          this.db.query('DELETE FROM logs WHERE n > ?').run(num(c.dropAbove))
          this.db.query('DELETE FROM blocks WHERE n > ?').run(num(c.dropAbove))
        }
        const block = this.db.query('INSERT INTO blocks (n, hash, anchor) VALUES (?, ?, ?) ON CONFLICT (n) DO UPDATE SET hash = excluded.hash, anchor = MAX(anchor, excluded.anchor)')
        for (const b of c.blocks ?? []) block.run(num(b.n), b.hash.toLowerCase(), b.anchor ? 1 : 0)
        // A log the tail reads itself after the archive gave it becomes live, with the tail's own copy (its block time);
        // an archive read never lowers or rewrites a live one.
        const log = this.db.query('INSERT INTO logs (n, idx, address, hash, log, live) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (n, idx) DO UPDATE SET log = CASE WHEN excluded.live = 1 THEN excluded.log ELSE log END, address = CASE WHEN excluded.live = 1 THEN excluded.address ELSE address END, live = MAX(live, excluded.live)')
        const putLog = (l: RpcLog, live: number) => {
          const n = BigInt(l.blockNumber)
          const have = this.db.query<{ hash: string }, [number, number]>('SELECT hash FROM logs WHERE n = ? AND idx = ?').get(num(n), Number(BigInt(l.logIndex)))
          if (have && have.hash !== l.blockHash.toLowerCase()) throw new JournalError(`block ${n} has another hash in the journal`)
          log.run(num(n), Number(BigInt(l.logIndex)), l.address.toLowerCase(), l.blockHash.toLowerCase(), JSON.stringify(l), live)
        }
        for (const l of c.logs ?? []) putLog(l, 1)
        for (const l of c.archived ?? []) putLog(l, 0)
        const sel = this.db.query(
          `INSERT INTO selections (key, sel, since, live_since, through, ask_from, arch_from, arch_to, last_asked, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET since = excluded.since, live_since = excluded.live_since, through = excluded.through, ask_from = excluded.ask_from, arch_from = excluded.arch_from, arch_to = excluded.arch_to, last_asked = excluded.last_asked, active = excluded.active`,
        )
        for (const s of c.selections ?? []) sel.run(s.key, JSON.stringify(s.sel), optNum(s.since), optNum(s.live), optNum(s.through), num(s.askFrom), optNum(s.archFrom), optNum(s.archTo), Math.floor(s.lastAsked), s.active ? 1 : 0)
        // What a selection covered or filled past the fork is no longer known (its logs just went): clamped after the
        // rows of this commit are written, so a row written with it (a retired one) is clamped too.
        if (c.dropAbove !== null && c.dropAbove !== undefined) {
          const m = num(c.dropAbove)
          this.db.query('UPDATE selections SET since = NULL, live_since = NULL, through = NULL WHERE since > ?').run(m)
          this.db.query('UPDATE selections SET live_since = NULL WHERE live_since > ?').run(m)
          this.db.query('UPDATE selections SET through = ? WHERE through > ?').run(m, m)
          this.db.query('UPDATE selections SET arch_from = NULL, arch_to = NULL WHERE arch_from > ?').run(m)
          this.db.query('UPDATE selections SET arch_to = ? WHERE arch_to > ?').run(m, m)
        }
        if (c.pruneBelow !== null && c.pruneBelow !== undefined) this.db.query('DELETE FROM blocks WHERE n < ? AND n NOT IN (SELECT n FROM logs)').run(num(c.pruneBelow))
        const put = this.db.query('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)')
        put.run('cursor_n', c.cursor.n.toString())
        put.run('cursor_hash', c.cursor.hash.toLowerCase())
        put.run('saved_at', String(Date.now()))
        if (c.settled !== null && c.settled !== undefined) put.run('settled', c.settled.toString())
      })()
      this.commits++
      return true
    } catch (e) {
      this.failures++
      console.error(`[journal] chain ${this.chainId}: a commit failed: ${(e as Error)?.message ?? 'error'}`)
      return false
    }
  }

  /**
   * Everything read goes (blocks, logs, cursor, settled block, every coverage and fill); each selection keeps the block it
   * was first asked from. False when it could not be done (nothing changed).
   */
  wipe(): boolean {
    try {
      this.db.transaction(() => {
        this.db.run('DELETE FROM logs')
        this.db.run('DELETE FROM blocks')
        this.db.run('UPDATE selections SET since = NULL, live_since = NULL, through = NULL, arch_from = NULL, arch_to = NULL')
        this.db.run("DELETE FROM meta WHERE k IN ('cursor_n', 'cursor_hash', 'saved_at', 'settled')")
      })()
      return true
    } catch (e) {
      this.failures++
      console.error(`[journal] chain ${this.chainId}: could not be emptied: ${(e as Error)?.message ?? 'error'}`)
      return false
    }
  }

  stats(): JournalStats {
    const count = (t: string) => this.db.query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${t}`).get()?.c ?? 0
    return { blocks: count('blocks'), logs: count('logs'), selections: count('selections'), commits: this.commits, failures: this.failures }
  }
}

/**
 * otto/mamoru#547: a selection as the parts it is made of, one address and one value at each constrained topic position,
 * so that a new tokenId (or Safe) is a new part read from its own first block, and every part already covered stays so.
 * A selection of more than `max` parts is kept whole.
 */
export function partsOf(sel: Selection, max = 128): Selection[] {
  const addrs = sel.address.length ? sel.address : [null]
  const count = addrs.length * sel.topics.reduce((m, t) => m * Math.max(1, t.length), 1)
  if (count > max || count < 1) return [sel]
  let parts: Selection[] = addrs.map((a) => ({ address: a === null ? [] : [a], topics: [] as string[][] }))
  for (const t of sel.topics) {
    if (!t.length) {
      for (const p of parts) p.topics.push([])
      continue
    }
    const next: Selection[] = []
    for (const p of parts) for (const v of t) next.push({ address: p.address, topics: [...p.topics, [v]] })
    parts = next
  }
  // Trailing unconstrained positions select nothing more: dropped, so equal parts have one key.
  for (const p of parts) while (p.topics.length && !p.topics[p.topics.length - 1]!.length) p.topics.pop()
  return parts
}
