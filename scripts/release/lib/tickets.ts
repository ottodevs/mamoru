// Ticket statuses follow the code (AGENTS.md, "One unit of work"): review while a pull request is open, merged once it
// is on main, beta once beta runs it, done once production runs it. The ticket tool (`tk ship sync`) reads where each
// pull request's code is (GitHub, the release log) and moves the tickets named on its `Ticket:` line; it also runs on
// its own every 15 minutes and once a day. This only asks it to look now, after a merge or a beta deploy.
// Detached and best-effort: a missing tool or a failure never touches the merge or the release.
import { spawn, spawnSync } from 'node:child_process'

export function syncTicketsSoon(why: string): void {
  if (process.env.MAMORU_TICKET_SYNC === 'off') return
  if (spawnSync('sh', ['-c', 'command -v tk'], { stdio: 'ignore' }).status !== 0) {
    console.log('tickets: tk not on PATH here; statuses move at its next scheduled sync')
    return
  }
  try {
    const child = spawn('tk', ['ship', 'sync', 'mamoru', '--days', '14'], { detached: true, stdio: 'ignore', env: { ...process.env, TK_CLOCK: 'off' } })
    child.on('error', () => {})
    child.unref()
    console.log(`tickets: status sync started (${why})`)
  } catch {
    console.log('tickets: status sync did not start; statuses move at its next scheduled sync')
  }
}
