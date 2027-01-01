/**
 * otto/mamoru#674: what one boot runs again and again, or once later. `stop` ends all of it, so an operator that was stopped asks nobody
 * anything any more. None of them holds the process: the operator's HTTP server does.
 */
export class BootTimers {
  private readonly all: ReturnType<typeof setTimeout>[] = []

  every(ms: number, run: () => unknown): void {
    this.all.push(setInterval(() => void run(), ms).unref())
  }

  after(ms: number, run: () => unknown): void {
    this.all.push(setTimeout(() => void run(), ms).unref())
  }

  stop(): void {
    // The same call ends both kinds.
    for (const t of this.all.splice(0)) clearTimeout(t)
  }
}
