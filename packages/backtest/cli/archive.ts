/**
 * The archive nodes a script reads the past from: BACKFILL_RPC_URL, separated by commas. There is no default: these reads go
 * out from the operator's host, and thousands of them starve any provider it uses too, so whoever runs one names a node that
 * is not in the operator's MAMORU_RPC_* lists.
 */
export function archiveUrls(): string[] {
  const urls = (process.env.BACKFILL_RPC_URL ?? '').split(',').map((u) => u.trim()).filter(Boolean)
  if (!urls.length) throw new Error('BACKFILL_RPC_URL is not set: give one or more archive nodes the operator does not use')
  // Said here, without the text: what is not a URL would come back whole in the error of whoever parses it next.
  const bad = urls.findIndex((u) => !/^https?:$/.test(URL.canParse(u) ? new URL(u).protocol : ''))
  if (bad >= 0) throw new Error(`entry ${bad + 1} of BACKFILL_RPC_URL is not an http(s) URL`)
  return urls
}

/** First line of an error with every URL removed: an endpoint URL can carry a key. */
export function redact(err: unknown): string {
  return String((err as Error)?.message ?? err).split('\n')[0]!.replace(/https?:\/\/\S+/g, '<url>')
}

/** An error nobody caught ends the script with its redacted line only: the runtime would print the client and its URL. */
export function quietErrors(): void {
  for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
    process.on(event, (err) => {
      console.error(redact(err))
      process.exit(1)
    })
  }
}
