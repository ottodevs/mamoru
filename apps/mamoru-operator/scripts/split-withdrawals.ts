// otto/mamoru#626, for a rollback: an operator from before it does not read `savingsUnsplit`, so a withdrawal that has it would
// take nothing from the savings, and principal would be tagged as savings for good. This gives each such row the `savingsOut`
// that the books give it now. From a checkout that has this file, with the operator stopped and before the older one starts:
//
//   bun apps/mamoru-operator/scripts/split-withdrawals.ts <state dir>            says what it would write
//   bun apps/mamoru-operator/scripts/split-withdrawals.ts <state dir> --write    writes it
//
// It ends with 1 when a row is left because the books of its account cannot be made: repair what they say, and run it again.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { baseRegistry } from '@mamoru/registry'
import { thrownSummary } from '@mamoru/scenarios/driver/engine.ts'
import { bookOps } from '../src/harvested.ts'
import { savingsOf, type SavingsOut } from '../src/savings.ts'
import { StateStore } from '../src/state.ts'

const [dir, write] = process.argv.slice(2)
if (!dir || !existsSync(join(dir, 'accounts.json')) || (write !== undefined && write !== '--write')) throw new Error('usage: split-withdrawals.ts <state dir> [--write]')
const store = new StateStore(dir)
let [split, unread, left] = [0, 0, 0]
for (const acc of Object.values(store.state.accounts)) {
  const rows = acc.ops.filter((o) => o.savingsUnsplit && o.state !== 'failed')
  if (!rows.length) continue
  try {
    const splits = new Map<string, SavingsOut | undefined>()
    // One that has not landed yet lands after all there is.
    const books = savingsOf(bookOps(acc.ops.map((o) => (rows.includes(o) ? { ...o, state: 'confirmed', block: o.block ?? Number.MAX_SAFE_INTEGER } : o)), Number.MAX_SAFE_INTEGER), baseRegistry, { cuts: acc.savingsCuts, splits })
    for (const o of rows) {
      o.savingsOut = splits.get(o.opId)
      delete o.savingsUnsplit
    }
    split += rows.length
    if (books.unsplit) unread++
  } catch (e) {
    left += rows.length
    console.error(`${acc.accountKey.slice(0, 8)}: ${rows.length} left, the books cannot be made: ${thrownSummary(e)}`)
  }
}
if (write && split) store.save()
console.log(`${split} withdrawals split${write ? '' : ' (nothing written)'}, ${left} left; in ${unread} accounts a harvest of before one is unread, and counts as nothing`)
process.exit(left ? 1 : 0)
