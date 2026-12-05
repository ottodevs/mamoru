// otto/mamoru#518 (Ot, 5 Dec): the words for an average whose window had a day with no data points, shared by Stats and
// the example account. The average is over the days that have them; under half the window it is not shown.
import type { StatsWindow } from '@mamoru/domain'

export const windowCopy = {
  windowNote: (w: StatsWindow) => `Average of ${w.days} of ${w.of} days`,
  windowNoteTip: (w: StatsWindow) =>
    w.of - w.days === 1
      ? `1 date in the last ${w.of} days had no data points, so this average uses the ${w.days} days that do. That date leaves the average once it is more than ${w.of} days old.`
      : `${w.of - w.days} dates in the last ${w.of} days had no data points, so this average uses the ${w.days} days that do. Those dates leave the average once they are more than ${w.of} days old.`,
  windowShort: (w: StatsWindow) => `${w.days} of ${w.of} days with data`,
  windowShortTip: (w: StatsWindow) => `Only ${w.days} of the last ${w.of} days have data points, too few for a fair average. It comes back by itself once ${w.min} days do.`,
}

/** What to say about an average's window: nothing when every day counted (or a figure withheld for another reason). */
export function windowState(w: StatsWindow | undefined, published: boolean): { text: string; tip: string } | null {
  if (!w) return null
  if (published) return { text: windowCopy.windowNote(w), tip: windowCopy.windowNoteTip(w) }
  if (w.days < w.min) return { text: windowCopy.windowShort(w), tip: windowCopy.windowShortTip(w) }
  return null
}
