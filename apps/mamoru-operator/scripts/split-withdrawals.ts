// otto/mamoru#626, for a rollback: an operator from before it does not read `savingsUnsplit`, so a withdrawal that has it would
// take nothing from the savings, and principal would be tagged as savings for good. This gives each such row of after the last
// Stop the `savingsOut` that the books give it now. From a checkout that has this file, with the operator stopped and before the
// older one starts:
//
//   bun apps/mamoru-operator/scripts/split-withdrawals.ts <state dir>            says what it would write
//   bun apps/mamoru-operator/scripts/split-withdrawals.ts <state dir> --write    writes it
//
// All or nothing: with one account whose split can still change, or whose books cannot be made, it writes nothing, names it and
// ends with 1. A split written too early stays wrong after the receipt, and savings of a vault are redeemed as if they were not.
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
const refused: string[] = []
let split = 0
for (const acc of Object.values(store.state.accounts)) {
  // One of before the last Stop, or of its block, stays as it is: the Stop emptied the books after it, for the older one too.
  const stops = acc.ops.filter((o) => o.opId.startsWith('own-') && o.kind === 'exit' && o.state === 'confirmed')
  const stopped = Math.max(...stops.map((o) => o.block ?? -1))
  const rows = acc.ops.filter((o) => o.savingsUnsplit && o.state !== 'failed' && (o.block ?? Infinity) > stopped)
  if (!rows.length) continue
  try {
    if (acc.ops.some((o) => (o.savingsIn || o.savings) && (o.state === 'submitted' || acc.carried?.some((c) => c.storedId === o.opId)))) throw new Error('how a harvest or a savings deposit ended is not known yet')
    const splits = new Map<string, SavingsOut | undefined>()
    // One that has not landed yet lands after all there is.
    const { unsplit, partial } = savingsOf(bookOps(acc.ops.map((o) => (rows.includes(o) ? { ...o, state: 'confirmed', block: o.block ?? Number.MAX_SAFE_INTEGER } : o)), Number.MAX_SAFE_INTEGER), baseRegistry, { cuts: acc.savingsCuts, splits })
    // `partial`: the books rest on an estimate, if only of the shares that a deposit minted.
    if (unsplit || partial) throw new Error('what a harvest, its sale or a savings deposit brought is not read yet')
    for (const o of rows) {
      o.savingsOut = splits.get(o.opId)
      delete o.savingsUnsplit
    }
    split += rows.length
  } catch (e) {
    refused.push(`${acc.accountKey.slice(0, 8)}: ${rows.length} not split: ${thrownSummary(e)}`)
  }
}
if (refused.length) {
  console.error(`${refused.join('\n')}\nNothing is written. Start this operator again until it has read what is missing (or repair the row that is no number), stop it and run this again, or do not roll back.`)
  process.exit(1)
}
if (write && split) store.save()
console.log(`${split} withdrawals split${write ? '' : ' (nothing written)'}`)
